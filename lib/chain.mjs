// X Layer SiteRegistry 读取、部署计划与私钥发送。不包含任何服务费逻辑。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AbiCoder, Interface, JsonRpcProvider, Wallet } from 'ethers';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';

export const CHAIN = {
  id: 196,
  name: 'X Layer',
  area: 2,
  currency: 'OKB',
  explorer: 'https://www.oklink.com/xlayer',
  factory: '0x1f09daefa827f02cbb40967cc91b259763760761',
  opener: '0x536add8f30f03b69f6fbf29d425a816a0dc50106',
  registry: '0xd6efb7adcc9c83dc4924ad56f6a8e4e969b9adb6',
  binding: '0x68809fd2fb343aa57d0aeb7f33defe477c9666f9',
  bindingBlock: 70_995_259,
  cname: 'xlayer-origin.hashport.org',
  logRpc: 'https://xlayer-mainnet.rpc.sentio.xyz',
  rpcs: [
    'https://rpc.xlayer.tech',
    'https://xlayerrpc.okx.com',
    'https://xlayer.drpc.org',
    'https://196.rpc.thirdweb.com',
  ],
};

export const CHUNK_MAX = 24_000;
export const WINDOWS_CHUNK_MAX = 8_000;
const MAX_FILES = 5000;

/**
 * 默认分片大小：Windows 命令行总长度约 32K 字符，而 --input-data 是 hex，
 * 1 字节会变成 2 个字符，所以 Windows 默认收窄到 8KB，避免 `argument list too long`。
 * macOS/Linux 保持 24KB，减少交易数。
 */
export function defaultChunkMax(platform = process.platform) {
  return platform === 'win32' ? WINDOWS_CHUNK_MAX : CHUNK_MAX;
}

export function resolveChunkMax(value, platform = process.platform) {
  if (value == null || value === '') return defaultChunkMax(platform);
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1000 || n > CHUNK_MAX) {
    throw new Error(`--chunk-size 必须是 1000-${CHUNK_MAX} 之间的整数`);
  }
  return n;
}

export function chunkLimitLabel(platform = process.platform) {
  return platform === 'win32' ? 'Windows 命令行限制' : '默认';
}

const I = {
  factory: new Interface([
    'function cpuAt(uint256) view returns (address)',
    'function cpuCount() view returns (uint256)',
    'function isCPU(address) view returns (bool)',
    'function deployFee() view returns (uint256)',
    'function protocolFee() view returns (uint256)',
    'function bem() view returns (address)',
  ]),
  cpu: new Interface([
    'function ownerOf(uint256) view returns (address)',
    'function transistors() view returns (address)',
    'function TAPEOUT_FEE() view returns (uint256)',
    'function tapeout(bytes nl, uint32 nIn, uint32 nOut) payable returns (uint256)',
    'event TapedOut(uint256 indexed circuitId, address indexed author, uint32 gateCount, uint32 nState)',
  ]),
  transistors: new Interface([
    'function mint(uint256 id, uint256 amount) payable',
    'function mintPrice() view returns (uint256)',
    'function protocolFee() view returns (uint256)',
    'function BEM() view returns (address)',
    'function balanceOf(address account, uint256 id) view returns (uint256)',
  ]),
  bem: new Interface([
    'function approve(address spender, uint256 amount) returns (bool)',
    'function allowance(address owner, address spender) view returns (uint256)',
    'function balanceOf(address account) view returns (uint256)',
  ]),
  opener: new Interface([
    'function accountOf(address circuits, uint256 tokenId) view returns (address)',
    'function isOpened(address circuits, uint256 tokenId) view returns (bool)',
    'function open(address circuits, uint256 tokenId) payable returns (address)',
    'function FEE() view returns (uint256)',
  ]),
  binding: new Interface([
    'function isLive(string name, address container) view returns (bool)',
    'function isContainerLive(address container) view returns (bool)',
    'function monthlyFee() view returns (uint256)',
    'function bind(string name, address container, uint256 months) payable',
  ]),
  registry: new Interface([
    'function canEdit(address container, address who) view returns (bool)',
    'function pathCount(address container) view returns (uint256)',
    'function pathsRange(address container, uint256 from, uint256 n) view returns (string[])',
    'function fileInfo(address container, string path) view returns (uint32 size, string contentType, bytes32 sha256Hash, uint40 updatedAt, uint256 chunkCount)',
    'function fallbackPath(address container) view returns (string)',
    'function putFile(address container, string path, string contentType, bytes32 sha256Hash, bytes data)',
    'function appendChunk(address container, string path, uint256 expectIndex, bytes data)',
    'function removeFile(address container, string path)',
    'function setFallback(address container, string fallbackPath)',
  ]),
};

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function sha256Hex(bytes) {
  return '0x' + crypto.createHash('sha256').update(bytes).digest('hex');
}

