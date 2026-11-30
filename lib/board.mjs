// TapeOut 电路板创建：mint 晶体管 → tapeout 流片 → open ERC-6551 容器。
// 只支持 X Layer；不创建 CPU，默认使用 factory.cpuAt(processorIndex) 的已有处理器。

import fs from 'node:fs';
import path from 'node:path';
import { Contract, Interface, JsonRpcProvider, Wallet, formatEther } from 'ethers';
import {
  CHAIN,
  agentWalletAddress,
  chooseRpc,
  rpcAt,
  sendPlan,
  sendPlanWithAgent,
  shortAddress,
} from './chain.mjs';

const ZERO = '0x0000000000000000000000000000000000000000';
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
// tapecode 的一键建容器使用的极简网表；2 输入、1 输出，仅用于拿到电路 NFT/容器。
const MIN_NETLIST = '0x00000002000003';
const MIN_N_IN = 2;
const MIN_N_OUT = 1;

const ABI = {
  factory: [
    'function cpuAt(uint256) view returns (address)',
    'function cpuCount() view returns (uint256)',
    'function isCPU(address) view returns (bool)',
  ],
  cpu: [
    'function ownerOf(uint256) view returns (address)',
    'function transistors() view returns (address)',
    'function TAPEOUT_FEE() view returns (uint256)',
    'function tapeout(bytes nl, uint32 nIn, uint32 nOut) payable returns (uint256)',
    'event TapedOut(uint256 indexed circuitId, address indexed author, uint32 gateCount, uint32 nState)',
  ],
  transistors: [
    'function mint(uint256 id, uint256 amount) payable',
    'function mintPrice() view returns (uint256)',
    'function protocolFee() view returns (uint256)',
    'function BEM() view returns (address)',
    'function balanceOf(address account, uint256 id) view returns (uint256)',
    'function supplyCap() view returns (uint256)',
    'function minted() view returns (uint256)',
  ],
  bem: [
    'function approve(address spender, uint256 amount) returns (bool)',
    'function allowance(address owner, address spender) view returns (uint256)',
  ],
  opener: [
    'function accountOf(address circuits, uint256 tokenId) view returns (address)',
    'function isOpened(address circuits, uint256 tokenId) view returns (bool)',
    'function open(address circuits, uint256 tokenId) payable returns (address)',
    'function FEE() view returns (uint256)',
  ],
  multicall: [
    'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
  ],
};

const factoryI = new Interface(ABI.factory);
const cpuI = new Interface(ABI.cpu);
const transistorsI = new Interface(ABI.transistors);
const bemI = new Interface(ABI.bem);
const openerI = new Interface(ABI.opener);
const multicallI = new Interface(ABI.multicall);

function loadState(statePath) {
  if (!fs.existsSync(statePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (error) {
    throw new Error(`电路板状态文件损坏：${statePath}（${error.message}）`);
  }
}

function saveState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2) + '\n');
}

async function readBoardFacts(rpcUrl, { cpu, transistors, address }) {
  const provider = new JsonRpcProvider(rpcUrl, CHAIN.id, { staticNetwork: true });
  const cpuC = new Contract(cpu, ABI.cpu, provider);
  const tC = new Contract(transistors, ABI.transistors, provider);
  const openerC = new Contract(CHAIN.opener, ABI.opener, provider);
  const [tapeoutFee, openFee, mintPrice, mintProtocolFee, bem, transistorBalance, supplyCap, minted] = await Promise.all([
    cpuC.TAPEOUT_FEE(),
    openerC.FEE(),
    tC.mintPrice(),
    tC.protocolFee(),
    tC.BEM().catch(() => ZERO),
    address ? tC.balanceOf(address, 0) : 0n,
    tC.supplyCap().catch(() => 0n),
    tC.minted().catch(() => 0n),
  ]);
  const bemAddress = String(bem).toLowerCase() === ZERO ? null : String(bem);
  const mintCost = BigInt(mintPrice) + BigInt(mintProtocolFee);
  return {
    provider,
    cpuC,
    tC,
    openerC,
    tapeoutFee: BigInt(tapeoutFee),
    openFee: BigInt(openFee),
    mintCost,
    mintPrice: BigInt(mintPrice),
    mintProtocolFee: BigInt(mintProtocolFee),
    bem: bemAddress,
    transistorBalance: BigInt(transistorBalance),
    supplyCap: BigInt(supplyCap),
    minted: BigInt(minted),
  };
}

