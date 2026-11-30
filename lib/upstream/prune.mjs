// 引用图剪枝：从 HTML 页面出发收集所有被引用的文件，未引用者剔除（README、孤儿图片、
// 设计稿、源码目录等）。零依赖、双端（Node/浏览器）。
//
// 保守取向——宁可多留：
//   1) 所有 *.html 都是根（多页站点的每个页面都会被直接访问）；
//   2) HTML：src/href/poster/data/srcset 属性、内联 <style> 的 url()/@import；
//   3) CSS：url() 与 @import 递归；
//   4) JS：全部字符串字面量里出现的路径（覆盖 import/fetch/new Worker/new URL/wasm 实例化），
//      含反引号模板字符串；
//   5) 动态路径（宁多留）：模板字符串里带扩展名的路径片段，${…} 当通配符匹配
//      （`${base}/${id}-1536.webp` → 保留所有 …/…-1536.webp）；拼接用的文件名后缀片段
//      （'-1536.webp'、'.json'，即 fetch(lang + '.json')）→ 保留所有以它结尾的文件；
//   6) 约定保留：根 favicon.ico / robots.txt（浏览器会自动请求，静态扫描看不到）；
//   7) JSON / webmanifest：字符串里的路径（自带加载器的站点常把资源表写在 JSON 里）；
//   8) gzip 压缩的文件（.js.gz、.json.gz.bin 等，按 gzip 头识别）：解压后按内层类型扫描——
//      自带加载器的站点常把资源清单和代码都存成 gzip（如 12123.30.tape：清单 data/release.*.json.gz.bin
//      列出全部代码与资源，不解压就看不到，曾把 76 个文件剪掉 71 个）。解压函数由调用方传入（core 零依赖）。
// 更隐蔽的动态路径仍可能扫不到——报告里明列剔除项，网页版可勾选保留，CLI 可用 --no-prune 关闭。

const dec = new TextDecoder();

/** 约定文件：即使无静态引用也保留（浏览器自动请求） */
export const KEEP_BY_CONVENTION = new Set(['favicon.ico', 'favicon.png', 'robots.txt', 'manifest.webmanifest', 'site.webmanifest']);

// 「可疑」：要剪的运行时资源（代码、样式、图片、音视频、模型、字体、数据，含 .gz / .bin 变体）占整站一半以上、且不少于 8 个。
// 正常站点剪掉的多是文档、源稿、旧文件（基准各站 ≤0.5%）；剪掉大半运行时资源，几乎只会是站点用了扫描不到的方式
// 加载资源（自带加载器 + 压缩 / 加密清单、运行时拼路径等）——剪了网站就打不开。调用方据此默认不剪，让用户确认。
const RUNTIME_RE = /\.(m?js|css|wasm|json|png|jpe?g|gif|webp|avif|svg|ico|mp3|ogg|wav|m4a|aac|flac|mp4|webm|glb|gltf|bin|woff2?|ttf|otf)(\.(gz|br|bin))*$/i;
const SUSPECT_MIN = 8;

/**
 * @param {Array<{ path: string, bytes: Uint8Array }>} files
 * @param {{ gunzip?: (u8: Uint8Array) => Uint8Array, keepPaths?: string[] }} [opts]
 *   gunzip：同步解压（Node 传 zlib.gunzipSync，浏览器传浏览器端解压实现）；
 *   不传时 gzip 文件里的引用扫不到。
 *   keepPaths：用户勾选保留的文件，会作为额外起点参与引用展开。
 */