export function shortAddress(address) {
  if (!address) return '';
  return address.slice(0, 6) + '…' + address.slice(-4);
}

export function parseSiteName(raw) {
  let input = String(raw || '').trim().toLowerCase();
  input = input.replace(/^https?:\/\//, '').split(/[/?]/)[0];
  if (input.endsWith('.tapekit.org')) input = input.slice(0, -'.tapekit.org'.length);
  if (input.endsWith('.tape')) input = input.slice(0, -5);
  if (/^\d+-\d+-\d+$/.test(input)) input = input.replace(/-/g, '.');
  let token, area, cpu;
  let match = input.match(/^#?([0-9]+)@(?:([0-9]+)\.)?([0-9]+)$/);
  if (match) {
    token = BigInt(match[1]); area = match[2] == null ? null : Number(match[2]); cpu = BigInt(match[3]);
  } else if ((match = input.match(/^([0-9]+)(?:\.([0-9]+))?\.([0-9]+)$/))) {
    token = BigInt(match[1]); area = match[2] == null ? null : Number(match[2]); cpu = BigInt(match[3]);
  } else {
    throw new Error('站点名格式不对，请输入 1.2.344 或 1-2-344.tapekit.org');
  }
  if (token <= 0n) throw new Error('站点 ID 必须大于 0');
  if (area != null && area !== CHAIN.area) throw new Error('当前只支持 X Layer 站点（区号 2）');
  const short = `${token}.${area == null ? '' : area + '.'}${cpu}`;
  return {
    token,
    area,
    cpu,
    short,
    name: short + '.tape',
    gateway: `https://${token}-${area == null ? CHAIN.area : area}-${cpu}.tapekit.org/`,
  };
}

/** 选一个可用的 RPC，并确认 chainId=196。 */
export async function chooseRpc(urls = CHAIN.rpcs) {
  let lastError;
  for (const url of urls) {
    try {
      const result = await rpcAt(url, 'eth_chainId', [], 8_000);
      if (BigInt(result) !== BigInt(CHAIN.id)) throw new Error(`chainId 不是 196：${url}`);
      return url;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('没有可用的 X Layer RPC');
}

export async function rpcAt(url, method, params = [], timeoutMs = 12_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
    const json = await response.json();
    if (json.error) throw new Error(json.error.message || 'RPC 错误');
    if (json.result == null) throw new Error('RPC 返回空结果');
    return json.result;
  } finally {
    clearTimeout(timer);
  }
}

export async function ethCall(rpcUrl, to, data) {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const result = await rpcAt(rpcUrl, 'eth_call', [{ to, data }, 'latest']);
      if (result && result !== '0x') return result;
      throw new Error('eth_call 返回空结果');
    } catch (error) {
      last = error;
      if (attempt < 2) await sleep(180 * (attempt + 1));
    }
  }
  throw last || new Error('eth_call 失败');
}

function decode(iface, method, data) {
  const result = iface.decodeFunctionResult(method, data);
  return result;
}

export async function resolveSite(rpcUrl, rawSiteName, walletAddress = '') {
  const parsed = parseSiteName(rawSiteName);
  const cpuRaw = await ethCall(rpcUrl, CHAIN.factory, I.factory.encodeFunctionData('cpuAt', [parsed.cpu]));
  const cpu = String(decode(I.factory, 'cpuAt', cpuRaw)[0]);
  if (!cpu || cpu === '0x0000000000000000000000000000000000000000') throw new Error('该处理器编号不存在');

  const containerRaw = await ethCall(rpcUrl, CHAIN.opener, I.opener.encodeFunctionData('accountOf', [cpu, parsed.token]));
  const container = String(decode(I.opener, 'accountOf', containerRaw)[0]);
  const owner = await ethCall(rpcUrl, cpu, I.cpu.encodeFunctionData('ownerOf', [parsed.token]))
    .then((raw) => String(decode(I.cpu, 'ownerOf', raw)[0]))
    .catch(() => '');
  const opened = await ethCall(rpcUrl, CHAIN.opener, I.opener.encodeFunctionData('isOpened', [cpu, parsed.token]))
    .then((raw) => Boolean(decode(I.opener, 'isOpened', raw)[0]))
    .catch(() => false);

  const live = await ethCall(rpcUrl, CHAIN.binding, I.binding.encodeFunctionData('isLive', [parsed.name, container]))
    .then((raw) => Boolean(decode(I.binding, 'isLive', raw)[0]))
    .catch(() => false);
  const containerLive = await ethCall(rpcUrl, CHAIN.binding, I.binding.encodeFunctionData('isContainerLive', [container]))
    .then((raw) => Boolean(decode(I.binding, 'isContainerLive', raw)[0]))
    .catch(() => false);

  const count = opened
    ? Number(decode(I.registry, 'pathCount', await ethCall(rpcUrl, CHAIN.registry, I.registry.encodeFunctionData('pathCount', [container])))[0])
    : 0;
  const fallback = opened
    ? String(decode(I.registry, 'fallbackPath', await ethCall(rpcUrl, CHAIN.registry, I.registry.encodeFunctionData('fallbackPath', [container])))[0] || '')
    : '';
  const canEdit = walletAddress && opened
    ? Boolean(decode(I.registry, 'canEdit', await ethCall(rpcUrl, CHAIN.registry, I.registry.encodeFunctionData('canEdit', [container, walletAddress])))[0])
    : false;

  return {
    ...parsed,
    cpu,
    container,
    owner,
    opened,
    live: Boolean(live || containerLive),
    count: Number(count || 0),
    fallback: fallback || '',
    canEdit,
    walletAddress,
  };
}

export async function readAllPaths(rpcUrl, container, count) {
  const paths = [];
  for (let from = 0; from < count; from += 200) {
    const take = Math.min(200, count - from);
    const raw = await ethCall(rpcUrl, CHAIN.registry, I.registry.encodeFunctionData('pathsRange', [container, from, take]));
    paths.push(...decode(I.registry, 'pathsRange', raw)[0].map(String));
  }
  return paths;
}

export async function readFileInfo(rpcUrl, container, filePath) {
  const raw = await ethCall(rpcUrl, CHAIN.registry, I.registry.encodeFunctionData('fileInfo', [container, filePath]));
  const info = decode(I.registry, 'fileInfo', raw);
  return {
    size: Number(info[0]),
    contentType: String(info[1]),
    sha: String(info[2]).toLowerCase(),
    updatedAt: Number(info[3]),
    chunkCount: Number(info[4]),
  };
}

export async function readExisting(rpcUrl, container, count) {
  if (!count) return new Map();
  const paths = await readAllPaths(rpcUrl, container, count);
  const infos = new Map();
  for (let i = 0; i < paths.length; i += 8) {
    const batch = paths.slice(i, i + 8);
    const values = await Promise.all(batch.map((p) => readFileInfo(rpcUrl, container, p).catch(() => null)));
    for (let j = 0; j < batch.length; j++) {
      if (values[j] && values[j].chunkCount > 0) infos.set(batch[j], values[j]);
    }
  }
  return infos;
}

/**
 * 生成不收费的部署调用序列。
 * @param {{path:string,bytes:Uint8Array,contentType?:string}[]} outputs
 * @param {string} container
 * @param {{fallback?:string, cleanup?:boolean, existing?:Map, noFallback?:boolean}} opts
 */
export function buildPlan(outputs, container, opts = {}) {
  const coder = AbiCoder.defaultAbiCoder();
  const chunkMaxExplicit = opts.chunkMax != null && opts.chunkMax !== '';
  const chunkMax = resolveChunkMax(opts.chunkMax);
  const calls = [];
  const existing = opts.existing || new Map();
  let skipped = 0;

  for (const output of outputs) {
    const old = existing.get(output.path);
    const sha = sha256Hex(output.bytes);
    if (old && old.sha && old.sha.toLowerCase() === sha.toLowerCase() && old.size === output.bytes.length) {
      skipped++;
      continue;
    }
    const first = output.bytes.subarray(0, chunkMax);
    calls.push({
      key: `put:${output.path}:${sha}`,
      op: 'putFile',
      path: output.path,
      target: CHAIN.registry,
      data: I.registry.encodeFunctionData('putFile', [
        container,
        output.path,
        output.contentType || 'application/octet-stream',
        sha,
        first,
      ]),
      gas: 155_000n + 220n * BigInt(first.length),
    });
    for (let offset = chunkMax, index = 1; offset < output.bytes.length; offset += chunkMax, index++) {
      const chunk = output.bytes.subarray(offset, offset + chunkMax);
      calls.push({
        key: `chunk:${output.path}:${index}`,
        op: 'appendChunk',
        path: `${output.path} #${index}`,
        target: CHAIN.registry,
        data: I.registry.encodeFunctionData('appendChunk', [container, output.path, BigInt(index), chunk]),
        gas: 100_000n + 220n * BigInt(chunk.length),
      });
    }
  }

  if (!opts.noFallback && opts.fallback !== 'index.html') {
    calls.push({
      key: 'fallback:index.html',
      op: 'setFallback',
      path: 'index.html',
      target: CHAIN.registry,
      data: I.registry.encodeFunctionData('setFallback', [container, 'index.html']),
      gas: 100_000n,
    });
  }

  if (opts.cleanup) {
    const keep = new Set(outputs.map((output) => output.path));
    for (const oldPath of existing.keys()) {
      if (keep.has(oldPath)) continue;
      calls.push({
        key: `remove:${oldPath}`,
        op: 'removeFile',
        path: oldPath,
        target: CHAIN.registry,
        data: I.registry.encodeFunctionData('removeFile', [container, oldPath]),
        gas: 90_000n,
      });
    }
  }

  return {
    calls,
    skipped,
    chunkMax,
    chunkMaxExplicit,
    totals: {
      bytes: outputs.reduce((sum, output) => sum + output.bytes.length, 0),
      calls: calls.length,
    },
  };
}

export function planHash(calls) {
  return sha256Hex(new TextEncoder().encode(calls.map((call) => call.key).join('|')));
}

export async function estimateGasPrices(rpcUrl, calls, address) {
  const provider = new JsonRpcProvider(rpcUrl, CHAIN.id, { staticNetwork: true });
  const out = [];
  for (const call of calls) {
    let estimate = null;
    if (address) {
      try {
        estimate = await provider.estimateGas({ from: address, to: call.target, data: call.data });
      } catch {}
    }
    const limit = estimate ? (estimate * 12n) / 10n : (call.gas * 12n) / 10n;
    out.push({ ...call, gasLimit: limit, estimated: estimate != null });
  }
  return out;
}

function progressFile(packDir) {
  return path.join(packDir, 'deploy-progress.json');
}

function loadProgress(packDir, container, hash) {
  try {
    const p = JSON.parse(fs.readFileSync(progressFile(packDir), 'utf8'));
    if (p.container?.toLowerCase() !== container.toLowerCase() || p.planHash !== hash) return new Set();
    return new Set(p.completed || []);
  } catch {
    return new Set();
  }
}

function saveProgress(packDir, container, hash, completed) {
  fs.writeFileSync(progressFile(packDir), JSON.stringify({
    container,
    planHash: hash,
    completed: [...completed],
    updatedAt: new Date().toISOString(),
  }, null, 2) + '\n');
}

async function waitReceipt(provider, hash, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const receipt = await provider.getTransactionReceipt(hash);
    if (receipt) return receipt;
    await sleep(2_000);
  }
  throw new Error('等待交易回执超时：' + hash);
}