async function multicallRead(provider, calls, chunkSize = 150) {
  if (!calls.length) return [];
  const multicallC = new Contract(MULTICALL3, ABI.multicall, provider);
  const out = [];
  for (let start = 0; start < calls.length; start += chunkSize) {
    const chunk = calls.slice(start, start + chunkSize);
    let result = null;
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        result = await multicallC.aggregate3.staticCall(chunk);
        break;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }
    if (!result) throw lastError || new Error('Multicall3 读取失败');
    out.push(...result);
  }
  return out;
}

function decodeCall(iface, fn, result) {
  if (!result?.success || !result.returnData || result.returnData === '0x') return null;
  try {
    return iface.decodeFunctionResult(fn, result.returnData)[0];
  } catch {
    return null;
  }
}

async function scanCheapestProcessor({ provider, count, onLog }) {
  onLog(`自动选板：扫描 ${count} 个处理器，比较 mint 总价…`);
  const indexes = Array.from({ length: count }, (_, i) => i);

  const cpuCalls = indexes.map((i) => ({
    target: CHAIN.factory,
    allowFailure: true,
    callData: factoryI.encodeFunctionData('cpuAt', [i]),
  }));
  const cpuResults = await multicallRead(provider, cpuCalls);
  const cpuRows = indexes
    .map((i, j) => ({ i, cpu: decodeCall(factoryI, 'cpuAt', cpuResults[j]) }))
    .filter((c) => c.cpu);

  const transistorCalls = cpuRows.map((c) => ({
    target: c.cpu,
    allowFailure: true,
    callData: cpuI.encodeFunctionData('transistors', []),
  }));
  const transistorResults = await multicallRead(provider, transistorCalls);
  const withTransistors = cpuRows
    .map((c, j) => ({ ...c, transistors: decodeCall(cpuI, 'transistors', transistorResults[j]) }))
    .filter((c) => c.transistors);

  const supplyCalls = withTransistors.flatMap((c) => [
    { target: c.transistors, allowFailure: true, callData: transistorsI.encodeFunctionData('supplyCap', []) },
    { target: c.transistors, allowFailure: true, callData: transistorsI.encodeFunctionData('minted', []) },
  ]);
  const supplyResults = await multicallRead(provider, supplyCalls);
  const withSupply = withTransistors
    .map((c, j) => ({
      ...c,
      supplyCap: decodeCall(transistorsI, 'supplyCap', supplyResults[2 * j]),
      minted: decodeCall(transistorsI, 'minted', supplyResults[2 * j + 1]),
    }))
    .filter((c) => c.supplyCap != null && c.minted != null && BigInt(c.minted) < BigInt(c.supplyCap));

  if (!withSupply.length) return null;

  const priceCalls = withSupply.flatMap((c) => [
    { target: c.transistors, allowFailure: true, callData: transistorsI.encodeFunctionData('mintPrice', []) },
    { target: c.transistors, allowFailure: true, callData: transistorsI.encodeFunctionData('protocolFee', []) },
    { target: c.transistors, allowFailure: true, callData: transistorsI.encodeFunctionData('BEM', []) },
  ]);
  const priceResults = await multicallRead(provider, priceCalls);

  let best = null;
  let okbAvailable = 0;
  let bemAvailable = 0;
  for (let j = 0; j < withSupply.length; j++) {
    const price = decodeCall(transistorsI, 'mintPrice', priceResults[3 * j]);
    const protocolFee = decodeCall(transistorsI, 'protocolFee', priceResults[3 * j + 1]);
    const bem = decodeCall(transistorsI, 'BEM', priceResults[3 * j + 2]) || ZERO;
    if (price == null || protocolFee == null) continue;
    // BEM 计价和 OKB 不是同一单位，不能直接比价；自动选板只比较 OKB 计价的处理器。
    if (String(bem).toLowerCase() !== ZERO) {
      bemAvailable++;
      continue;
    }
    okbAvailable++;
    const total = BigInt(price) + BigInt(protocolFee);
    if (best == null || total < best.total || (total === best.total && withSupply[j].i < best.i)) {
      best = {
        ...withSupply[j],
        price: BigInt(price),
        protocolFee: BigInt(protocolFee),
        total,
        bem: String(bem),
      };
    }
  }

  if (!best) {
    if (bemAvailable) {
      throw new Error(`有 ${bemAvailable} 个处理器还有余额，但都用 BEM 计价，无法按 OKB 比价；请用 --processor 手动指定。`);
    }
    return null;
  }
  onLog(`自动选板：${okbAvailable} 个 OKB 计价有余额${bemAvailable ? `（另有 ${bemAvailable} 个 BEM 计价已跳过）` : ''}，选 #${best.i}，mint ${formatEther(best.total)} OKB（最低）`);
  return {
    i: best.i,
    cpu: best.cpu,
    transistors: best.transistors,
    total: best.total,
    available: okbAvailable,
    scanned: count,
  };
}

