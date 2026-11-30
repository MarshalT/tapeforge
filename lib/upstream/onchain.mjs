// 直接上链（浏览器 / Node 共用，无 Node 依赖）：容器发现、上传计划、操作员模式上传。
// 流程与 TapeCode 一致：主钱包给临时钱包（操作员）充值 → 主钱包 setOperator 授权 →
// 临时钱包逐笔写文件 → 剩余余额退回主钱包并删除临时钥匙。主钱包只需签 1~2 笔。
//
// 读链走自带的 JSON-RPC 客户端（限流重试 + 节点轮换），签名/编码用 ethers。
// 主钱包是任意 EIP-1193 provider（浏览器扩展 / WalletConnect / 测试桩）。

import { Interface, Wallet, Transaction, sha256, keccak256, toUtf8Bytes, getAddress, parseEther, getBytes } from 'ethers';
import { NETWORKS } from '../../vendor/tapekit/config.js';
import { formatName, parseInput } from '../../vendor/tapekit/name.js';
import { chainByKey, chainById, L1_FEE_ORACLE } from './chains.mjs';
import { buildDeployPlan } from './deploy-plan.mjs';
import { CHUNK_MAX } from './estimate.mjs';
import { parseLoaderGroups, volumesOf, resolveBaseFile } from './incremental.mjs';
import { LOADER_JS, BASE_JS, INDEX_PATH, EMBED_MAX } from './assemble.mjs';
import { extractAll } from './tpk.mjs';
import { isDotPath } from './external.mjs';

export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
// 授权窗口尽量短（审计建议）：2 小时足够一次上传（含大站点数百笔写入）；TapeCode 为 24 小时
export const OPERATOR_TTL = 2 * 3600;       // 授权 2 小时
export const OPERATOR_MARGIN = 30 * 60;     // 剩余有效期不足 30 分钟就重新授权
// 充值缓冲（用不完的会退回）：TapeCode 在需要额之外多充 0.001 原生币
const FUND_BUFFER = { xlayer: parseEther('0.001'), bnb: parseEther('0.0002'), base: parseEther('0.00003') };
const CALL_BATCH = 400;                      // Multicall3 每批调用数（与 TapeCode 相同）
const SCAN_PAR = 8;                          // 扫持有的电路编号：并发批数（16 反而被公共节点限流变慢）
const SCAN_BATCH = 1000;                     // 扫编号每批个数（大批少请求：限流按请求数算）

export const INTERFACES = {
  multicall: new Interface(['function aggregate3((address target,bool allowFailure,bytes callData)[] calls) view returns ((bool success,bytes returnData)[])']),
  factory: new Interface(['function cpuCount() view returns (uint256)', 'function cpuAt(uint256) view returns (address)']),
  cpu: new Interface([
    'function balanceOf(address) view returns (uint256)', 'function ownerOf(uint256) view returns (address)',
    'function nextId() view returns (uint256)', 'function name() view returns (string)',
  ]),
  opener: new Interface(['function accountOf(address circuits, uint256 tokenId) view returns (address)', 'function isOpened(address circuits, uint256 tokenId) view returns (bool)']),
  binding: new Interface([
    'function isLive(string name, address container) view returns (bool)', 'function paidUntil(bytes32 nameHash, address container) view returns (uint40)',
    'function isContainerLive(address container) view returns (bool)', 'function containerPaidUntil(address container) view returns (uint40)',
  ]),
  registry: new Interface([
    'function setOperator(address container, address op, uint256 ttl)',
    'function canEdit(address container, address who) view returns (bool)',
    'function operatorOf(address container) view returns (address)', 'function operatorUntil(address container) view returns (uint40)',
    'function pathCount(address container) view returns (uint256)',
    'function pathsRange(address container, uint256 from, uint256 n) view returns (string[])',
    'function fileInfo(address container, string path) view returns (uint32 size, string contentType, bytes32 sha256Hash, uint40 updatedAt, uint256 chunkCount)',
    'function fallbackPath(address container) view returns (string)',
    'function read(address container, string path) view returns (bytes)',
    'function readRange(address container, string path, uint256 offset, uint256 len) view returns (bytes)',
  ]),
  l1: new Interface(['function getL1Fee(bytes) view returns (uint256)']),
};

const I = INTERFACES;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => '0x' + BigInt(n).toString(16);

// —— JSON-RPC：限流/网络错误重试并轮换节点；合约回滚等确定性错误直接抛 ——
export function rpcClient(urls, { fetchImpl = (...a) => fetch(...a) } = {}) {
  let cur = 0;
  async function call(method, params = []) {
    let last;
    for (let attempt = 0; attempt < urls.length * 4; attempt++) {
      const url = urls[(cur + attempt) % urls.length];
      try {
        const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
        const j = await res.json().catch(() => null);
        if (!j || res.status === 429) throw new Error('http ' + res.status);
        if (j.error) {
          const msg = String(j.error.message || '');
          if (/rate|limit|busy|too many|timeout|unavailable|try again/i.test(msg)) { last = new Error(msg); await sleep(400 * (attempt + 1)); continue; }
          const e = new Error(msg); e.rpc = j.error; throw e;
        }
        cur = (cur + attempt) % urls.length;
        return j.result;
      } catch (e) {
        if (e.rpc) throw e;
        last = e; await sleep(300 * (attempt + 1));
      }
    }
    throw last || new Error('rpc failed: ' + method);
  }
  return { call, urls };
}

/** 链上下文：地址表来自 TapeKit 内核配置（与查看器/网关同源），读链节点用 TapeKit 的节点表 */
export function chainContext(key, { rpcUrls, fetchImpl } = {}) {
  const c = chainByKey(key);
  if (!c) throw new Error('unknown chain: ' + key);
  const net = NETWORKS.find((n) => n.chainId === c.chainId);
  const rpc = rpcClient(rpcUrls || [...net.rpcs], { fetchImpl });
  return {
    key: c.key, chainId: c.chainId, name: c.name, currency: c.currency, area: net.area ?? null, explorer: c.explorer,
    registry: getAddress(net.registries[0]), opener: getAddress(net.opener), factory: getAddress(net.factory), binding: getAddress(net.binding),
    l1Oracle: c.key === 'base' ? L1_FEE_ORACLE : null, rpc,
  };
}

