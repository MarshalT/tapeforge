// 会被别的程序直接读链上原始文件的迹象（零依赖、双端）。压缩后链上的 index.html 是 loader 入口、站点文件都在档案里，
// 直接读原始文件的程序（TapeBrowser、中继、频道 / API 发现等）就读不到了。
//   ① 页面里的 TapeOut 生态数据节点 <script type="application/json" id="tape-…">：TapeBrowser 等直接读链上原始 index.html
//      里的这些节点（实测 1.1196.tape 是 TapeBrowser 的远程配置容器）→ 提示这类站不要压缩
//   ② 点开头的目录（.well-known/ 等）：打包时跳过、不进档案，只靠链上原样保留 → 上传 / 增量计划删除链上多余文件时不删它们

/** 路径里有点开头的一级（.well-known/x.json、.flip/head.json）；开头的 ./ 不算 */
export const isDotPath = (p) => String(p).replace(/^(\.\/)+/, '').split('/').some((s) => s.startsWith('.') && s !== '.' && s !== '..');

const NODE_RE = /<script\b[^>]*\btype\s*=\s*["']?application\/json["']?[^>]*>/gi;
const COMMENT_RE = /<!--[\s\S]*?-->/g;

/**
 * 页面里的 TapeOut 生态数据节点（注释里写的示例不算）
 * @param {{ path: string, bytes: Uint8Array }[]} files
 * @returns {{ path: string, ids: string[] }[]}
 */
export function tapeDataNodes(files) {
  const td = new TextDecoder(), out = [];
  for (const f of files) {
    if (!/\.html?$/i.test(f.path)) continue;
    const ids = [];
    for (const m of td.decode(f.bytes).replace(COMMENT_RE, '').matchAll(NODE_RE)) {
      const id = m[0].match(/\bid\s*=\s*["']?([^"'\s>]+)/i)?.[1];
      if (id && /^tape-/i.test(id) && !ids.includes(id)) ids.push(id);
    }
    if (ids.length) out.push({ path: f.path, ids });
  }
  return out;
}