function makeCall(op, key, target, data, value, gas) {
  return { op, key, target, data, value: String(value), gas: BigInt(gas), path: op };
}

async function sendCalls({ rpcUrl, address, key, agent, calls, statePath, cpu }) {
  const packDir = path.dirname(path.resolve(statePath));
  fs.mkdirSync(packDir, { recursive: true });
  const common = { packDir, calls, address, rpcUrl, container: cpu, noResume: true };
  const result = agent
    ? await sendPlanWithAgent({ ...common, strategy: 'tapepack-board' })
    : await sendPlan({ ...common, key });
  return result;
}

async function receiptOf(provider, hash) {
  const receipt = await provider.waitForTransaction(hash, 1, 180_000);
  if (!receipt) throw new Error(`等待交易回执超时：${hash}`);
  if (Number(receipt.status) !== 1) throw new Error(`交易失败：${hash}`);
  return receipt;
}

function findTapedOut(cpuC, receipt) {
  for (const log of receipt.logs || []) {
    try {
      const parsed = cpuC.interface.parseLog(log);
      if (parsed?.name === 'TapedOut') return parsed.args.circuitId;
    } catch {}
  }
  return null;
}

/**
 * 读取或创建电路板。dryRun 时只读，不发交易。
 * @param {{rpcUrl?:string,address?:string,key?:string,agent?:boolean,processor?:number,cpu?:string,token?:string,statePath:string,dryRun?:boolean,onLog?:(s:string)=>void}} opts
 */