const ethCall = (ctx, to, data) => ctx.rpc.call('eth_call', [{ to, data }, 'latest']);
async function read(ctx, to, iface, fn, args = []) {
  return iface.decodeFunctionResult(fn, await ethCall(ctx, to, iface.encodeFunctionData(fn, args)));
}

/** Multicall3 批量只读调用；失败项为 null */
export async function multicall(ctx, calls, batchSize = CALL_BATCH) {
  const out = new Array(calls.length).fill(null);
  for (let i = 0; i < calls.length; i += batchSize) {
    const batch = calls.slice(i, i + batchSize);
    const data = I.multicall.encodeFunctionData('aggregate3', [batch.map((c) => ({ target: c.target, allowFailure: true, callData: c.callData }))]);
    const [res] = I.multicall.decodeFunctionResult('aggregate3', await ethCall(ctx, MULTICALL3, data));
    res.forEach(([ok, ret], k) => { if (ok && ret !== '0x') out[i + k] = ret; });
  }
  return out;
}
const dec = (iface, fn, ret) => { if (ret == null) return null; try { return iface.decodeFunctionResult(fn, ret); } catch { return null; } };

/**
 * 列出钱包在本链持有的电路容器。处理器合约不支持枚举，做法：
 * 全部处理器 balanceOf → 有余额的处理器在 1..nextId() 上批量 ownerOf（nextId = 已铸造数量，主网实测为最大编号）。
 * @param {{ cache?: { get(k): any, set(k, v): void }, onProgress?: (p) => void }} [opts] cache 存处理器地址表（只增不改）
 * @returns {Promise<Array<{ name, cpuIndex, cpu, cpuName, tokenId, container, opened, live, paidUntil }>>}
 */
export async function listContainers(ctx, owner, opts = {}) {
  owner = getAddress(owner);
  const prog = opts.onProgress || (() => {});
  const cacheKey = 'cpus-' + ctx.chainId;
  const n = Number((await read(ctx, ctx.factory, I.factory, 'cpuCount'))[0]);
  let cpus = (opts.cache?.get(cacheKey) || []).slice(0, n);
  if (cpus.length < n) {
    prog({ phase: 'cpus', done: cpus.length, total: n });
    const idx = Array.from({ length: n - cpus.length }, (_, k) => cpus.length + k);
    const res = await multicall(ctx, idx.map((i) => ({ target: ctx.factory, callData: I.factory.encodeFunctionData('cpuAt', [i]) })));
    cpus = cpus.concat(res.map((r) => (dec(I.factory, 'cpuAt', r)?.[0]) || null));
    if (cpus.every(Boolean)) opts.cache?.set(cacheKey, cpus);
  }
  prog({ phase: 'balances', total: n });
  const bals = await multicall(ctx, cpus.map((a) => ({ target: a, callData: I.cpu.encodeFunctionData('balanceOf', [owner]) })));
  const held = cpus.map((cpu, i) => ({ cpu, cpuIndex: i, bal: Number(dec(I.cpu, 'balanceOf', bals[i])?.[0] ?? 0) })).filter((x) => x.cpu && x.bal > 0);

  // 处理器不支持枚举（无 ERC721Enumerable），公共节点也不给长区间 eth_getLogs，只能按编号批量 ownerOf。
  // 多批并发（SCAN_PAR 路，每批 SCAN_BATCH 个），从新到旧扫，找齐 balanceOf 个数即停。
  // 增量：缓存里记着上次找到的编号与当时的最大编号——先核对旧编号是否仍归你、只扫新铸的编号，
  // 个数与 balanceOf 对上就不再全扫（对不上，比如别人转给你一个旧编号，才退回全扫）。
  // 2026-10-17 BNB 实测（处理器 30，17,871 个编号，持有 6 个）：串行 60 秒 → 并发约 25 秒；增量复扫约 1 秒
  const ownerOfAll = async (cpu, ids) => {
    const mine = [];
    for (let i = 0; i < ids.length; i += SCAN_BATCH * SCAN_PAR) {
      const chunk = ids.slice(i, i + SCAN_BATCH * SCAN_PAR);
      const parts = [];
      for (let j = 0; j < chunk.length; j += SCAN_BATCH) parts.push(chunk.slice(j, j + SCAN_BATCH));
      const results = await Promise.all(parts.map((p) => multicall(ctx, p.map((id) => ({ target: cpu, callData: I.cpu.encodeFunctionData('ownerOf', [id]) })), SCAN_BATCH)));
      results.forEach((res, b) => res.forEach((r, k) => { const o = dec(I.cpu, 'ownerOf', r)?.[0]; if (o && getAddress(o) === owner) mine.push(parts[b][k]); }));
    }
    return mine;
  };
  const tokKey = 'tokens-' + ctx.chainId + '-' + owner;
  const prev = opts.cache?.get(tokKey) || {}; // { [cpu]: { max, ids } }
  const next = {};
  const tokens = [];
  for (const h of held) {
    const max = Number((await read(ctx, h.cpu, I.cpu, 'nextId'))[0]);
    const p = prev[h.cpu];
    let ids = null;
    if (p && p.max <= max) {
      const range = (a, b) => Array.from({ length: Math.max(0, b - a + 1) }, (_, k) => a + k);
      const quick = await ownerOfAll(h.cpu, [...p.ids, ...range(p.max + 1, max)]);
      if (quick.length === h.bal) ids = quick;
      prog({ phase: 'tokens', cpuIndex: h.cpuIndex, scanned: max, max, found: tokens.length + quick.length, quick: true });
    }
    if (!ids) {
      ids = [];
      let hi = max, scanned = 0;
      while (hi >= 1 && ids.length < h.bal) {
        const lo = Math.max(1, hi - SCAN_BATCH * SCAN_PAR + 1);
        ids.push(...(await ownerOfAll(h.cpu, Array.from({ length: hi - lo + 1 }, (_, k) => hi - k))));
        scanned += hi - lo + 1; hi = lo - 1;
        prog({ phase: 'tokens', cpuIndex: h.cpuIndex, scanned, max, found: tokens.length + ids.length });
      }
    }
    next[h.cpu] = { max, ids };
    for (const id of ids) tokens.push({ ...h, tokenId: id });
  }
  opts.cache?.set(tokKey, next);
  return describeTokens(ctx, tokens);
}