function onchainosBin() {
  const exe = process.platform === 'win32' ? 'onchainos.exe' : 'onchainos';
  const candidates = [process.env.ONCHAINOS_BIN, path.join(homedir(), '.local', 'bin', exe)];
  for (const candidate of candidates) if (candidate && fs.existsSync(candidate)) return candidate;
  return exe;
}

function runOnchainos(args, timeoutMs = 240_000) {
  return new Promise((resolve, reject) => {
    execFile(onchainosBin(), args, { maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`onchainos 执行失败：${error.message}${stderr ? `\n${stderr}` : ''}`));
      resolve(String(stdout || stderr || '').trim());
    });
  });
}

function parseJsonOutput(text) {
  try { return JSON.parse(text); } catch {}
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(text.slice(first, last + 1)); } catch {}
  }
  return null;
}

function txHashOf(json) {
  return json?.data?.txHash || json?.data?.tx_hash || json?.txHash || json?.tx_hash || json?.hash || '';
}

function orderIdOf(json) {
  return json?.data?.orderId || json?.data?.order_id || json?.orderId || json?.order_id || json?.data?.id || '';
}

async function waitAgentOrder(orderId, chain) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const out = await runOnchainos(['wallet', 'history', '--chain', chain, '--order-id', String(orderId)], 45_000);
    const json = parseJsonOutput(out);
    const item = json?.data?.order || json?.data?.item || json?.data?.[0] || json?.data;
    const status = String(item?.txStatus || item?.status || '').toUpperCase();
    const txHash = item?.txHash || item?.tx_hash || '';
    if (txHash && (status === 'SUCCESS' || status === 'CONFIRMED' || status === '1')) return txHash;
    if (!status && txHash) return txHash;
    if (status === 'FAILED' || status === 'REVERTED' || status === '0') {
      throw new Error(`Agent 交易失败 order=${orderId} tx=${txHash || '-'}`);
    }
    await sleep(3_000);
  }
  throw new Error(`等待 Agent 订单超时：${orderId}`);
}