export function pruneUnreferenced(files, { gunzip, keepPaths = [] } = {}) {
  const byPath = new Map(files.map((f) => [f.path, f]));
  // 可扫描的内容：{ ext, text }。gzip 文件按去掉 .gz / .bin 后缀的内层扩展名处理；解压失败或不是文本则不扫
  const SCAN_EXT = /^(html?|css|m?js|json|webmanifest)$/;
  const contents = new Map();
  const contentOf = (f) => {
    if (contents.has(f.path)) return contents.get(f.path);
    let c = null;
    const b = f.bytes;
    if (b.length > 2 && b[0] === 0x1f && b[1] === 0x8b && b[2] === 8) {
      const inner = f.path.replace(/(\.(gz|gzip|bin))+$/i, '');
      let ext = inner.includes('.') ? inner.slice(inner.lastIndexOf('.') + 1).toLowerCase() : '';
      if (gunzip && b.length <= 8 * 1024 * 1024) {
        try {
          const u = gunzip(b);
          // 内层类型不认识时，看起来像文本（开头 1KB 没有 NUL）就按 JS 字符串扫
          if (!SCAN_EXT.test(ext) && !u.subarray(0, 1024).includes(0)) ext = 'js';
          if (SCAN_EXT.test(ext)) c = { ext, text: dec.decode(u) };
        } catch { /* 坏的 gzip：不扫 */ }
      }
    } else {
      const ext = f.path.slice(f.path.lastIndexOf('.') + 1).toLowerCase();
      if (SCAN_EXT.test(ext)) c = { ext, text: dec.decode(b) };
    }
    contents.set(f.path, c);
    return c;
  };
  const roots = files.filter((f) => /\.html?$/i.test(f.path)).map((f) => f.path);
  const pinned = keepPaths.filter((path) => byPath.has(path));
  const keep = new Set([...roots, ...pinned]);
  const queue = [...roots, ...pinned];

  const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');
  const resolve = (ref, fromDir) => {
    if (!ref || /^(data:|blob:|https?:|mailto:|tel:|javascript:|#)/i.test(ref)) return null;
    try {
      const u = new URL(ref, 'https://t.invalid/' + fromDir);
      if (u.origin !== 'https://t.invalid') return null;
      let p = decodeURIComponent(u.pathname).replace(/^\/+/, '').split(/[?#]/)[0];
      if (!p || p.endsWith('/')) p += 'index.html';
      return byPath.has(p) ? p : null; // 只认「确实存在的文件」，避免把外部链接当引用
    } catch { return null; }
  };

  const attrRe = /\b(src|href|poster|data|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  const cssUrlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]+))\s*\)/gi;
  const importRe = /@import\s+(?:"([^"]+)"|'([^']+)')/gi;
  const strRe = /(["'])((?:\\.|(?!\1)[^\\\n])*)\1/g;
  // 反引号模板字符串（${…} 内允许一层花括号）
  const tplRe = /`((?:\\[\s\S]|\$\{(?:[^{}]|\{[^{}]*\})*\}|[^`\\$]|\$(?!\{))*)`/g;
  const holeRe = /\$\{(?:[^{}]|\{[^{}]*\})*\}/g;
  const HOLE = '\u0000';
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const EXT_END = /\.[a-z0-9]{1,8}$/i;
  /** 按规则保留所有匹配的文件（动态路径） */
  const keepWhere = (test) => { for (const f of files) if (!keep.has(f.path) && test(f.path)) { keep.add(f.path); queue.push(f.path); } };

  /** 一个字符串片段：完整路径照常解析；拼接用的文件名后缀（-1536.webp / .json）保留所有以它结尾的文件 */
  function strPiece(s, addAnyBase) {
    if (!s || s.length > 512) return;
    addAnyBase(s);
    if (/^[-_.][\w.-]*$/.test(s) && EXT_END.test(s) && s.length >= 4) keepWhere((p) => p.toLowerCase().endsWith(s.toLowerCase()));
  }
  function scanJs(code, addAnyBase) {
    let m;
    strRe.lastIndex = 0;
    while ((m = strRe.exec(code))) strPiece(m[2], addAnyBase);
    tplRe.lastIndex = 0;
    while ((m = tplRe.exec(code))) {
      if (m[1].length > 4096) continue;
      // 模板里常是整段 HTML：按空白 / 引号 / = , ( ) < > 切出路径样的片段
      for (const tok of m[1].replace(holeRe, HOLE).split(/[\s"'`=,()<>]+/)) {
        if (!tok) continue;
        if (!tok.includes(HOLE)) { strPiece(tok, addAnyBase); continue; }
        const clean = tok.split(/[?#]/)[0].replace(/^(\.{1,2}\/)+|^\/+/, '');
        const parts = clean.split(HOLE);
        if (!EXT_END.test(parts[parts.length - 1])) continue; // 没有扩展名的（${url}、${dir}/${name}）太宽，不猜
        const re = new RegExp('(?:^|/)' + parts.map(esc).join('.*') + '$', 'i');
        keepWhere((p) => re.test(p));
      }
    }
  }

  function drainQueue() {
    while (queue.length) {
      const p = queue.pop();
      const f = byPath.get(p);
      const c = f && contentOf(f);
      if (!c) continue;
      const dir = dirOf(p);
      const ext = c.ext;
      const text = () => c.text;
      const add = (ref) => { const t = ref && resolve(ref, dir); if (t && !keep.has(t)) { keep.add(t); queue.push(t); } };
      // JS 字符串的基准混杂：import/new URL 相对 JS 文件，fetch/new Worker 相对页面根——两个都试（宁多留）
      const addAnyBase = (ref) => { add(ref); if (ref && !/^(\.{1,2}\/|\/|https?:|data:|blob:|#)/i.test(ref)) { const t = resolve(ref, ''); if (t && !keep.has(t)) { keep.add(t); queue.push(t); } } };

      if (/^html?$/.test(ext)) {
        let m;
        attrRe.lastIndex = 0;
        while ((m = attrRe.exec(text()))) {
          const v = m[2] ?? m[3] ?? '';
          if (m[1].toLowerCase() === 'srcset') v.split(',').forEach((part) => add(part.trim().split(/\s+/)[0]));
          else add(v);
        }
        // 内联 <style> 与内联 <script>：<style> 扫 url()/@import；<script> 按 JS 字符串扫
        for (const re of [cssUrlRe, importRe]) {
          re.lastIndex = 0;
          while ((m = re.exec(text()))) add(m[1] ?? m[2] ?? m[3]);
        }
        const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
        while ((m = scriptRe.exec(text()))) scanJs(m[1], addAnyBase);
      } else if (ext === 'css') {
        let m;
        for (const re of [cssUrlRe, importRe]) {
          re.lastIndex = 0;
          while ((m = re.exec(text()))) add(m[1] ?? m[2] ?? m[3]);
        }
      } else if (/^(m?js|json|webmanifest)$/.test(ext)) {
        scanJs(text(), addAnyBase); // JSON 的字符串与 JS 字符串字面量同一套规则
      }
    }
  }

  drainQueue();

  // 兜底救援：压缩代码里的正则字面量（如 /["']/）会让字符串配对错位，漏掉真实引用。
  // 被剪文件的「文件名」出现在保留文件的文本里 → 视为被引用（宁多留），并重跑图展开。
  // 收紧条件防误捞：文件名站内唯一（避免 site.js 这类同名碰撞）、长度 ≥8、非文档类。
  const baseCount = new Map();
  for (const f of files) { const b = f.path.split('/').pop(); baseCount.set(b, (baseCount.get(b) || 0) + 1); }
  const DOC_RE = /^(readme|license|changelog|notice|contributing|authors)/i;
  let changed = true;
  while (changed) {
    changed = false;
    for (const f of files) {
      if (keep.has(f.path)) continue;
      const base = f.path.split('/').pop();
      if (base.length < 8 || !/\.[a-z0-9]{1,8}$/i.test(base) || DOC_RE.test(base) || baseCount.get(base) !== 1) continue;
      for (const kp of keep) {
        const kc = byPath.has(kp) && contentOf(byPath.get(kp));
        if (!kc) continue;
        if (kc.text.length <= 4 * 1024 * 1024 && kc.text.includes(base)) {
          keep.add(f.path); queue.push(f.path); changed = true;
          break;
        }
      }
    }
    drainQueue();
  }

  for (const c of KEEP_BY_CONVENTION) if (byPath.has(c)) keep.add(c);

  const kept = files.filter((f) => keep.has(f.path));
  const dropped = files.filter((f) => !keep.has(f.path)).map((f) => ({ path: f.path, bytes: f.bytes.length }));
  const total = files.reduce((s, f) => s + f.bytes.length, 0);
  const rt = dropped.filter((d) => RUNTIME_RE.test(d.path));
  const suspect = rt.length >= SUSPECT_MIN && rt.reduce((s, d) => s + d.bytes, 0) > total / 2;
  return { kept, dropped, droppedBytes: dropped.reduce((s, d) => s + d.bytes, 0), suspect };
}