/** (处理器, #ID) → 容器、开通状态、公开状态与有效期 */
async function describeTokens(ctx, tokens) {
  if (!tokens.length) return [];
  const accts = await multicall(ctx, tokens.flatMap((t) => [
    { target: ctx.opener, callData: I.opener.encodeFunctionData('accountOf', [t.cpu, t.tokenId]) },
    { target: ctx.opener, callData: I.opener.encodeFunctionData('isOpened', [t.cpu, t.tokenId]) },
    { target: t.cpu, callData: I.cpu.encodeFunctionData('name') },
  ]));
  const items = tokens.map((t, i) => ({
    name: formatName(t.tokenId, t.cpuIndex, 'tape', ctx.area),
    cpuIndex: t.cpuIndex, cpu: t.cpu, tokenId: t.tokenId,
    cpuName: String(dec(I.cpu, 'name', accts[3 * i + 2])?.[0] ?? '').slice(0, 40),
    container: getAddress(dec(I.opener, 'accountOf', accts[3 * i])[0]),
    opened: !!dec(I.opener, 'isOpened', accts[3 * i + 1])?.[0],
  }));
  // 公开状态（kernel.js 同款判定）：按名字绑定或按容器绑定任一有效即公开，有效期取两者较晚
  const st = await multicall(ctx, items.flatMap((it) => [
    { target: ctx.binding, callData: I.binding.encodeFunctionData('isLive', [it.name, it.container]) },
    { target: ctx.binding, callData: I.binding.encodeFunctionData('paidUntil', [keccak256(toUtf8Bytes(it.name)), it.container]) },
    { target: ctx.binding, callData: I.binding.encodeFunctionData('isContainerLive', [it.container]) },
    { target: ctx.binding, callData: I.binding.encodeFunctionData('containerPaidUntil', [it.container]) },
  ]));
  items.forEach((it, i) => {
    const v = (k, fn) => dec(I.binding, fn, st[4 * i + k])?.[0];
    it.live = !!v(0, 'isLive') || !!v(2, 'isContainerLive');
    const until = [v(1, 'paidUntil'), v(3, 'containerPaidUntil')].map((x) => Number(x ?? 0));
    it.paidUntil = Math.max(...until) || null;
  });
  return items.sort((a, b) => a.cpuIndex - b.cpuIndex || a.tokenId - b.tokenId);
}

