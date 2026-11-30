// 上链成本模型（Phase 0 版，待主网真实回执校准）。
//
// SiteRegistry 存储模型（tape:// SPEC v0.2）：
//   - 文件按 24,000B 分块，每块作为「分块合约」的代码存放 → 每字节 200 gas（Gcodedeposit）
//   - 交易 calldata 每非零字节 16 gas（压缩数据近似全非零，按 16 计）
//   - 每块一次合约创建 ≈ 32K gas；每次 putFile/appendChunk 调用的固定开销（路径/类型串、SSTORE 等）
//     按 putFile 60K、appendChunk 40K 估算
// 单文件上限 350 块（8.4MB），超出直接报错。

export const CHUNK_MAX = 24_000;
export const MAX_CHUNKS_PER_FILE = 350;
export const MAX_FILE_BYTES = CHUNK_MAX * MAX_CHUNKS_PER_FILE;

export function chunksFor(byteLen) {
  return Math.max(1, Math.ceil(byteLen / CHUNK_MAX));
}

/** 一组上链文件的 gas 估算。files: [{path, bytes}] */
export function estimateGasForFiles(files) {
  let bytes = 0, chunks = 0, calls = 0, overLimit = [];
  const perFile = files.map((f) => {
    if (f.bytes.length > MAX_FILE_BYTES) overLimit.push({ path: f.path, bytes: f.bytes.length });
    const c = chunksFor(f.bytes.length);
    bytes += f.bytes.length; chunks += c;
    calls += c; // putFile(首块) + appendChunk×(c-1) = c 次调用
    return { path: f.path, bytes: f.bytes.length, chunks: c };
  });
  const codeDeposit = BigInt(bytes) * 200n;
  const calldata = BigInt(bytes) * 16n + BigInt(files.length * 200); // 数据 + 路径/类型串粗估
  const creates = BigInt(chunks) * 32_000n;
  const callOverhead = BigInt(calls) * 45_000n; // putFile/appendChunk 平均
  const gasTotal = codeDeposit + calldata + creates + callOverhead;
  return {
    files: files.length, bytes, chunks, calls, perFile, overLimit,
    parts: { codeDeposit: codeDeposit.toString(), calldata: calldata.toString(), creates: creates.toString(), callOverhead: callOverhead.toString() },
    gasTotal: gasTotal.toString(),
    gasPerByteAvg: bytes ? (gasTotal / BigInt(bytes)).toString() : '0',
  };
}

/** gas → 费用。gasPrice 单位 gwei；nativePrice 为原生币美元价。 */
export function costOf(gasTotal, { gasPriceGwei = 1, nativePrice = 600 } = {}) {
  const gas = BigInt(gasTotal);
  // gas × gwei / 1e9 = 原生币数量；先乘 1000 取整再除回，避免浮点
  const native = (gas * BigInt(Math.round(gasPriceGwei * 1000))) / 10n ** 12n / 1000n;
  return {
    gas: gas.toString(),
    native: (Number(native * 10n ** 6n) / 1e6).toString(), // 原生币数量（字符串，6 位精度）
    usd: +(Number(native) * nativePrice).toFixed(2),
  };
}

export function estimateReport(files, opts = {}) {
  const est = estimateGasForFiles(files);
  const gasPrice = opts.gasPriceGwei ?? 1;
  const nativePrice = opts.nativePrice ?? 600;
  return { ...est, cost: costOf(est.gasTotal, { gasPriceGwei: gasPrice, nativePrice }), params: { gasPriceGwei: gasPrice, nativePrice } };
}

// —— 分链成本核算（BNB / X Layer / Base）—————————————————————————
// 三链合约同源，gas 语义一致；差异有两处：
//   1) gasPrice 与计价币不同（BNB / OKB / ETH）；
//   2) L2 的 calldata 要另付 L1 数据费（OP 系 GasPriceOracle 预部署合约，按字节线性）。
//      上传交易的 calldata 主要就是文件字节（每块 ≈24KB），L1 数据费与分块数成正比。
//      2026-10 实测：Base 每块约 1e-8 ETH（随 L1 波动），X Layer 当前补贴为 0（仍应实时查，政策可能变）。

