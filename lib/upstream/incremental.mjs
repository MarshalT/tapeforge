// 增量更新（分层追加，浏览器 / Node 共用）。
//
// 首次部署是最优的单层布局（g0 文本卷 + g1 存储卷）。之后每次更新：读现有档案，按 loader 的合入语义
// （卷序覆盖 + 删除清单）重建「站点当前有哪些文件」，与新版逐个比对，只把变化 / 新增的文件打成增量卷
// d<N>.tpk（文本，gzip）/ d<N>s.tpk（存储），删除的路径写进卷内 .tpk-del.txt；旧卷原样保留。
// 一次更新只需上传：增量卷 + loader 入口（卷表写在入口里）。
//
// 旧卷里被覆盖 / 删除的内容仍占链上空间（已付费、不再读取的「过期字节」）。过期占比超过一半、
// 或增量卷超过 8 个时改为整体重打（压实），旧增量卷成为可删除的多余文件。

import { sha256 } from 'ethers';
import { extractAll } from './tpk.mjs';
import { buildOutputs, INDEX_PATH, G_GZIP, G_LAZY } from './assemble.mjs';

export const DEL_PATH = '.tpk-del.txt';
export const MAX_DELTAS = 8;
export const COMPACT_STALE_RATIO = 0.5;
const DELTA_NO = /^d(\d+)/;

// 卷表项：["卷名.tpk", 标志] 或 ["卷名.tpk", 标志, "内嵌 base64"]（标志见 assemble.mjs 的 G_GZIP / G_LAZY；旧产物只有 0 / 1）
const GROUP_ITEM = String.raw`\["[^"\\]+\.tpk",\d+(?:,(?:"[A-Za-z0-9+/=]*"|1))?\]`;
const GROUPS_RE = new RegExp(String.raw`\[${GROUP_ITEM}(?:,${GROUP_ITEM})*\]`);

/** 从 loader 入口（index.html / tpk-loader.js）文本中取卷表 G：[["g0.tpk",1,"H4sI…"],["g1.tpk",0],["g3.tpk",2],…] */
export function parseLoaderGroups(text) {
  const m = String(text).match(GROUPS_RE);
  return m ? JSON.parse(m[0]) : null;
}

/**
 * 多页站点的卷表里，第 3 位为 1 的卷内嵌在 tpk-base.js（var TPKB = {…}）里：换回 base64，并记下这些卷名
 * （增量时 tpk-base.js 照原样重写，内容不变就不用重传）。
 * @param {Array} groups parseLoaderGroups 的结果
 * @param {string | null} baseText tpk-base.js 的文本（没有就 null）
 * @returns {{ groups: Array, baseFile: Set<string> } | null} 引用了 tpk-base.js 却读不到对应内容时 null
 */
export function resolveBaseFile(groups, baseText) {
  const baseFile = new Set(groups.filter((g) => g[2] === 1).map((g) => g[0]));
  if (!baseFile.size) return { groups, baseFile };
  const m = baseText && String(baseText).match(/var TPKB=(\{[^]*?\});/);
  const data = m ? JSON.parse(m[1]) : {};
  if ([...baseFile].some((n) => typeof data[n] !== 'string')) return null;
  return { groups: groups.map((g) => (g[2] === 1 ? [g[0], g[1], data[g[0]]] : g)), baseFile };
}

/** 卷表 → 增量基准用的卷描述（内嵌卷直接解出字节；其余由调用方补 bytes 或靠卷索引） */
export function volumesOf(groups) {
  return groups.map(([path, flags, b64]) => ({
    path, gz: flags & G_GZIP ? 1 : 0, ...(flags & G_LAZY ? { lazy: true } : {}),
    ...(b64 ? { embedded: true, bytes: base64Bytes(b64) } : {}),
  }));
}
function base64Bytes(s) {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(s, 'base64'));
  const bin = atob(s), u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

// 变化判断用 SHA-256 前 128 位（与存储卷索引一致；只做比对，不做链上校验）
const hashOf = (u8) => sha256(u8).slice(2, 34);

/**
 * 按 loader 语义重建档案里的站点文件表（与引导段 ingest 一致：卷序依次合入，同名覆盖，.tpk-del.txt 删除）。
 * 卷可以只给索引不给字节：存储卷的索引写在同一层的文本卷里（INDEX_PATH），文本卷在卷表里排在前面，
 * 所以读到存储卷时索引已就位 —— 增量基准因此不必下载图片 / wasm 等大卷。
 * @param {Array<{ path: string, gz: boolean|number, bytes?: Uint8Array, index?: Array<[string, number, string]> }>} volumes 按卷表顺序
 * @param {{ gunzip: (u8: Uint8Array) => Promise<Uint8Array> }} io
 * @returns {Promise<{ files: Map<string, { sha: string, size: number, vol: string }>, totalBytes: number, indexes: object }>}
 *   totalBytes：各卷条目字节总和（含已被覆盖的过期内容）；indexes：读到的存储卷索引
 */