/** 手动输入站点名（1.2.344 / #1@2.344 / 1.2.344.tape）→ 容器信息；名字必须属于本链 */
export async function resolveContainer(ctx, input) {
  const p = parseInput(String(input).trim().replace(/^(web\+)?tape:\/\//i, '').split('/')[0]);
  if (p.kind !== 'name') throw new Error('请输入站点名，如 1.2.344');
  if ((p.area ?? null) !== ctx.area) throw new Error(`${input} 不属于 ${ctx.name}`);
  const cpu = (await read(ctx, ctx.factory, I.factory, 'cpuAt', [p.cpu]))[0];
  const [item] = await describeTokens(ctx, [{ cpu, cpuIndex: Number(p.cpu), tokenId: Number(p.tokenId) }]);
  const owner = await read(ctx, cpu, I.cpu, 'ownerOf', [p.tokenId]).then((r) => getAddress(r[0]), () => null);
  return { ...item, holder: owner };
}

/** 链上现状：路径 → { size, sha, chunks }，以及 fallback */
export async function siteState(ctx, container) {
  const n = Number((await read(ctx, ctx.registry, I.registry, 'pathCount', [container]))[0]);
  const paths = [];
  for (let from = 0; from < n; from += 200) {
    paths.push(...(await read(ctx, ctx.registry, I.registry, 'pathsRange', [container, from, Math.min(200, n - from)]))[0]);
  }
  const infos = await multicall(ctx, paths.map((p) => ({ target: ctx.registry, callData: I.registry.encodeFunctionData('fileInfo', [container, p]) })));
  const files = new Map();
  paths.forEach((p, i) => {
    const r = dec(I.registry, 'fileInfo', infos[i]);
    if (r && Number(r.chunkCount) > 0) files.set(p, { size: Number(r.size), sha: r.sha256Hash.toLowerCase(), chunks: Number(r.chunkCount) });
  });
  const fallback = (await read(ctx, ctx.registry, I.registry, 'fallbackPath', [container]))[0];
  return { files, fallback };
}

const RANGE = 96 * 1024; // 与 TapeKit 内核 / 网关一致：大文件按 96KB 分段 readRange

const READ_CONCURRENCY = 6; // 分段并发读取（公共节点限流时由 rpcClient 退避重试）

/** 有限并发 map：保持结果顺序 */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

/** 读链上一个文件的全部字节（大文件 96KB 分段并发 readRange），并按 fileInfo 声明的 SHA-256 校验 */
export async function readSiteFile(ctx, container, path, info) {
  let bytes;
  if (info.size <= RANGE) bytes = getBytes((await read(ctx, ctx.registry, I.registry, 'read', [container, path]))[0]);
  else {
    bytes = new Uint8Array(info.size);
    const offs = Array.from({ length: Math.ceil(info.size / RANGE) }, (_, k) => k * RANGE);
    await pool(offs, READ_CONCURRENCY, async (o) => {
      bytes.set(getBytes((await read(ctx, ctx.registry, I.registry, 'readRange', [container, path, o, Math.min(RANGE, info.size - o)]))[0]), o);
    });
  }
  if (bytes.length !== info.size || sha256(bytes).toLowerCase() !== info.sha) throw new Error(`链上文件校验失败：${path}`);
  return bytes;
}

async function gunzipBytes(u8) {
  return new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}

/**
 * 增量基准：读链上 loader 入口里的卷表（多页站点还有 tpk-base.js 里内嵌的首屏卷），再读各卷。只下载卷索引（INDEX_PATH，在每层的首屏文本卷里）没列出的卷——
 * 首屏文本卷（gzip，通常很小）；存储卷与延后卷（图片 / wasm / 懒加载路由等）有索引就不下载，只给路径
 * （incremental.archiveState 按索引还原）。内嵌在入口里的卷直接从卷表解出。没有索引的旧档案退回整卷下载。
 * 不是 TapePack 站点、或单文件模式（档案整个内嵌在入口里）时返回 null。
 * @param {{ onProgress?: (p: { phase: string, path?: string, bytes?: number }) => void }} [opts]
 * @returns {Promise<{ groups, volumes, baseFile: Set<string>, downloaded: number, skipped: number } | null>}
 *   baseFile：内嵌在 tpk-base.js 里的卷（增量时沿用）；downloaded / skipped：下载 / 免下载的卷字节数
 */
export async function fetchBase(ctx, container, opts = {}) {
  const prog = opts.onProgress || (() => {});
  const st = await siteState(ctx, container);
  const entry = st.files.has(LOADER_JS) ? LOADER_JS : st.files.has('index.html') ? 'index.html' : null;
  if (!entry) return null;
  const raw = parseLoaderGroups(new TextDecoder().decode(await readSiteFile(ctx, container, entry, st.files.get(entry))));
  if (!raw) return null;
  // 多页站点内嵌的首屏卷在 tpk-base.js 里
  const baseText = raw.some((g) => g[2] === 1) && st.files.has(BASE_JS)
    ? new TextDecoder().decode(await readSiteFile(ctx, container, BASE_JS, st.files.get(BASE_JS))) : null;
  const resolved = resolveBaseFile(raw, baseText);
  if (!resolved) return null;
  const { groups, baseFile } = resolved;
  const volumes = volumesOf(groups);
  // 单文件模式（整站内嵌）不做增量：沿用会把整个档案一直塞在入口里
  if (volumes.filter((v) => v.embedded).reduce((s, v) => s + v.bytes.length, 0) > EMBED_MAX) return null;
  if (!volumes.every((v) => v.embedded || st.files.has(v.path))) return null;
  // 先取首屏文本卷（索引在这里），再看其余卷是否已被索引覆盖
  const indexed = new Set();
  const scan = async (v) => {
    const ix = extractAll(await gunzipBytes(v.bytes)).get(INDEX_PATH);
    if (ix) for (const k of Object.keys(JSON.parse(new TextDecoder().decode(ix)).vols || {})) indexed.add(k);
  };
  let downloaded = 0, skipped = 0;
  const firstText = volumes.filter((v) => v.gz && !v.lazy);
  await pool(firstText, 3, async (v) => {
    if (!v.bytes) { prog({ phase: 'text', path: v.path }); v.bytes = await readSiteFile(ctx, container, v.path, st.files.get(v.path)); downloaded += v.bytes.length; }
    await scan(v);
  });
  for (const v of volumes) {
    if (v.bytes) continue;
    if (indexed.has(v.path)) { skipped += st.files.get(v.path).size; continue; }
    prog({ phase: v.gz ? 'text' : 'stored', path: v.path });
    v.bytes = await readSiteFile(ctx, container, v.path, st.files.get(v.path));
    downloaded += v.bytes.length;
  }
  return { groups, volumes, baseFile, downloaded, skipped };
}

/** 站点名所属的链（名字里的区号：无 = BNB，2 = X Layer，3 = Base） */
export function chainKeyOf(input) {
  const p = parseInput(String(input).trim().replace(/^(web\+)?tape:\/\//i, '').split('/')[0]);
  const area = p.area ?? null;
  const c = NETWORKS.find((n) => (n.area ?? null) === area);
  if (!c) throw new Error('无法识别站点所在的链：' + input);
  return chainById(c.chainId).key;
}

export async function gasPriceOf(ctx) {
  return BigInt(await ctx.rpc.call('eth_gasPrice'));
}

/**
 * 上传计划：与链上逐文件比对（大小 + SHA-256 一致即跳过），只传变化的文件；fallback 不同才设。
 * @param {{ fallback?: string, removeLeftovers?: boolean }} [opts] removeLeftovers：删除链上有、本地没有的文件
 */
export async function planUpload(ctx, container, outputs, opts = {}) {
  const fallback = opts.fallback ?? 'index.html';
  const state = await siteState(ctx, container);
  const todo = [], skipped = [], resume = {};
  for (const o of outputs) {
    const r = state.files.get(o.path);
    if (o.keep) { // 增量保留卷：链上已有，不重传
      if (!r) throw new Error(`增量保留卷 ${o.path} 不在链上：请重新读取链上档案后再上传`);
      skipped.push(o.path);
      continue;
    }
    const sha = sha256(o.bytes).toLowerCase();
    if (r && r.size === o.bytes.length && r.sha === sha) skipped.push(o.path);
    else {
      todo.push(o);
      // 半截文件（上次写到一半中断）：链上声明的完整哈希与本地一致、已写的都是整块 → 从断点接着追加，不从头重写
      if (r && r.sha === sha && r.size < o.bytes.length && r.chunks > 0 && r.size === r.chunks * CHUNK_MAX) resume[o.path] = r.chunks;
    }
  }
  const local = new Set(outputs.map((o) => o.path));
  // 点开头的目录（.well-known/ 等）打包时不进档案、只靠链上原样保留，别的程序直接读它们：删除多余文件时不删
  const extra = [...state.files.keys()].filter((p) => !local.has(p));
  const leftovers = extra.filter((p) => !isDotPath(p)), keptDot = extra.filter(isDotPath);
  const plan = buildDeployPlan(todo, container, {
    registry: ctx.registry,
    fallback: state.fallback === fallback ? undefined : fallback,
    remove: opts.removeLeftovers ? leftovers : [],
  });
  // 续传：去掉断点之前的 putFile / appendChunk
  if (Object.keys(resume).length) plan.calls = plan.calls.filter((c) => !(c.path in resume) || (c.op === 'appendChunk' && c.expectIndex >= resume[c.path]) || (c.op !== 'putFile' && c.op !== 'appendChunk'));
  const gasPrice = await gasPriceOf(ctx);
  const gas = plan.calls.reduce((s, c) => s + BigInt(c.gasEstimate), 0n);
  let l1Fee = 0n;
  if (ctx.l1Oracle && plan.calls.length) {
    // L1 数据费：按每笔调用数据单独估（Base 的 getL1Fee 对未签名序列化交易计费）
    const fees = await multicall(ctx, plan.calls.map((c) => ({ target: ctx.l1Oracle, callData: I.l1.encodeFunctionData('getL1Fee', [unsignedFor(ctx, c.data, gasPrice)]) })));
    l1Fee = fees.reduce((s, r) => s + BigInt(dec(I.l1, 'getL1Fee', r)?.[0] ?? 0n), 0n);
  }
  return {
    container, calls: plan.calls, todo: todo.map((o) => o.path), skipped, leftovers, keptDot, resume,
    fallbackChange: state.fallback === fallback ? null : { from: state.fallback, to: fallback },
    bytes: todo.reduce((s, o) => s + o.bytes.length, 0),
    gas, gasPrice, l1Fee, costWei: gas * gasPrice + l1Fee,
    sha: Object.fromEntries(todo.map((o) => [o.path, sha256(o.bytes).toLowerCase()])),
    size: Object.fromEntries(todo.map((o) => [o.path, o.bytes.length])),
  };
}

const unsignedFor = (ctx, data, gasPrice, to = ctx.registry, value = 0n) =>
  Transaction.from({ type: 0, chainId: ctx.chainId, nonce: 0, to, data, value, gasPrice, gasLimit: 1_000_000 }).unsignedSerialized;

async function l1FeeOf(ctx, tx) {
  if (!ctx.l1Oracle) return 0n;
  return (await read(ctx, ctx.l1Oracle, I.l1, 'getL1Fee', [Transaction.from({ ...tx, type: 0, chainId: ctx.chainId, nonce: 0 }).unsignedSerialized]))[0];
}

async function waitReceipt(ctx, hash, { timeoutMs = 180_000, signal, pollMs = 1500 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const r = await ctx.rpc.call('eth_getTransactionReceipt', [hash]).catch(() => null);
    if (r && r.blockNumber) {
      if (r.status !== '0x1') { const e = new Error('交易回滚：' + hash); e.receipt = r; throw e; }
      return r;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error('等待交易确认超时：' + hash);
    await sleep(signal?.aborted ? 500 : pollMs);
  }
}

/**
 * 写入交易的 gas 预估。公共节点之间常差一两个块：刚确认了第 i−1 块，换到慢节点上预估第 i 块会因
 * expectIndex 对不上而「回滚」。确定性回滚先等节点追上再试（约 20 秒内），真错误（无权限等）重试后照样抛出。
 */
async function estimateWrite(ctx, from, data) {
  for (let k = 0; ; k++) {
    try { return BigInt(await ctx.rpc.call('eth_estimateGas', [{ from, to: ctx.registry, data }])); }
    catch (e) { if (!e.rpc || k >= 7) throw e; await sleep(1000 + k * 500); }
  }
}

/**
 * 原生币转账的 gas 上限。普通钱包收款固定 21000；智能账户（EIP-7702 委托、合约钱包——OKX 钱包在 X Layer 上会升级成这种）
 * 收款要执行代码，21000 会「out of gas」。按收款方预估 ×1.3，预估不了时给 60000。
 */
async function transferGas(ctx, from, to) {
  try {
    const code = await ctx.rpc.call('eth_getCode', [getAddress(to), 'latest']);
    if (!code || code === '0x') return 21_000n;
    const est = BigInt(await ctx.rpc.call('eth_estimateGas', [{ from, to: getAddress(to), value: '0x1' }]));
    return est > 21_000n ? (est * 13n) / 10n : 21_000n;
  } catch { return 60_000n; }
}

/** 临时钥匙存取（浏览器传加密存储 web/src/keystore.js；测试传内存表）。按链分开存，退款后删除；load / save / clear 可同步可异步 */
export function memoryKeyStore() {
  const m = new Map();
  return { load: (chainId) => m.get(chainId) || null, save: (chainId, pk) => m.set(chainId, pk), clear: (chainId) => m.delete(chainId) };
}

/**
 * 等某地址在节点里没有排队交易（已上链 nonce 追上 pending nonce）。续传 / 退款前调用：上一轮流水线
 * 出错时可能还有交易在途，按 pending 取 nonce 会与它们抢号（替换掉、或被拒），进度与余额对不上。
 * @returns {Promise<boolean>} 超时仍有排队交易时返回 false
 */
export async function waitIdle(ctx, address, { timeoutMs = 90_000, pollMs = 1500, signal } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const [done, pend] = await Promise.all(['latest', 'pending'].map((t) => ctx.rpc.call('eth_getTransactionCount', [address, t]).then((n) => BigInt(n))));
    if (done >= pend) return true;
    if (Date.now() >= end || signal?.aborted) return false;
    await sleep(pollMs);
  }
}
export const OPERATOR_BUSY = 'OPERATOR_BUSY';
const busyError = (address) => Object.assign(new Error('临时钱包 ' + address + ' 还有交易在排队，等它们上链后再继续'), { code: OPERATOR_BUSY });

/** 主钱包：确认连在目标链上，必要时请求切链/加链 */
export async function ensureWalletChain(ctx, eip1193) {
  const want = hex(ctx.chainId);
  if ((await eip1193.request({ method: 'eth_chainId' })).toLowerCase() === want) return;
  try { await eip1193.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: want }] }); }
  catch (e) {
    if (e?.code !== 4902 && !/Unrecognized|not been added|unknown chain/i.test(String(e?.message))) throw e;
    const c = chainByKey(ctx.key);
    await eip1193.request({ method: 'wallet_addEthereumChain', params: [{ chainId: want, chainName: c.name, nativeCurrency: { name: c.currency, symbol: c.currency, decimals: 18 }, rpcUrls: [ctx.rpc.urls[0]], blockExplorerUrls: [c.explorer] }] });
  }
  if ((await eip1193.request({ method: 'eth_chainId' })).toLowerCase() !== want) throw new Error('钱包没有切到 ' + ctx.name);
}