/** 读取本机 OnchainOS Agent 钱包地址，并确认已登录。 */
export async function agentWalletAddress(chain = 'xlayer') {
  // 本机 onchainos wallet status 偶发卡死（远端校验超时不返回）；给 15s 预算，失败则退回只读 addresses 校验。
  const statusRaw = await runOnchainos(['wallet', 'status', '--chain', chain], 15_000).catch(() => '');
  const status = parseJsonOutput(statusRaw);
  if (status && status.ok === false) throw new Error(`Agent 钱包状态异常：${statusRaw.slice(0, 300)}`);
  if (status?.data && status.data.loggedIn === false) throw new Error('Agent 钱包未登录，请先执行 onchainos wallet login');
  const addrRaw = await runOnchainos(['wallet', 'addresses', '--chain', chain]);
  const addr = parseJsonOutput(addrRaw);
  const entry = addr?.data?.[chain]?.[0] || addr?.data?.xlayer?.[0] || (Array.isArray(addr?.data) ? addr.data[0] : null);
  if (!entry?.address) throw new Error(`拿不到 Agent 钱包地址：${addrRaw.slice(0, 300)}`);
  return entry.address;
}

/**
 * 用本机 OnchainOS Agent 钱包逐笔发送。不读私钥，不走服务费。
 */
