// .tpk 档案格式（v1）——TapePack 的自描述站点容器。
//
//   文件 = [magic "TPK1" 4B][u16 version=1][u16 entryCount][entry × N][data 区]
//   entry = [u16 pathLen][path UTF-8][u32 offset][u32 length]   （offset 相对 data 区起点，大端）
//
//   两种组文件：
//   - 文本组（gzip）：整条内层结构压成一条 gzip 流；浏览器端用原生 DecompressionStream 解压，
//     兼容性与解码体积最优（Phase 1 换 zopfli，仍是标准 gzip 流）。
//   - 存储组（stored）：内层结构原样存放，用于 jpeg/webp/woff2 等已压缩资产。
//
//   完整性由外层保证：链上对整个 .tpk 文件存 SHA-256（SiteRegistry），gzip 自带 CRC-32，
//   因此条目内不再冗余存哈希。
//
//   解析侧把输入一律当不可信数据：所有偏移与长度越界即抛错，绝不越界读。

// zlib 仅在 Node 侧使用（动态导入，浏览器打包不引入）；web 端用 CompressionStream。

export const MAGIC = 0x54504b31;          // "TPK1"
export const VERSION = 1;
export const MAX_ENTRIES = 5000;          // 与 SiteRegistry 的站点路径上限同量级
export const MAX_PATH_BYTES = 512;
/** 解压后内层结构的硬上限：防解压炸弹（在线站 / MCP 都按这个拒绝） */
export const MAX_INNER_BYTES = 64 * 1024 * 1024;

/** 打包条目：{ path, bytes }，顺序即写入顺序 */
export function encodeTpk(files) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('tpk: empty archive');
  if (files.length > MAX_ENTRIES) throw new Error('tpk: too many entries');
  const enc = new TextEncoder();
  const headLen = 8 + files.reduce((s, f) => s + 2 + enc.encode(f.path).length + 8, 0);
  const dataLen = files.reduce((s, f) => s + f.bytes.length, 0);
  const out = new Uint8Array(headLen + dataLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, MAGIC);
  dv.setUint16(4, VERSION);
  dv.setUint16(6, files.length);
  let o = 8, dataOffset = 0;
  for (const f of files) {
    const p = enc.encode(f.path);
    if (p.length > MAX_PATH_BYTES) throw new Error(`tpk: path too long: ${f.path}`);
    if (!(f.bytes instanceof Uint8Array)) throw new Error(`tpk: bytes must be Uint8Array: ${f.path}`);
    dv.setUint16(o, p.length); o += 2;
    out.set(p, o); o += p.length;
    dv.setUint32(o, dataOffset); dv.setUint32(o + 4, f.bytes.length); o += 8;
    out.set(f.bytes, headLen + dataOffset);
    dataOffset += f.bytes.length;
  }
  return out;
}

/** 文本组：整条内层结构 gzip（level 9，mtime 固定 0 保证可重现）。异步（Node 动态载入 zlib）。 */
export async function encodeTpkGzip(files, { level = 9 } = {}) {
  const { gzipSync } = await import('node:zlib');
  return new Uint8Array(gzipSync(encodeTpk(files), { level, mtime: 0 }));
}

/**
 * 解析（不解压 gzip）内层结构。bytes 必须是解压后的内层结构。
 * 返回 { version, entries: [{path, offset, length}], dataOffset, inner }。
 */
export function parseTpk(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 8) throw new Error('tpk: too short');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0) !== MAGIC) throw new Error('tpk: bad magic');
  const version = dv.getUint16(4);
  if (version !== VERSION) throw new Error(`tpk: unsupported version ${version}`);
  const n = dv.getUint16(6);
  if (n === 0 || n > MAX_ENTRIES) throw new Error('tpk: bad entry count');
  let o = 8;
  const dec = new TextDecoder('utf-8', { fatal: true });
  const entries = [];
  for (let i = 0; i < n; i++) {
    if (o + 2 > bytes.length) throw new Error('tpk: truncated entry');
    const pl = dv.getUint16(o); o += 2;
    if (pl === 0 || pl > MAX_PATH_BYTES || o + pl + 8 > bytes.length) throw new Error('tpk: bad entry');
    const path = dec.decode(bytes.subarray(o, o + pl)); o += pl;
    const offset = dv.getUint32(o), length = dv.getUint32(o + 4); o += 8;
    entries.push({ path, offset, length });
  }
  const dataOffset = o;
  for (const e of entries) {
    if (e.length > bytes.length || e.offset > bytes.length - e.length) throw new Error(`tpk: out of range: ${e.path}`);
  }
  if (bytes.length - dataOffset > MAX_INNER_BYTES) throw new Error('tpk: inner too large');
  return { version, entries, dataOffset, inner: bytes };
}

/** 全量取出：Map<path, Uint8Array>（视图，不复制；调用方需要可变副本请自行 slice） */
export function extractAll(bytes) {
  const { entries, dataOffset, inner } = parseTpk(bytes);
  const out = new Map();
  for (const e of entries) {
    if (out.has(e.path)) throw new Error(`tpk: duplicate path ${e.path}`);
    out.set(e.path, inner.subarray(dataOffset + e.offset, dataOffset + e.offset + e.length));
  }
  return out;
}