async function holderSend(ctx, eip1193, holder, tx, signal) {
  await ensureWalletChain(ctx, eip1193);
  const hash = await eip1193.request({ method: 'eth_sendTransaction', params: [{ from: holder, to: tx.to, value: hex(tx.value || 0n), data: tx.data || '0x', ...(tx.gas ? { gas: hex(tx.gas) } : {}) }] });
  await waitReceipt(ctx, hash, { signal });
  return hash;
}

/**
 * 操作员模式上传（TapeCode 同款）。
 * @param {object} p
 * @param {object} p.ctx chainContext
 * @param {{ request(args): Promise<any> }} p.wallet 主钱包 EIP-1193
 * @param {string} p.holder 主钱包地址（容器持有人）
 * @param {object} p.plan planUpload 结果
 * @param {{ load, save, clear }} p.keys 临时钥匙存取
 * @param {(e: object) => void} [p.onEvent] 进度事件：operator:fund / funded / authorise / authorised / tx / file / refund / done
 * @param {AbortSignal} [p.signal] 取消：当前这笔确认后停止，并照常退款
 * @param {{ to: string, wei: bigint }} [p.fee] 服务费（fee.mjs）：并进充值额；全部写完后由临时钱包转给 to，中断 / 停止不收
 * @param {number} [p.window=8] 流水线在途交易数上限（1 = 逐笔确认，旧行为）。出错时最多浪费这么多笔，取 8 兼顾速度
 * @param {number[]} [p.refundDelays] 退款失败后的重试间隔（毫秒，缺省见 retryRefund）
 * @param {number} [p.verifyTries=5] 读链复核不一致时的读取次数上限（节点没同步完会误报），每次间隔 verifyGapMs
 * @param {boolean} [p.refundOnError=true] 出错时是否退款。网页版传 false：余额留在临时钱包、授权仍有效，
 *   「继续上传」不用再充值 / 授权（主钱包零确认）；用户不想继续时再 refundOperator 退回
 */
