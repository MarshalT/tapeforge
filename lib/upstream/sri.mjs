// 被哈希固定的文件（零依赖、双端）：站点里出现了某个文件原始字节的 sha256 / sha384 / sha512（base64），
// 说明有代码按这个哈希校验它——子资源完整性（<script integrity>、JS 动态设 el.integrity 的信任链）、CSP 里的外部脚本哈希等。
// 压缩时这些文件保持原字节，否则浏览器按哈希拒绝执行 / 加载（实测 787.30 站：bootstrap 按 SRI 加载 runtime，runtime 被 minify 后打不开）。

const HASH_RE = /\bsha(256|384|512)-([A-Za-z0-9+/]{43,86}={0,2})/g;
const TEXT = /\.(html?|m?js|css|json|txt|md|webmanifest|xml|svg)$/i;

/**
 * @param {Iterable<[string, Uint8Array]>} entries 路径 → 原始字节
 * @param {(alg: 'sha256'|'sha384'|'sha512', bytes: Uint8Array) => Promise<string>|string} digest 返回 base64
 * @returns {Promise<Set<string>>} 被固定的路径
 */
export async function pinnedFiles(entries, digest) {
  const list = [...entries];
  const td = new TextDecoder();
  const want = new Map(); // alg → Set(base64)
  for (const [p, b] of list) {
    if (!TEXT.test(p)) continue;
    for (const m of td.decode(b).matchAll(HASH_RE)) {
      const alg = 'sha' + m[1];
      if (!want.has(alg)) want.set(alg, new Set());
      want.get(alg).add(m[2]);
    }
  }
  const out = new Set();
  if (!want.size) return out;
  for (const [p, b] of list) {
    for (const [alg, set] of want) if (set.has(await digest(alg, b))) { out.add(p); break; }
  }
  return out;
}
