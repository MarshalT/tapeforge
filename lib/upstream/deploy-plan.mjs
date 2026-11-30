// 部署计划生成：把 TapePack 产物编码成 SiteRegistry 调用序列（calldata）。
// 与钱包解耦：这里只产出计划 JSON，签名与发送由调用方（web 钱包 / CLI keyfile / MCP 客户端）执行。
//
// SiteRegistry 写接口（tape:// SPEC v0.2）：
//   putFile(address container, string path, string contentType, bytes32 sha256Hash, bytes data)
//     —— data ≤ 24,000B（首块）；对已有路径整文件替换
//   appendChunk(address container, string path, uint256 expectIndex, bytes data)
//   removeFile(address container, string path)
//   setFallback(address container, string fallbackPath)

import { id as keccakId, AbiCoder, sha256, hexlify } from 'ethers'; // 无 Node 依赖：web 端直接上链共用
import { chunksFor, CHUNK_MAX, MAX_FILE_BYTES } from './estimate.mjs';

export const REGISTRY_ABI = [
  'function putFile(address container, string path, string contentType, bytes32 sha256Hash, bytes data)',
  'function appendChunk(address container, string path, uint256 expectIndex, bytes data)',
  'function removeFile(address container, string path)',
  'function setFallback(address container, string fallbackPath)',
];

export const SELECTORS = Object.freeze({
  putFile: keccakId('putFile(address,string,string,bytes32,bytes)').slice(0, 10),
  appendChunk: keccakId('appendChunk(address,string,uint256,bytes)').slice(0, 10),
  removeFile: keccakId('removeFile(address,string)').slice(0, 10),
  setFallback: keccakId('setFallback(address,string)').slice(0, 10),
});

const sha256Hex = (u8) => sha256(u8);

/**
 * 生成部署计划。
 * @param {{path:string, bytes:Uint8Array, contentType?:string}[]} outputs TapePack 产物
 * @param {string} container 容器地址（ERC-6551 账户）
 * @param {{fallback?: string, remove?: string[], registry?: string}} [opts] fallback 路径、要清理的旧路径、
 *   registry = 目标链 SiteRegistry 地址（交易的 to；不是容器——发到容器会回滚）
 * @returns {{calls: Array<{op:string,to:string,path:string,data:string,sha256?:string,expectIndex?:number,gasEstimate:string}>, totals:{bytes:number,chunks:number,calls:number}}}
 */
export function buildDeployPlan(outputs, container, opts = {}) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(container)) throw new Error('bad container address');
  const coder = AbiCoder.defaultAbiCoder();
  const calls = [];
  let totalBytes = 0, totalChunks = 0;

  for (const f of outputs) {
    if (f.keep) continue; // 增量保留卷：链上已有
    const contentType = f.contentType || guessType(f.path);
    if (f.bytes.length > MAX_FILE_BYTES) throw new Error(`file over 8.4MB limit: ${f.path} (${f.bytes.length})`);
    const sha = sha256Hex(f.bytes);
    const chunks = chunksFor(f.bytes.length);
    totalBytes += f.bytes.length; totalChunks += chunks;

    calls.push({
      op: 'putFile', to: opts.registry ?? null, path: f.path,
      data: SELECTORS.putFile + coder.encode(['address', 'string', 'string', 'bytes32', 'bytes'],
        [container, f.path, contentType, sha, hexOf(f.bytes.subarray(0, CHUNK_MAX))]).slice(2),
      sha256: sha,
      // 主网实测校准（X Layer）：379B→234k、2965B→806k、3216B→861k ≈ 155k + 220/B（含块合约创建与代码存储）
      gasEstimate: String(155_000n + 220n * BigInt(Math.min(f.bytes.length, CHUNK_MAX))),
    });
    for (let i = 1; i < chunks; i++) {
      const seg = f.bytes.subarray(i * CHUNK_MAX, Math.min((i + 1) * CHUNK_MAX, f.bytes.length));
      calls.push({
        op: 'appendChunk', to: opts.registry ?? null, path: f.path, expectIndex: i,
        data: SELECTORS.appendChunk + coder.encode(['address', 'string', 'uint256', 'bytes'], [container, f.path, BigInt(i), hexOf(seg)]).slice(2),
        gasEstimate: String(120_000n + 220n * BigInt(seg.length)),
      });
    }
  }
  if (opts.fallback) {
    calls.push({
      op: 'setFallback', to: opts.registry ?? null, path: opts.fallback,
      data: SELECTORS.setFallback + coder.encode(['address', 'string'], [container, opts.fallback]).slice(2),
      gasEstimate: '100000', // 实测首次设置 96k
    });
  }
  for (const p of opts.remove || []) {
    calls.push({
      op: 'removeFile', to: opts.registry ?? null, path: p,
      data: SELECTORS.removeFile + coder.encode(['address', 'string'], [container, p]).slice(2),
      gasEstimate: '60000',
    });
  }
  return { calls, totals: { bytes: totalBytes, chunks: totalChunks, calls: calls.length } };
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.avif': 'image/avif', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.woff': 'font/woff', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm',
  '.tpk': 'application/octet-stream',
};
function guessType(p) {
  const i = p.lastIndexOf('.');
  return (i < 0 ? '' : TYPES[p.slice(i).toLowerCase()]) || 'application/octet-stream';
}
function hexOf(u8) {
  return hexlify(u8); // ethers：浏览器 / Node 通用
}

/** 计划 JSON 的规范序列化（给 MCP / web 复用） */
export function planToJson(plan, meta = {}) {
  return { tool: 'tapepack', version: '0.0.1-spike', ...meta, registryAbi: REGISTRY_ABI, ...plan };
}