export async function uploadWithOperator({ ctx, wallet, holder, plan, keys, onEvent = () => {}, signal, fee: svc = null, refundOnError = true, window = 8, refundDelays, verifyTries = 5, verifyGapMs = 3000 }) {
  holder = getAddress(holder);
  const container = plan.container;
  const canEditHolder = (await read(ctx, ctx.registry, I.registry, 'canEdit', [container, holder]))[0];
  if (!canEditHolder) throw new Error('当前钱包不是该容器的持有人，无法上传');

  // 1) 临时钱包：沿用本链未清理的钥匙（上次中断的余额可继续用），否则新建并先存下（关页面也能找回余额）
  // 钥匙存取可以是异步的（网页版加密存储，见 web/src/keystore.js）
  let pk = await keys.load(ctx.chainId);
  if (!pk) { pk = Wallet.createRandom().privateKey; await keys.save(ctx.chainId, pk); }
  const op = new Wallet(pk);
  // 上一轮还有交易在途（流水线出错后马上续传）：先等它们落定，再充值 / 取 nonce，避免抢号
  if (!(await waitIdle(ctx, op.address, { signal }))) throw busyError(op.address);
  const gasPrice = await gasPriceOf(ctx);
  const result = { operator: op.address, txs: [], funded: 0n, refunded: 0n, uploaded: [], completed: false, feePaid: 0n, feeHash: '' };
  let failed = false;

  try {
    // 2) 充值：需要额 = 计划费用 ×1.3 + 退款手续费；不足才充，额外多充一点缓冲
    // 转账 gas 按收款方预估：智能账户（EIP-7702 委托 / 合约钱包，如 OKX 智能账户）收款要执行代码，21000 不够
    const refundGas = await transferGas(ctx, op.address, holder);
    const refundCost = refundGas * gasPrice + 2n * (await l1FeeOf(ctx, { to: holder, value: 1n, gasPrice, gasLimit: refundGas }));
    // 服务费：费用本身 + 转账手续费，一并预留在临时钱包里（全程不动用，写完才转出）
    const svcWei = svc && svc.wei > 0n ? BigInt(svc.wei) : 0n;
    const svcGas = svcWei ? await transferGas(ctx, op.address, svc.to) : 0n;
    const svcCost = svcWei ? svcGas * gasPrice + 2n * (await l1FeeOf(ctx, { to: svc.to, value: 1n, gasPrice, gasLimit: svcGas })) : 0n;
    const reserve = refundCost + (svcWei ? svcWei + svcCost : 0n);
    const need = (plan.costWei * 13n) / 10n + reserve;
    const bal = BigInt(await ctx.rpc.call('eth_getBalance', [op.address, 'latest']));
    if (bal < need) {
      const amount = need - bal + (FUND_BUFFER[ctx.key] || 0n);
      onEvent({ t: 'operator:fund', address: op.address, amount });
      const h = await holderSend(ctx, wallet, holder, { to: op.address, value: amount, gas: 21_000n }, signal);
      result.funded += amount; result.txs.push(h);
      onEvent({ t: 'operator:funded', hash: h });
    }

    // 3) 授权：操作员已可编辑且剩余有效期 > 2 小时就不再签
    const [can, until] = await Promise.all([
      read(ctx, ctx.registry, I.registry, 'canEdit', [container, op.address]).then((r) => r[0]),
      read(ctx, ctx.registry, I.registry, 'operatorUntil', [container]).then((r) => Number(r[0])),
    ]);
    if (!(can && until - Date.now() / 1000 > OPERATOR_MARGIN)) {
      onEvent({ t: 'operator:authorise', address: op.address, ttl: OPERATOR_TTL });
      const data = I.registry.encodeFunctionData('setOperator', [container, op.address, OPERATOR_TTL]);
      const h = await holderSend(ctx, wallet, holder, { to: ctx.registry, data }, signal);
      result.txs.push(h);
      // 部分节点读到新状态有延迟：确认授权生效再开始写（避免写入回滚白花 gas）
      for (let i = 0; i < 20 && !(await read(ctx, ctx.registry, I.registry, 'canEdit', [container, op.address]))[0]; i++) await sleep(1000);
      onEvent({ t: 'operator:authorised', hash: h });
    }

    // 4) 临时钱包写入——流水线：同一发送者的交易按 nonce 严格顺序上链，所以不必等上一笔确认再发下一笔，
    //    最多 window 笔在途（appendChunk 的 expectIndex 顺序由 nonce 保证）。在途块的链上状态还没到，
    //    无法预估 gas：分块按计划里实测校准的公式 ×1.5 给上限（只按实际用量收费）；其余调用照常预估。
    //    某笔回滚时停止：已发出的同文件后续块也会回滚（最多浪费 window 笔），续传从链上实际进度接着写
    let nonce = Number(BigInt(await ctx.rpc.call('eth_getTransactionCount', [op.address, 'pending'])));
    const total = plan.calls.length;
    const WINDOW = Math.max(1, window);
    const inflight = []; // { i, c, hash, cost }
    let known = null; // 本地记账的临时钱包余额
    const settle = async () => {
      const x = inflight.shift();
      await waitReceipt(ctx, x.hash, { signal, pollMs: 500 });
      result.txs.push(x.hash);
      // 一个文件的最后一块写完 = 该文件完成（进度按文件计，与 TapeCode「上传中 2/3」一致）
      const next = plan.calls[x.i + 1];
      if ((x.c.op === 'putFile' || x.c.op === 'appendChunk') && !(next && next.op === 'appendChunk' && next.path === x.c.path)) {
        result.uploaded.push(x.c.path);
        onEvent({ t: 'file', done: result.uploaded.length, total: plan.todo.length, path: x.c.path });
      }
      if (x.i === total - 1) result.completed = true;
    };
    try {
      for (let i = 0; i < total; i++) {
        if (signal?.aborted) { onEvent({ t: 'cancelled', done: i, total }); break; }
        while (inflight.length >= WINDOW) await settle();
        const c = plan.calls[i];
        const gasLimit = c.op === 'appendChunk' ? (BigInt(c.gasEstimate) * 3n) / 2n : ((await estimateWrite(ctx, op.address, c.data)) * 12n) / 10n;
        const fee = gasLimit * gasPrice + (await l1FeeOf(ctx, { to: ctx.registry, data: c.data, gasPrice, gasLimit }));
        // 余额本地记账（每笔不再查链）：按 gas 上限扣减，记账余额不够时才等在途落定、再查一次真实余额
        if (known === null || known < fee + reserve) {
          while (inflight.length) await settle();
          known = BigInt(await ctx.rpc.call('eth_getBalance', [op.address, 'latest']));
        }
        const balNow = known;
        if (balNow < fee + reserve) {
          // 实际 gas 高于计划：请主钱包补一次（与充值同样的确认）
          const amount = fee + reserve - balNow + (FUND_BUFFER[ctx.key] || 0n);
          onEvent({ t: 'operator:fund', address: op.address, amount, topUp: true });
          const h = await holderSend(ctx, wallet, holder, { to: op.address, value: amount, gas: 21_000n }, signal);
          result.funded += amount; result.txs.push(h);
          onEvent({ t: 'operator:funded', hash: h });
          known += amount;
        }
        known -= fee;
        const raw = await op.signTransaction({ type: 0, chainId: ctx.chainId, nonce, to: ctx.registry, data: c.data, value: 0n, gasPrice, gasLimit });
        const hash = Transaction.from(raw).hash;
        try { await ctx.rpc.call('eth_sendRawTransaction', [raw]); }
        catch (e) { if (!/already known|known transaction|nonce too low|already imported/i.test(String(e.message))) throw e; }
        onEvent({ t: 'tx', i: i + 1, total, op: c.op, path: c.path, hash });
        nonce++;
        inflight.push({ i, c, hash, cost: fee });
      }
      while (inflight.length) await settle(); // 停止（abort）时也等已发出的落定，进度与退款才准确
    } catch (e) {
      // 出错时已发出的交易仍会上链：尽量等它们落定（不再报错），让退款 / 续传看到准确的链上进度
      for (const x of inflight) await waitReceipt(ctx, x.hash, { timeoutMs: 60_000 }).then(() => result.txs.push(x.hash), () => {});
      inflight.length = 0;
      throw e;
    }
    // 5) 服务费：全部写完才收；转账失败不影响上传结果（余额随退款一起退回，等于没收）
    if (svcWei && result.completed && !signal?.aborted) {
      try {
        onEvent({ t: 'fee', to: svc.to, amount: svcWei });
        const raw = await op.signTransaction({ type: 0, chainId: ctx.chainId, nonce, to: getAddress(svc.to), value: svcWei, gasPrice, gasLimit: svcGas });
        const hash = Transaction.from(raw).hash;
        try { await ctx.rpc.call('eth_sendRawTransaction', [raw]); }
        catch (e) { if (!/already known|known transaction/i.test(String(e.message))) throw e; }
        await waitReceipt(ctx, hash);
        nonce++; result.txs.push(hash);
        result.feePaid = svcWei; result.feeHash = hash;
        onEvent({ t: 'fee:paid', amount: svcWei, hash });
      } catch (e) { onEvent({ t: 'fee:failed', error: String(e.message || e) }); }
    }
  } catch (e) {
    failed = true;
    try { e.uploadResult = result; } catch {} // 调用方据此累计多轮（续传）的充值与交易数
    throw e;
  } finally {
    // 6) 退款：余额 − (转账 gas×gasPrice + 2×L1 费) 转回主钱包；不够付手续费就直接删钥匙（TapeCode 同款）。
    //    出错且 refundOnError=false 时不退：余额与授权留给「继续上传」
    //    退款失败（公共节点不同步、发送被拒等）先自动重试几次；仍失败就在结果里标出余额留在哪，调用方必须告诉用户
    //    （以前只发一条事件，页面照样显示完成，用户不知道钱还在临时钱包里）
    if (!failed || refundOnError) {
      try {
        const r = await retryRefund({ ctx, keys, to: holder, onEvent }, { delays: refundDelays });
        result.refunded = r.refunded;
      } catch (e) {
        result.refundFailed = true;
        result.refundError = String(e.message || e);
        result.leftover = await ctx.rpc.call('eth_getBalance', [op.address, 'latest']).then((b) => BigInt(b), () => null);
        onEvent({ t: 'refund:failed', error: result.refundError, address: op.address, leftover: result.leftover });
      }
    } else onEvent({ t: 'kept', address: op.address });
  }

  // 7) 读链复核：已上传文件的 SHA-256 与本地一致。刚写完时公共节点常还没同步到最后几块（会误报不一致）：
  //    不一致的文件隔几秒再读，最多读 verifyTries 次
  const check = async (paths) => {
    const infos = await multicall(ctx, paths.map((p) => ({ target: ctx.registry, callData: I.registry.encodeFunctionData('fileInfo', [container, p]) })));
    return paths.map((p, i) => {
      const r = dec(I.registry, 'fileInfo', infos[i]);
      return { path: p, ok: !!r && r.sha256Hash.toLowerCase() === plan.sha[p] && (plan.size?.[p] == null || Number(r.size) === plan.size[p]) };
    });
  };
  result.verified = await check(result.uploaded);
  for (let k = 1; k < verifyTries && result.verified.some((v) => !v.ok); k++) {
    await sleep(verifyGapMs);
    const again = new Map((await check(result.verified.filter((v) => !v.ok).map((v) => v.path))).map((v) => [v.path, v]));
    result.verified = result.verified.map((v) => again.get(v.path) || v);
  }
  // 实际花费：退款失败时余额还在临时钱包里，不算花掉
  result.spent = result.funded - result.refunded - (result.refundFailed && result.leftover ? result.leftover : 0n);
  onEvent({ t: 'done', ...result });
  return result;
}