export async function sendPlanWithAgent(opts) {
  const { packDir, calls, address, rpcUrl, container, chain = 'xlayer', strategy = 'tapepack', noResume = false } = opts;
  if (!address) throw new Error('缺少 Agent 钱包地址');
  const provider = new JsonRpcProvider(rpcUrl, CHAIN.id, { staticNetwork: true });
  const hash = planHash(calls);
  const completed = noResume ? new Set() : loadProgress(packDir, container || '', hash);
  const sent = [];

  for (let index = 0; index < calls.length; index++) {
    const call = calls[index];
    if (completed.has(call.key)) {
      process.stderr.write(`[${index + 1}/${calls.length}] 跳过 ${call.op} ${call.path}（已完成）\n`);
      continue;
    }
    const base = [
      'wallet', 'contract-call', '--chain', chain, '--from', address,
      '--to', call.target, '--input-data', call.data, '--amt', String(call.value || '0'),
      '--biz-type', 'dapp', '--strategy', strategy,
    ];
    let out = await runOnchainos(base);
    let json = parseJsonOutput(out);
    let txHash = txHashOf(json);
    if (json?.confirming === true) {
      process.stderr.write(`[${index + 1}/${calls.length}] Agent 钱包需要二次确认，带 --force 重发\n`);
      out = await runOnchainos([...base, '--force']);
      json = parseJsonOutput(out);
      txHash = txHashOf(json);
    }
    if (!txHash) {
      const orderId = orderIdOf(json);
      if (!orderId) throw new Error(`Agent 钱包没有返回 txHash/orderId：${out.slice(0, 500)}`);
      process.stderr.write(`[${index + 1}/${calls.length}] Agent 订单 ${orderId}，等待上链\n`);
      txHash = await waitAgentOrder(orderId, chain);
    }
    process.stderr.write(`[${index + 1}/${calls.length}] Agent 广播 ${call.op} ${call.path}：${txHash}\n`);
    const receipt = await waitReceipt(provider, txHash);
    if (Number(receipt.status) !== 1) throw new Error(`交易失败：${txHash}`);
    completed.add(call.key);
    saveProgress(packDir, container || '', hash, completed);
    sent.push({
      index: index + 1,
      op: call.op,
      path: call.path,
      hash: txHash,
      gasUsed: String(receipt.gasUsed ?? 0),
    });
  }
  return { hash, completed: [...completed], sent, gasPrice: '0（Agent 钱包 / Gas Station）' };
}