import { id as keccakId } from 'ethers';
import { CHAINS, L1_FEE_ORACLE, nativeUsdOf } from './chains.mjs';

const SEL_GET_L1_FEE = keccakId('getL1Fee(bytes)').slice(0, 10);

async function rpc(url, method, params, fetchImpl) {
  const r = await fetchImpl(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
  });
  const j = await r.json();
  if (j.error) throw new Error(`${url} ${method}: ${JSON.stringify(j.error).slice(0, 120)}`);
  return j.result;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 逐节点 × 2 次尝试（300ms 退避）。公共节点对 oracle 调用各有怪癖：base.org 间歇限流、publicnode 会 panic。 */
async function tryRpcs(urls, fn) {
  let lastErr;
  for (const url of urls) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return await fn(url); } catch (e) { lastErr = e; if (attempt === 0) await sleep(300); }
    }
  }
  throw lastErr || new Error('no rpc');
}

/** 实时 gasPrice（gwei），依次尝试链的公共节点 */
export async function fetchGasPriceGwei(chain, fetchImpl = fetch) {
  return tryRpcs(chain.rpcs, (url) => rpc(url, 'eth_gasPrice', [], fetchImpl).then((h) => parseInt(h, 16) / 1e9));
}

/** 用真实 calldata 查 L1 数据费（wei，计价币计）。L1 链返回 0。 */
export async function fetchL1FeeWei(chain, callDataHex, fetchImpl = fetch) {
  if (!chain.isL2) return 0n;
  const data = SEL_GET_L1_FEE + encodeBytesArg(callDataHex);
  return tryRpcs(chain.rpcs, (url) =>
    rpc(url, 'eth_call', [{ to: L1_FEE_ORACLE, data }, 'latest'], fetchImpl).then((out) => BigInt(out)));
}

/**
 * L1 数据费费率探针（仅 L2）。
 * Base（Ecotone+）按 fastLZ 压缩后大小计费：重复样本 24KB 实测 1.3e-8 ETH，随机样本 5.8e-7 ETH，
 * 相差 ~43 倍——不能用重复样本，也不能用逐字节费率。TapePack 产物是 gzip（近随机、不可压缩），
 * 因此用两个**随机**尺寸样本解出 {固定开销, 每字节费率} 的线性模型；随机样本实测线性度良好
 * （4KB/24KB 每字节费率一致）。要精确值可对真实 calldata 直接 fetchL1FeeWei（注意部分节点对
 * 大 eth_call 会 panic，publicnode 实测如此）。
 */
export async function fetchL1FeeRates(chain, fetchImpl = fetch) {
  if (!chain.isL2) return null;
  const big = randomHex(4096), small = randomHex(96);
  const [fBig, fSmall] = await Promise.all([
    fetchL1FeeWei(chain, big, fetchImpl),
    fetchL1FeeWei(chain, small, fetchImpl),
  ]);
  const perByteWei = (fBig - fSmall) / BigInt(4096 - 96);
  const fixedWei = fSmall - perByteWei * 96n;
  return fixedWei >= 0n
    ? { mode: 'random-linear', fixedWei, perByteWei, sampled: { fBig: fBig.toString(), fSmall: fSmall.toString() } }
    : { mode: 'random-linear', fixedWei: 0n, perByteWei: fBig / 4096n, sampled: { fBig: fBig.toString(), fSmall: fSmall.toString() } };
}

/** 按费率模型本地计算一笔 calldata 的 L1 数据费（wei）。对 gzip 档案类载荷误差很小。 */
export function l1FeeWeiForHex(rates, callDataHex) {
  if (!rates) return 0n;
  const bytes = (callDataHex.length - 2) / 2;
  return rates.fixedWei + rates.perByteWei * BigInt(bytes);
}

function randomHex(n) {
  const b = new Uint8Array(n);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(b);
  else for (let i = 0; i < n; i++) b[i] = (Math.random() * 256) | 0; // 定价探针，非安全场景
  let h = '';
  for (const x of b) h += x.toString(16).padStart(2, '0');
  return '0x' + h;
}