/**
 * 退款，失败自动重试：公共节点之间常差几个块（nonce / 余额读不准）、偶发发送被拒，隔一会儿再试多半就好。
 * @param {object} args refundOperator 的参数
 * @param {{ delays?: number[], refund?: Function }} [opts] delays：各次尝试前的等待（缺省立即、5 秒、20 秒、60 秒）；refund 供测试替换
 */
export async function retryRefund(args, { delays = [0, 5_000, 20_000, 60_000], refund = refundOperator } = {}) {
  let last;
  for (let i = 0; i < delays.length; i++) {
    if (delays[i]) await sleep(delays[i]);
    try { return await refund(args); } catch (e) {
      last = e;
      if (i < delays.length - 1) args.onEvent?.({ t: 'refund:retry', attempt: i + 1, error: String(e.message || e) });
    }
  }
  throw last;
}

/** 把临时钱包余额退回主钱包并删除钥匙；也用于找回上次中断留下的余额 */
export async function refundOperator({ ctx, keys, to, onEvent = () => {}, idleMs = 90_000 }) {
  const pk = await keys.load(ctx.chainId);
  if (!pk) return { refunded: 0n, cleared: true };
  const op = new Wallet(pk);
  // 有交易在途时余额还没扣完，按它算的退款额会让在途交易或退款本身失败
  if (!(await waitIdle(ctx, op.address, { timeoutMs: idleMs }))) throw busyError(op.address);
  const gasPrice = await gasPriceOf(ctx);
  const bal = BigInt(await ctx.rpc.call('eth_getBalance', [op.address, 'latest']));
  const gasLimit = await transferGas(ctx, op.address, to);
  const l1 = await l1FeeOf(ctx, { to, value: bal, gasPrice, gasLimit });
  const cost = gasLimit * gasPrice + 2n * l1;
  if (bal <= cost) { await keys.clear(ctx.chainId); return { refunded: 0n, cleared: true }; }
  const nonce = Number(BigInt(await ctx.rpc.call('eth_getTransactionCount', [op.address, 'pending'])));
  const raw = await op.signTransaction({ type: 0, chainId: ctx.chainId, nonce, to: getAddress(to), value: bal - cost, gasPrice, gasLimit });
  const hash = Transaction.from(raw).hash;
  try { await ctx.rpc.call('eth_sendRawTransaction', [raw]); }
  catch (e) { if (!/already known|known transaction/i.test(String(e.message))) throw e; }
  onEvent({ t: 'refund', amount: bal - cost, hash });
  await waitReceipt(ctx, hash);
  await keys.clear(ctx.chainId);
  return { refunded: bal - cost, hash, cleared: true };
}

/** 临时钱包现状（找回余额用） */
export async function operatorStatus(ctx, keys) {
  const pk = await keys.load(ctx.chainId);
  if (!pk) return null;
  const op = new Wallet(pk);
  return { address: op.address, balance: BigInt(await ctx.rpc.call('eth_getBalance', [op.address, 'latest'])) };
}