export async function createBoard(opts) {
  const {
    rpcUrl: explicitRpc, address: givenAddress = '', key = null, agent = false,
    processor = null, cpu: cpuArg = '', token: tokenArg = '', statePath, dryRun = false, onLog = () => {},
  } = opts;
  if (agent && key) throw new Error('--agent 和 --key 只能选一个');
  if (!statePath) throw new Error('缺少电路板状态文件路径');

  const rpcUrl = explicitRpc || await chooseRpc(CHAIN.rpcs);
  const provider = new JsonRpcProvider(rpcUrl, CHAIN.id, { staticNetwork: true });
  const address = givenAddress || (agent ? await agentWalletAddress() : key ? new Wallet(key).address : '');
  if (!dryRun && !address) throw new Error('创建电路板需要 --agent 或 --key');

  let state = loadState(statePath) || {};
  let processorIndex = processor == null ? null : Number(processor);
  if (processorIndex != null && (!Number.isInteger(processorIndex) || processorIndex < 0)) {
    throw new Error('--processor 必须是非负整数');
  }

  const factoryC = new Contract(CHAIN.factory, ABI.factory, provider);
  let cpu = cpuArg || state.cpu;
  let autoSelection = null;
  if (!cpu && processorIndex == null) {
    const count = Number(await factoryC.cpuCount());
    const picked = await scanCheapestProcessor({ provider, count, onLog });
    if (!picked) throw new Error('所有已有处理器的晶体管都已 mint 完；当前 CLI 不创建 CPU，请用 tapecode 创建新 CPU 后再用 --cpu/--processor。');
    processorIndex = picked.i;
    cpu = picked.cpu;
    autoSelection = { mode: 'cheapest', scanned: picked.scanned, available: picked.available };
  } else if (!cpu) {
    const count = await factoryC.cpuCount();
    if (BigInt(processorIndex) >= BigInt(count)) {
      throw new Error(`处理器 #${processorIndex} 不存在；factory.cpuCount=${count}。当前 CLI 只使用已有处理器，不创建 CPU。`);
    }
    cpu = await factoryC.cpuAt(processorIndex);
  } else if (processorIndex == null) {
    const count = Number(await factoryC.cpuCount());
    let found = null;
    for (let i = 0; i < count; i++) {
      const candidate = await factoryC.cpuAt(i);
      if (String(candidate).toLowerCase() === String(cpu).toLowerCase()) { found = i; break; }
    }
    if (found == null) throw new Error(`找不到处理器 ${cpu} 在 factory 中的序号`);
    processorIndex = found;
  }
  if (processorIndex == null) throw new Error('无法确定处理器序号');
  if (!(await factoryC.isCPU(cpu))) throw new Error(`不是 TapeOut 处理器：${cpu}`);

  const cpuC = new Contract(cpu, ABI.cpu, provider);
  const transistors = await cpuC.transistors();
  const facts = await readBoardFacts(rpcUrl, { cpu, transistors, address });

  let tokenId = tokenArg ? BigInt(tokenArg) : (state.tokenId != null ? BigInt(state.tokenId) : null);
  if (tokenId == null && facts.transistorBalance < 1n && facts.minted >= facts.supplyCap) {
    throw new Error(`处理器 ${cpu} 的晶体管已 mint 完（${facts.minted}/${facts.supplyCap}）；请换一个 --processor 或创建新 CPU。`);
  }
  if (tokenId != null) {
    const owner = await cpuC.ownerOf(tokenId);
    if (!owner || owner.toLowerCase() === ZERO) throw new Error(`电路 NFT #${tokenId} 不存在`);
    if (address && owner.toLowerCase() !== address.toLowerCase()) {
      throw new Error(`电路 NFT #${tokenId} 的持有人是 ${owner}，不是当前钱包 ${address}`);
    }
    state = { ...state, cpu, transistors, tokenId: String(tokenId) };
  }

  const opened = tokenId != null ? await facts.openerC.isOpened(cpu, tokenId) : false;
  const container = tokenId != null ? await facts.openerC.accountOf(cpu, tokenId) : null;

  const steps = [];
  if (!tokenId) {
    if (facts.bem && facts.transistorBalance < 1n) {
      steps.push({ key: 'approve', label: `授权 BEM ${facts.mintCost} 给晶体管合约` });
    }
    if (facts.transistorBalance < 1n) steps.push({ key: 'mint', label: `mint 1 个晶体管（${facts.mintCost} wei）` });
    steps.push({ key: 'tapeout', label: `tapeout 流片（${facts.tapeoutFee} wei）` });
    steps.push({ key: 'open', label: `open 容器（${facts.openFee} wei）` });
  } else if (!opened) {
    steps.push({ key: 'open', label: `open 容器（${facts.openFee} wei）` });
  }

  const quote = {
    ok: true,
    chainId: CHAIN.id,
    chain: CHAIN.name,
    processor: processorIndex,
    selection: autoSelection,
    cpu,
    transistors,
    owner: address || null,
    tokenId: tokenId == null ? null : String(tokenId),
    opened,
    container,
    site: tokenId == null ? null : `${tokenId}.${CHAIN.area}.${processorIndex}`,
    gateway: tokenId == null ? null : `https://${tokenId}-${CHAIN.area}-${processorIndex}.tapekit.org/`,
    fees: {
      mintPriceWei: String(facts.mintPrice),
      mintProtocolFeeWei: String(facts.mintProtocolFee),
      mintCostWei: String(facts.mintCost),
      tapeoutFeeWei: String(facts.tapeoutFee),
      openFeeWei: String(facts.openFee),
      bem: facts.bem,
    },
    steps,
    statePath,
  };

  if (!steps.length) {
    saveState(statePath, state);
    return { ...quote, noop: true, container, opened: true };
  }

  if (dryRun) return { ...quote, dryRun: true };

  if (facts.bem && facts.transistorBalance < 1n) {
    const bemC = new Contract(facts.bem, ABI.bem, provider);
    const allowance = await bemC.allowance(address, transistors);
    if (BigInt(allowance) < facts.mintCost) {
      const approveCall = makeCall(
        'approve', 'board-approve', facts.bem,
        bemI.encodeFunctionData('approve', [transistors, facts.mintCost]),
        0n, 60_000n,
      );
      onLog(`授权 BEM：${facts.mintCost} wei → ${shortAddress(transistors)}`);
      await sendCalls({ rpcUrl, address, key, agent, calls: [approveCall], statePath, cpu });
    }
  }

  if (!tokenId && facts.transistorBalance < 1n) {
    const mintCall = makeCall(
      'mint', 'board-mint', transistors,
      transistorsI.encodeFunctionData('mint', [0, 1]),
      facts.bem ? 0n : facts.mintCost, 230_000n,
    );
    onLog('mint 晶体管...');
    const result = await sendCalls({ rpcUrl, address, key, agent, calls: [mintCall], statePath, cpu });
    const sent = result.sent.find((s) => s.op === 'mint');
    if (!sent?.hash) throw new Error('mint 没有返回交易哈希');
    await receiptOf(provider, sent.hash);
    onLog(`mint 完成：${sent.hash}`);
  }

  if (!tokenId) {
    const tapeoutCall = makeCall(
      'tapeout', 'board-tapeout', cpu,
      cpuI.encodeFunctionData('tapeout', [MIN_NETLIST, MIN_N_IN, MIN_N_OUT]),
      facts.tapeoutFee, 350_000n,
    );
    onLog('tapeout 流片...');
    const result = await sendCalls({ rpcUrl, address, key, agent, calls: [tapeoutCall], statePath, cpu });
    const sent = result.sent.find((s) => s.op === 'tapeout');
    if (!sent?.hash) throw new Error('tapeout 没有返回交易哈希');
    const receipt = await receiptOf(provider, sent.hash);
    const id = findTapedOut(cpuC, receipt);
    if (id == null) throw new Error(`tapeout 交易没有 TapedOut 事件：${sent.hash}`);
    tokenId = BigInt(id);
    state = { ...state, cpu, transistors, tokenId: String(tokenId) };
    saveState(statePath, state);
    onLog(`tapeout 完成：电路 NFT #${tokenId}，${sent.hash}`);
  }

  const isOpened = await facts.openerC.isOpened(cpu, tokenId);
  if (!isOpened) {
    const openCall = makeCall(
      'open', 'board-open', CHAIN.opener,
      openerI.encodeFunctionData('open', [cpu, tokenId]),
      facts.openFee, 250_000n,
    );
    onLog(`open 容器 #${tokenId}...`);
    const result = await sendCalls({ rpcUrl, address, key, agent, calls: [openCall], statePath, cpu });
    const sent = result.sent.find((s) => s.op === 'open');
    if (!sent?.hash) throw new Error('open 没有返回交易哈希');
    await receiptOf(provider, sent.hash);
    onLog(`open 完成：${sent.hash}`);
  }

  const finalContainer = await facts.openerC.accountOf(cpu, tokenId);
  const finalOpened = await facts.openerC.isOpened(cpu, tokenId);
  state = { ...state, cpu, transistors, tokenId: String(tokenId), container: finalContainer, opened: finalOpened };
  saveState(statePath, state);
  return {
    ...quote,
    tokenId: String(tokenId),
    container: finalContainer,
    opened: finalOpened,
    site: `${tokenId}.${CHAIN.area}.${processorIndex}`,
    gateway: `https://${tokenId}-${CHAIN.area}-${processorIndex}.tapekit.org/`,
    sent: true,
  };
}
