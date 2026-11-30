// 合约编译 / 部署：普通钱包走 CREATE，Agent 钱包走 CREATE2。
// 编译优先复用项目自己的 Hardhat / Foundry；没有框架时用内置 solc。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  Contract,
  Interface,
  JsonRpcProvider,
  Wallet,
  getCreate2Address,
  keccak256,
  toUtf8Bytes,
} from 'ethers';
import { CHAIN, agentWalletAddress, chooseRpc, sendPlan, sendPlanWithAgent } from './chain.mjs';

const ZERO = '0x0000000000000000000000000000000000000000';
const BUNDLED = typeof __TAPEFORGE_BUNDLED__ !== 'undefined'
  ? __TAPEFORGE_BUNDLED__
  : process.env.TAPEFORGE_BUNDLED === '1';
// Arachnid deterministic-deployment-proxy：calldata = salt(32 bytes) + initCode，无函数选择器。
const DEFAULT_CREATE2_FACTORY = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
const AGENT_INPUT_LIMIT_WIN = 26_000;
const AGENT_INPUT_LIMIT_OTHER = 200_000;

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'artifacts' || entry.name === 'out') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function findFiles(root, predicate, out = []) {
  if (!fs.existsSync(root)) return out;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) findFiles(full, predicate, out);
    else if (predicate(full, entry.name)) out.push(full);
  }
  return out;
}