function encodeBytesArg(hex) {
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  // ABI 动态 bytes：偏移 0x20（32 字节）→ 长度 → 数据按 32 字节字右补零
  const head = (0x20).toString(16).padStart(64, '0') + (h.length / 2).toString(16).padStart(64, '0');
  const tail = h.padEnd(Math.ceil(h.length / 64) * 64, '0');
  return head + tail;
}

/**
 * 某条链上的完整成本。callDatas：各笔上传交易的 calldata（hex），用于精确计 L1 数据费；
 * 传空则按「每块 24KB 非零字节」近似。
 */
export function chainCost(chain, gasEst, { gasPriceGwei, nativeUsd, l1FeeWeiPerCall = null, calls = null }) {
  const gas = BigInt(gasEst.gasTotal);
  const gasPriceWei = BigInt(Math.round(gasPriceGwei * 1e9));
  const execWei = gas * gasPriceWei; // 精确 wei，最后才换算，避免整除截断
  const nCalls = calls != null ? BigInt(calls) : BigInt(gasEst.calls);
  let l1Wei = 0n;
  let l1FeeMode = chain.isL2 ? 'skipped' : 'l1-chain'; // skipped = 未联网查，按 0 计（Base 实测约 1e-8 ETH/块，占比极小）
  if (chain.isL2 && l1FeeWeiPerCall != null) { l1Wei = BigInt(l1FeeWeiPerCall) * nCalls; l1FeeMode = 'oracle'; }
  const totalWei = execWei + l1Wei;
  const execNative = Number(execWei) / 1e18;
  const l1Native = Number(l1Wei) / 1e18;
  const totalNative = Number(totalWei) / 1e18;
  const usd = +(totalNative * nativeUsd).toFixed(4);
  return {
    chain: chain.key, chainId: chain.chainId, currency: chain.currency,
    bytes: gasEst.bytes, files: gasEst.files, chunks: gasEst.chunks, calls: Number(nCalls),
    gas: gas.toString(), gasPriceGwei, nativeUsd,
    execNative,
    l1FeeMode,
    l1DataNative: l1Native,
    totalNative: +totalNative.toFixed(8), totalUsd: usd,
    usdPerKb: +(usd / (gasEst.bytes / 1024)).toFixed(4),
  };
}

/** 实时取价并核算一条链（gasPrice 与 L1 数据费走链上查询，币价用注入值/兜底快照） */
export async function estimateForChain(files, chain, opts = {}) {
  const fetchImpl = opts.fetch || fetch;
  const gasEst = estimateGasForFiles(files);
  const gasPriceGwei = opts.gasPriceGwei ?? (await fetchGasPriceGwei(chain, fetchImpl));
  const nativeUsd = nativeUsdOf(chain, opts.nativeUsd || {});
  let l1WeiTotal = null;
  if (chain.isL2 && opts.callDatas && opts.callDatas.length) {
    const rates = await fetchL1FeeRates(chain, fetchImpl);
    l1WeiTotal = opts.callDatas.reduce((s, d) => s + l1FeeWeiForHex(rates, d), 0n);
  }
  // chainCost 接口按「每笔平均」计；这里换算保持兼容
  const l1FeeWeiPerCall = l1WeiTotal != null ? l1WeiTotal / BigInt(opts.callDatas.length) : null;
  return { gasEstimate: gasEst, cost: chainCost(chain, gasEst, { gasPriceGwei, nativeUsd, l1FeeWeiPerCall, calls: opts.callDatas?.length }) };
}

/** 三链对比（默认全链）。 */
export async function compareChains(files, opts = {}) {
  const list = opts.chains || CHAINS;
  const rows = [];
  for (const chain of list) {
    try { rows.push((await estimateForChain(files, chain, opts)).cost); }
    catch (e) { rows.push({ chain: chain.key, error: String(e.message || e).slice(0, 120) }); }
  }
  return rows;
}