/**
 * 用本地私钥逐笔发送。没有服务费，也不会从宿主读取私钥。
 * @param {{packDir:string,calls:any[],key:string,address:string,rpcUrl:string,gascap?:string,dryRun?:boolean,confirm?:boolean}} opts
 */
export async function sendPlan(opts) {
  const { packDir, calls, key, address, rpcUrl, dryRun = false } = opts;
  const provider = new JsonRpcProvider(rpcUrl, CHAIN.id, { staticNetwork: true });
  const wallet = key ? new Wallet(key) : null;
  if (wallet && wallet.address.toLowerCase() !== address.toLowerCase()) throw new Error('私钥地址和预期地址不一致');
  const hash = planHash(calls);
  const completed = opts.noResume ? new Set() : loadProgress(packDir, opts.container || '', hash);
  if (!dryRun && !wallet) throw new Error('发布需要 --key env:<变量名> 提供私钥');

  const gasPrice = opts.gasPrice
    ? BigInt(opts.gasPrice)
    : BigInt(await rpcAt(rpcUrl, 'eth_gasPrice', []));
  let nonce = wallet ? await provider.getTransactionCount(address, 'pending') : 0;
  const sent = [];

  for (let index = 0; index < calls.length; index++) {
    const call = calls[index];
    if (completed.has(call.key)) {
      process.stderr.write(`[${index + 1}/${calls.length}] 跳过 ${call.op} ${call.path}（已完成）\n`);
      continue;
    }
    let gasLimit = (call.gas * 12n) / 10n;
    try {
      const estimate = await provider.estimateGas({ from: address, to: call.target, data: call.data, value: BigInt(call.value || 0) });
      gasLimit = (estimate * 12n) / 10n;
    } catch {}
    if (dryRun) {
      sent.push({ index: index + 1, op: call.op, path: call.path, gasLimit: String(gasLimit), hash: null });
      continue;
    }
    if (!provider) throw new Error('RPC 未就绪');
    const raw = await wallet.signTransaction({
      to: call.target,
      data: call.data,
      value: BigInt(call.value || 0),
      gasLimit,
      gasPrice,
      nonce,
      chainId: CHAIN.id,
      type: 0,
    });
    const tx = await provider.broadcastTransaction(raw);
    process.stderr.write(`[${index + 1}/${calls.length}] 广播 ${call.op} ${call.path}：${tx.hash}\n`);
    const receipt = await waitReceipt(provider, tx.hash);
    if (Number(receipt.status) !== 1) throw new Error(`交易失败：${tx.hash}`);
    completed.add(call.key);
    saveProgress(packDir, opts.container || '', hash, completed);
    nonce++;
    sent.push({
      index: index + 1,
      op: call.op,
      path: call.path,
      hash: tx.hash,
      gasUsed: String(receipt.gasUsed ?? 0),
    });
  }
  return { hash, completed: [...completed], sent, gasPrice: String(gasPrice) };
}