function runCommand(command, args, cwd, onLog) {
  return new Promise((resolve, reject) => {
    onLog?.(`执行：${command} ${args.join(' ')}`);
    const child = spawn(command, args, { cwd, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`${command} 退出码 ${code}\n${(stderr || stdout).slice(-4000)}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function normalizeArtifact({ contractName, sourceName, abi, bytecode, deployedBytecode, compiler, projectDir }) {
  const code = String(bytecode || '');
  if (!code || code === '0x') throw new Error(`合约 ${contractName} 没有可部署的 bytecode`);
  return {
    format: 'tapepack-contract-v1',
    contractName,
    sourceName: sourceName || '',
    abi,
    bytecode: code.startsWith('0x') ? code : `0x${code}`,
    deployedBytecode: String(deployedBytecode || ''),
    compiler: compiler || '',
    projectDir,
    createdAt: new Date().toISOString(),
  };
}

function writeArtifact(outPath, artifact) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2) + '\n');
}

function makeImportResolver(projectDir) {
  return (importPath) => {
    const candidates = [
      path.resolve(projectDir, importPath),
      path.resolve(projectDir, 'node_modules', importPath),
      path.resolve(projectDir, '..', 'node_modules', importPath),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { contents: fs.readFileSync(candidate, 'utf8') };
      }
    }
    return { error: `File not found: ${importPath}` };
  };
}

async function compileWithSolc({ projectDir, contractName, solFile, onLog }) {
  let solc;
  try {
    solc = (await import('solc')).default;
  } catch {
    throw new Error(BUNDLED
      ? '单文件二进制不含 solc：请改用 --framework hardhat / foundry，或使用完整版 CLI。'
      : '缺少 solc：在 tapeforge 根目录执行 npm install，或改用 --framework hardhat / foundry。');
  }

  const sources = {};
  if (solFile) {
    const full = path.resolve(projectDir, solFile);
    if (!fs.existsSync(full)) throw new Error(`Solidity 文件不存在：${full}`);
    sources[path.relative(projectDir, full).split(path.sep).join('/')] = { content: fs.readFileSync(full, 'utf8') };
  } else {
    const roots = ['contracts', 'src'].map((d) => path.join(projectDir, d)).filter((d) => fs.existsSync(d));
    const files = roots.length ? roots.flatMap((root) => walk(root).filter((f) => f.endsWith('.sol'))) : walk(projectDir).filter((f) => f.endsWith('.sol'));
    if (!files.length) throw new Error(`项目里没有找到 .sol 文件：${projectDir}`);
    for (const file of files) {
      sources[path.relative(projectDir, file).split(path.sep).join('/')] = { content: fs.readFileSync(file, 'utf8') };
    }
  }

  const input = {
    language: 'Solidity',
    sources,
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'paris',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
    },
  };
  onLog?.(`solc ${solc.version()} 编译 ${Object.keys(sources).length} 个源文件…`);
  const output = JSON.parse(solc.compile(JSON.stringify(input), { import: makeImportResolver(projectDir) }));
  const errors = (output.errors || []).filter((e) => e.severity === 'error');
  if (errors.length) throw new Error('Solidity 编译失败：\n' + errors.map((e) => e.formattedMessage || e.message).join('\n'));

  const found = [];
  for (const [sourceName, contractMap] of Object.entries(output.contracts || {})) {
    for (const [name, data] of Object.entries(contractMap)) {
      if (name === contractName) found.push({ sourceName, name, data });
    }
  }
  if (!found.length) {
    const names = Object.values(output.contracts || {}).flatMap((m) => Object.keys(m));
    throw new Error(`找不到合约 ${contractName}；项目中的合约：${names.join(', ') || '(无)'}`);
  }
  if (found.length > 1) {
    throw new Error(`合约名 ${contractName} 出现多次：${found.map((f) => f.sourceName).join(', ')}；请用 --sol 指定文件。`);
  }
  const picked = found[0];
  return normalizeArtifact({
    contractName,
    sourceName: picked.sourceName,
    abi: picked.data.abi,
    bytecode: picked.data.evm?.bytecode?.object,
    deployedBytecode: picked.data.evm?.deployedBytecode?.object,
    compiler: `solc ${solc.version()}`,
    projectDir,
  });
}

async function compileWithHardhat({ projectDir, contractName, onLog }) {
  await runCommand(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['hardhat', 'compile'], projectDir, onLog);
  const artifacts = findFiles(path.join(projectDir, 'artifacts'), (full, name) => name === `${contractName}.json` && !name.endsWith('.dbg.json'));
  if (!artifacts.length) throw new Error(`Hardhat 编译完成，但找不到 artifacts/**/${contractName}.json`);
  const file = artifacts.sort((a, b) => a.length - b.length)[0];
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return normalizeArtifact({
    contractName,
    sourceName: raw.sourceName,
    abi: raw.abi,
    bytecode: raw.bytecode,
    deployedBytecode: raw.deployedBytecode,
    compiler: 'hardhat',
    projectDir,
  });
}

async function compileWithFoundry({ projectDir, contractName, onLog }) {
  await runCommand('forge', ['build'], projectDir, onLog);
  const artifacts = findFiles(path.join(projectDir, 'out'), (full, name) => name === `${contractName}.json`);
  if (!artifacts.length) throw new Error(`Foundry 编译完成，但找不到 out/**/${contractName}.json`);
  const file = artifacts.sort((a, b) => a.length - b.length)[0];
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return normalizeArtifact({
    contractName,
    sourceName: path.relative(projectDir, file),
    abi: raw.abi,
    bytecode: raw.bytecode?.object || raw.bytecode,
    deployedBytecode: raw.deployedBytecode?.object || raw.deployedBytecode,
    compiler: 'foundry',
    projectDir,
  });
}

export async function compileContract({ projectDir, contractName, framework = 'auto', solFile = '', outPath = '', onLog }) {
  if (!projectDir) throw new Error('缺少项目目录');
  if (!contractName) throw new Error('缺少 --contract <合约名>');
  const dir = path.resolve(projectDir);
  if (!fs.existsSync(dir)) throw new Error(`项目目录不存在：${dir}`);

  let selected = framework;
  if (selected === 'auto') {
    if (fs.existsSync(path.join(dir, 'foundry.toml')) && !solFile) selected = 'foundry';
    else if (fs.existsSync(path.join(dir, 'hardhat.config.js')) || fs.existsSync(path.join(dir, 'hardhat.config.ts')) || fs.existsSync(path.join(dir, 'hardhat.config.cjs'))) selected = 'hardhat';
    else selected = 'solc';
  }

  let artifact;
  if (selected === 'hardhat') artifact = await compileWithHardhat({ projectDir: dir, contractName, onLog });
  else if (selected === 'foundry') artifact = await compileWithFoundry({ projectDir: dir, contractName, onLog });
  else if (selected === 'solc') artifact = await compileWithSolc({ projectDir: dir, contractName, solFile, onLog });
  else throw new Error(`不支持的 framework：${selected}（可选 auto / hardhat / foundry / solc）`);

  const target = outPath || path.join(dir, '.tapepack', 'contracts', `${contractName}.json`);
  writeArtifact(target, artifact);
  onLog?.(`合约 artifact：${target}`);
  onLog?.(`bytecode：${artifact.bytecode.length} chars`);
  return { artifact, artifactPath: target, framework: selected };
}

function readArtifact(artifactPath) {
  if (!artifactPath) throw new Error('缺少 --artifact <artifact.json>');
  const file = path.resolve(artifactPath);
  if (!fs.existsSync(file)) throw new Error(`artifact 不存在：${file}`);
  const artifact = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!artifact.abi || !artifact.bytecode) throw new Error(`artifact 缺少 abi/bytecode：${file}`);
  return { artifact, file };
}

function parseConstructorArgs(raw) {
  if (!raw) return [];
  let text = String(raw);
  if (text.startsWith('@')) {
    const file = path.resolve(text.slice(1));
    if (!fs.existsSync(file)) throw new Error(`构造函数参数文件不存在：${file}`);
    text = fs.readFileSync(file, 'utf8');
  }
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error('--constructor-args 必须是 JSON 数组');
  return parsed;
}

function saltBytes32(salt, contractName) {
  if (!salt) return keccak256(toUtf8Bytes(`tapepack:${contractName}`));
  if (/^0x[0-9a-fA-F]{64}$/.test(salt)) return salt;
  return keccak256(toUtf8Bytes(salt));
}

function constructorInputs(abi) {
  const item = (abi || []).find((x) => x.type === 'constructor');
  return (item && item.inputs) || [];
}

async function initCodeWithArgs(artifact, args, value) {
  const iface = new Interface(artifact.abi);
  const encodedArgs = iface.encodeDeploy(args).slice(2);
  return { data: `${artifact.bytecode}${encodedArgs}`, value: BigInt(value || 0) };
}

function agentCalldataLimit() {
  return process.platform === 'win32' ? AGENT_INPUT_LIMIT_WIN : AGENT_INPUT_LIMIT_OTHER;
}

async function readOwner(provider, address, abi) {
  const hasOwner = (abi || []).some((item) => item.type === 'function' && item.name === 'owner' && item.inputs?.length === 0);
  if (!hasOwner) return null;
  try {
    const contract = new Contract(address, ['function owner() view returns (address)'], provider);
    return await contract.owner();
  } catch {
    return null;
  }
}

function ownerWarning(owner, expected, mode, factory, ownerMode) {
  if (!owner) return null;
  if (expected && String(owner).toLowerCase() !== String(expected).toLowerCase()) {
    const want = ownerMode === 'container' ? '容器' : (ownerMode ? '钱包' : '当前钱包');
    return `owner 是 ${owner}，期望${want} ${expected}；请检查构造函数的 owner 参数顺序。`;
  }
  if (!expected && mode === 'create2' && String(owner).toLowerCase() === String(factory).toLowerCase()) {
    return 'CREATE2 工厂是部署者，owner 读到的却是工厂地址；若合约使用 Ownable(msg.sender)，Agent 钱包不是 owner。请用 --owner wallet/container 显式指定，或在构造函数显式传 owner。';
  }
  return null;
}

export async function deployContract({
  artifactPath, constructorArgs = '', value = '0', salt = '', agent = false, key = null,
  create2 = false, factory = DEFAULT_CREATE2_FACTORY, rpcUrl: explicitRpc = null, dryRun = false,
  ownerMode = '', owner = '', onLog,
}) {
  const { artifact, file } = readArtifact(artifactPath);
  const rpcUrl = explicitRpc || await chooseRpc(CHAIN.rpcs);
  const provider = new JsonRpcProvider(rpcUrl, CHAIN.id, { staticNetwork: true });
  const valueWei = BigInt(value || '0');
  const salt32 = saltBytes32(salt, artifact.contractName);
  const factoryAddress = String(factory);
  const useCreate2 = Boolean(agent || create2);
  const mode = useCreate2 ? 'create2' : 'create';

  let deployer = '';
  if (agent) deployer = await agentWalletAddress();
  else if (key) deployer = new Wallet(key).address;
  if (!dryRun && !deployer) throw new Error('部署需要 --key env:<变量名> 或 --agent');

  // owner 选择：wallet（签名钱包）/ container（站点容器）/ 显式地址
  const inputs = constructorInputs(artifact.abi);
  const ownerKind = ownerMode === 'agent' || ownerMode === 'wallet' || ownerMode === 'deployer'
    ? 'wallet'
    : ownerMode === 'container' ? 'container' : ownerMode ? 'address' : '';
  let ownerAddress = '';
  if (ownerKind === 'wallet') ownerAddress = String(owner || deployer || '');
  else if (ownerKind) ownerAddress = String(owner || '');
  if (ownerKind && !ownerAddress) throw new Error(`--owner ${ownerMode} 拿不到地址：需要 --key/--agent，或显式传地址`);
  if (ownerAddress && !/^0x[0-9a-fA-F]{40}$/.test(ownerAddress)) throw new Error(`owner 地址不合法：${ownerAddress}`);

  const args = parseConstructorArgs(constructorArgs);
  const hasOwnerParam = inputs.length > 0 && inputs[0].type === 'address';
  if (hasOwnerParam && !ownerKind) {
    throw new Error(
      '部署必须显式指定合约归属（owner），不能再走"不注入"的旧行为：\n'
      + '  --owner wallet       owner = 当前签名钱包（--agent 钱包或 --key 私钥地址）\n'
      + '  --owner container    owner = 站点容器（需配合 --site 或 --container）\n'
      + '  --owner 0x<地址>      owner = 指定地址（多签、时间锁）\n'
      + '不指定时 --agent 走 CREATE2，新合约的 msg.sender 是工厂地址，合约若写死 Ownable(msg.sender) 会被永久锁死。',
    );
  }
  if (ownerAddress) {
    if (!inputs.length || inputs[0].type !== 'address') {
      throw new Error('合约构造函数第一个参数必须是 address，才能把 owner 注入为第 1 个参数；当前第一个参数是 ' + (inputs[0] ? `${inputs[0].type} ${inputs[0].name || ''}` : '（无构造函数参数）'));
    }
    args.unshift(ownerAddress);
  }
  const argSpec = inputs.map((x) => `${x.type}${x.name ? ' ' + x.name : ''}`).join(', ');
  if (args.length !== inputs.length) {
    throw new Error(`构造参数个数不对：合约需要 ${inputs.length} 个（${argSpec || '无'}），实际 ${args.length} 个${ownerAddress ? `；owner 已占第 1 个，--constructor-args 只需给后面 ${inputs.length - 1} 个` : ''}`);
  }
  const init = await initCodeWithArgs(artifact, args, valueWei);
  const initCode = init.data;

  let predictedAddress = null;
  let gasEstimate = null;
  if (useCreate2) {
    const factoryCode = await provider.getCode(factoryAddress);
    if (factoryCode === '0x') throw new Error(`CREATE2 工厂没有代码：${factoryAddress}；请换 --factory 或改用标准 CREATE。`);
    predictedAddress = getCreate2Address(factoryAddress, salt32, keccak256(initCode));
  }

  const common = {
    ok: true,
    artifact: file,
    contractName: artifact.contractName,
    mode,
    deployer: deployer || null,
    factory: useCreate2 ? factoryAddress : null,
    salt: useCreate2 ? salt32 : null,
    predictedAddress,
    initCodeChars: initCode.length,
    valueWei: String(valueWei),
    ownerMode: ownerKind || (ownerAddress ? 'address' : ''),
    ownerAddress: ownerAddress || null,
  };

  if (dryRun) {
    try {
      const from = deployer || ZERO;
      gasEstimate = useCreate2
        ? await provider.estimateGas({ from, to: factoryAddress, data: `0x${salt32.slice(2)}${initCode.slice(2)}`, value: valueWei })
        : await provider.estimateGas({ from, data: initCode, value: valueWei });
    } catch (error) {
      common.gasEstimateError = error.shortMessage || error.message;
    }
    onLog?.('dry-run：没有发送交易。');
    return { ...common, dryRun: true, gasEstimate: gasEstimate == null ? null : String(gasEstimate) };
  }

  let txHash = null;
  let contractAddress = predictedAddress;
  let receipt = null;

  if (agent) {
    if (useCreate2) {
      const calldata = `0x${salt32.slice(2)}${initCode.slice(2)}`;
      if (calldata.length > agentCalldataLimit()) {
        throw new Error(`CREATE2 calldata 太长（${calldata.length} chars），超过当前平台 Agent 钱包命令行安全长度（${agentCalldataLimit()}）。请改用 --key 部署，或把合约拆小/使用字节码存储方案。`);
      }
      const packDir = path.join(path.dirname(file), '.tapepack-contract');
      fs.mkdirSync(packDir, { recursive: true });
      const result = await sendPlanWithAgent({
        packDir,
        calls: [{
          op: 'contract-deploy', key: 'contract-deploy', target: factoryAddress,
          data: calldata, value: String(valueWei), path: 'contract-deploy',
        }],
        address: deployer,
        rpcUrl,
        container: 'contract',
        noResume: true,
        strategy: 'tapepack-contract',
      });
      txHash = result.sent?.[0]?.hash || null;
      if (!txHash) throw new Error('Agent 部署没有返回交易哈希');
      receipt = await provider.waitForTransaction(txHash, 1, 180_000);
    } else {
      throw new Error('Agent 钱包不支持直接 CREATE；请使用 CREATE2（--agent 默认已开启）或改用 --key。');
    }
  } else {
    const packDir = path.join(path.dirname(file), '.tapepack-contract');
    fs.mkdirSync(packDir, { recursive: true });
    const calls = [{
      op: 'contract-deploy',
      key: 'contract-deploy',
      target: useCreate2 ? factoryAddress : null,
      data: useCreate2 ? `0x${salt32.slice(2)}${initCode.slice(2)}` : initCode,
      value: String(valueWei),
      gas: 5_000_000n,
      path: 'contract-deploy',
    }];
    const result = await sendPlan({
      packDir,
      calls,
      key,
      address: deployer,
      rpcUrl,
      noResume: true,
      container: 'contract',
    });
    txHash = result.sent?.[0]?.hash || null;
    if (!txHash) throw new Error('普通钱包部署没有返回交易哈希');
    receipt = await provider.waitForTransaction(txHash, 1, 180_000);
    if (!useCreate2) contractAddress = receipt?.contractAddress || null;
  }

  if (!receipt || Number(receipt.status) !== 1) throw new Error(`部署交易失败：${txHash || '-'}`);
  if (!contractAddress) throw new Error('部署交易没有返回合约地址');

  const code = await provider.getCode(contractAddress);
  if (code === '0x') throw new Error(`部署后地址没有代码：${contractAddress}`);

  const ownerOnChain = await readOwner(provider, contractAddress, artifact.abi);
  const warning = ownerWarning(ownerOnChain, ownerAddress || deployer, mode, factoryAddress, ownerKind);
  if (warning) onLog?.(`警告：${warning}`);
  onLog?.(`合约已部署：${contractAddress}`);
  onLog?.(`owner：${ownerOnChain || '(合约没有 owner() 或读取失败)'}`);

  return {
    ...common,
    txHash,
    contractAddress,
    owner: ownerOnChain,
    ownerWarning: warning,
    gasUsed: String(receipt.gasUsed || 0),
    valueWei: String(valueWei),
  };
}

export { DEFAULT_CREATE2_FACTORY };

function readAbi(abiPath) {
  if (!abiPath) throw new Error('contract call 需要 --artifact <artifact.json> 或 --abi <abi.json>');
  const file = path.resolve(abiPath);
  if (!fs.existsSync(file)) throw new Error(`ABI 文件不存在：${file}`);
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const abi = Array.isArray(parsed) ? parsed : parsed.abi;
  if (!Array.isArray(abi)) throw new Error(`ABI 文件格式不对：${file}`);
  return { abi, file };
}

const CONTAINER_ABI = [
  'function owner() view returns (address)',
  'function execute(address to, uint256 value, bytes data, uint8 operation) payable returns (bytes)',
  'function EXEC_FEE() view returns (uint256)',
];

export async function callContract({
  abiPath, address, fn, args = [], value = '0', agent = false, key = null, container = '',
  rpcUrl: explicitRpc = null, dryRun = false, read = false, onLog,
}) {
  if (!address || !/^0x[0-9a-fA-F]{40}$/.test(String(address))) throw new Error(`合约地址不合法：${address || '(空)'}`);
  if (!fn) throw new Error('contract call 需要 --fn，例如 "setCap(uint256)"');
  const { abi, file } = readAbi(abiPath);
  const iface = new Interface(abi);
  let fragment;
  try {
    fragment = iface.getFunction(fn);
  } catch {
    const names = iface.fragments.filter((f) => f.type === 'function').map((f) => f.format()).slice(0, 20);
    throw new Error(`ABI 里没有函数 ${fn}；可用函数：${names.join(' | ') || '(空)'}`);
  }
  if (!fragment) throw new Error(`ABI 里没有函数 ${fn}`);
  const callArgs = Array.isArray(args) ? args : [];
  if (callArgs.length !== (fragment.inputs || []).length) {
    throw new Error(`参数个数不对：${fn} 需要 ${fragment.inputs.length} 个，实际 ${callArgs.length} 个`);
  }
  const calldata = iface.encodeFunctionData(fragment, callArgs);
  const valueWei = BigInt(value || '0');

  const rpcUrl = explicitRpc || await chooseRpc(CHAIN.rpcs);
  const provider = new JsonRpcProvider(rpcUrl, CHAIN.id, { staticNetwork: true });

  if (read) {
    const raw = await provider.call({ to: address, data: calldata });
    let decoded = null;
    try {
      decoded = fragment.outputs && fragment.outputs.length
        ? iface.decodeFunctionResult(fragment, raw)
        : null;
    } catch { decoded = null; }
    const values = decoded ? [...decoded].map((x) => (typeof x === 'bigint' ? x.toString() : x)) : [];
    onLog?.(`读取成功：${fn} → ${values.length ? values.join(', ') : raw}`);
    return { ok: true, mode: 'read', to: address, fn: fragment.format(), abi: file, dataChars: calldata.length, result: values.length === 1 ? values[0] : values, raw };
  }

  let containerAddress = String(container || '');
  if (containerAddress && !/^0x[0-9a-fA-F]{40}$/.test(containerAddress)) throw new Error(`容器地址不合法：${containerAddress}`);
  let execFeeWei = 0n;
  if (containerAddress) {
    const code = await provider.getCode(containerAddress);
    if (code === '0x') throw new Error(`容器没有代码：${containerAddress}`);
    const containerContract = new Contract(containerAddress, CONTAINER_ABI, provider);
    try { execFeeWei = await containerContract.EXEC_FEE(); } catch { execFeeWei = 0n; }
  }

  const mode = containerAddress ? 'container' : 'direct';
  const target = containerAddress || address;
  const data = containerAddress
    ? new Interface(CONTAINER_ABI).encodeFunctionData('execute', [address, 0n, calldata, 0])
    : calldata;
  const sendValue = containerAddress ? execFeeWei : valueWei;

  let sender = '';
  if (agent) sender = await agentWalletAddress();
  else if (key) sender = new Wallet(key).address;
  if (!dryRun && !sender) throw new Error('发送需要 --key env:<变量名> 或 --agent');

  const common = {
    ok: true, mode, contract: address, container: containerAddress || null,
    fn: fragment.format(), abi: file, sender: sender || null,
    to: target, dataChars: data.length, valueWei: String(sendValue),
    execFeeWei: containerAddress ? String(execFeeWei) : null,
  };

  if (dryRun) {
    let gasEstimate = null;
    let gasError = null;
    try {
      gasEstimate = await provider.estimateGas({ from: sender || ZERO, to: target, data, value: sendValue });
    } catch (error) { gasError = error.shortMessage || error.message; }
    onLog?.('dry-run：没有发送交易。');
    return { ...common, dryRun: true, gasEstimate: gasEstimate == null ? null : String(gasEstimate), gasEstimateError: gasError };
  }

  const packDir = path.join(path.dirname(file), '.tapepack-call');
  fs.mkdirSync(packDir, { recursive: true });
  const calls = [{
    op: 'contract-call', key: 'contract-call', target, data, value: String(sendValue),
    gas: containerAddress ? 800_000n : 5_000_000n, path: 'contract-call',
  }];
  const result = agent
    ? await sendPlanWithAgent({ packDir, calls, address: sender, rpcUrl, container: 'contract', noResume: true, strategy: 'tapeforge-call' })
    : await sendPlan({ packDir, calls, key, address: sender, rpcUrl, noResume: true, container: 'contract' });
  const txHash = result.sent?.[0]?.hash || null;
  if (!txHash) throw new Error('调用没有返回交易哈希');
  const receipt = await provider.waitForTransaction(txHash, 1, 180_000);
  if (!receipt || Number(receipt.status) !== 1) throw new Error(`调用交易失败：${txHash}`);
  onLog?.(`调用成功：${fragment.format()} → ${txHash}`);
  return { ...common, txHash, gasUsed: String(receipt.gasUsed || 0), block: receipt.blockNumber };
}