export async function archiveState(volumes, { gunzip }) {
  const files = new Map(), indexes = {};
  let totalBytes = 0;
  const td = new TextDecoder();
  for (const v of volumes) {
    let entries;
    if (v.bytes) {
      const inner = v.gz ? await gunzip(v.bytes) : v.bytes;
      entries = [...extractAll(inner)].map(([path, b]) => ({ path, size: b.length, b }));
    } else {
      const idx = v.index || indexes[v.path];
      if (!idx) throw new Error(`基准卷 ${v.path} 既没有字节也没有索引`);
      entries = idx.map(([path, size, sha]) => ({ path, size, sha }));
    }
    for (const e of entries) {
      if (e.path === INDEX_PATH) { Object.assign(indexes, JSON.parse(td.decode(e.b)).vols || {}); continue; }
      totalBytes += e.size;
      if (e.path === DEL_PATH) { for (const d of td.decode(e.b).split('\n')) if (d) files.delete(d); continue; }
      files.set(e.path, { sha: e.sha || hashOf(e.b), size: e.size, vol: v.path });
    }
  }
  return { files, totalBytes, indexes };
}

/**
 * 增量计划。
 * @param {Array<{ path: string, bytes: Uint8Array }>} files 新版站点文件（已优化、已分片，含 loader 渲染段）
 * @param {{ groups: Array<[string, number]>, volumes: Array<{ path: string, gz: boolean|number, bytes?: Uint8Array, index?: Array }> } | null} base
 *   现有档案（链上读取或上次产物目录）；存储卷可只给索引（见 archiveState）；null = 首次部署
 * @param {{ gzip, gunzip, maxDeltas?: number, staleRatio?: number, lazy?: Set<string>, lazyTextMin?: number, lazyStoredMin?: number }} io
 *   lazy：新版站点里可延后的路径（classifyLazy）——变化的文件照此进增量层的首屏卷 / 延后卷
 * @returns {Promise<{ mode: 'same'|'delta'|'full', reason?: string, outputs?: object[], groups?: Array<[string, number]>, stats?: object }>}
 *   same / delta：outputs = 保留的旧卷（keep: true；手里有字节的带 bytes）+ 新增量卷，groups 为新卷表；
 *   full：调用方整体重打。keep 卷链上已有、不重传，上传计划 / diff 也不得把它当多余文件删除
 */
export async function planDelta(files, base, io) {
  if (!base?.groups?.length || !base.volumes?.length) return { mode: 'full', reason: '没有可增量的现有档案' };
  const maxDeltas = io.maxDeltas ?? MAX_DELTAS, staleRatio = io.staleRatio ?? COMPACT_STALE_RATIO;
  const state = await archiveState(base.volumes, io);

  const changed = [], unchanged = [];
  for (const f of files) {
    const s = state.files.get(f.path);
    (s && s.size === f.bytes.length && s.sha === hashOf(f.bytes) ? unchanged : changed).push(f);
  }
  const now = new Set(files.map((f) => f.path));
  const removed = [...state.files.keys()].filter((p) => !now.has(p));
  // 内嵌在入口里的旧卷不是链上文件：卷表照抄（连同 base64），入口重写时自然带上
  const kept = base.volumes.filter((v) => !v.embedded).map((v) => ({ path: v.path, group: v.gz ? 'text' : 'stored', keep: true, ...(v.lazy ? { lazy: true } : {}), ...(v.bytes ? { bytes: v.bytes } : {}) }));
  const liveBytes = unchanged.reduce((s, f) => s + f.bytes.length, 0);
  const changedBytes = changed.reduce((s, f) => s + f.bytes.length, 0);
  const stats = {
    changed: changed.map((f) => f.path), removed, unchanged: unchanged.length,
    changedBytes, archiveBytes: state.totalBytes,
    stale: +((state.totalBytes - liveBytes) / Math.max(1, state.totalBytes + changedBytes)).toFixed(3),
  };
  if (!changed.length && !removed.length) return { mode: 'same', outputs: kept, groups: base.groups, stats };

  const deltaNos = [...new Set(base.groups.map((g) => (g[0].match(DELTA_NO) || [])[1]).filter(Boolean).map(Number))];
  if (deltaNos.length + 1 > maxDeltas) return { mode: 'full', reason: `已有 ${deltaNos.length} 个增量卷，整体重打（压实）`, stats };
  if (stats.stale > staleRatio) return { mode: 'full', reason: `过期内容将占 ${Math.round(stats.stale * 100)}%，整体重打（压实）`, stats };

  const n = (deltaNos.length ? Math.max(...deltaNos) : 0) + 1;
  // 删除清单放在增量卷最前（先删后加）
  const del = removed.length ? [{ path: DEL_PATH, bytes: new TextEncoder().encode(removed.join('\n')) }] : [];
  const { outputs, groups } = await buildOutputs([...del, ...changed], {
    gzip: io.gzip, lazy: io.lazy, lazyTextMin: io.lazyTextMin, lazyStoredMin: io.lazyStoredMin,
    names: { text: `d${n}`, stored: `d${n}s`, lazyText: `d${n}l`, lazyStored: `d${n}m` },
  });
  stats.deltaBytes = outputs.reduce((s, o) => s + o.bytes.length, 0);
  stats.delta = n;
  return { mode: 'delta', outputs: [...kept, ...outputs], groups: [...base.groups, ...groups], stats };
}
