// 首屏分类（零依赖、双端）：哪些文件首屏渲染用不着，可以放进「延后卷」——loader 不等它们就渲染。
//
// 延后的只有两类：
//   1) 图片 / 媒体（png/jpg/webp/mp4…，svg 除外）：浏览器本来就是先出页面、图片后到；被首屏样式表
//      （含 @import 链、内联 <style>、style 属性）引用的除外——背景图、样式里的图标跟着样式表走；
//   1') wasm：只经运行时 fetch 取用（esbuild-wasm、ffmpeg.wasm 之类），页面出来后再到；用到时 fetch 等它；
//   2) 只经 import() 动态加载的 ES 模块（Vite / React Router / Vue Router 的懒加载路由）及其独有的静态依赖，
//      以及没被页面直接引用的 CSS（Vite 路由样式：由 JS 运行时插入 <link>）。
// 其余一律首屏：HTML 页面、页面直接引用的脚本与样式表、静态 import 闭包、字体、JSON 等数据文件。
// 超过 7.8MB 被切片（<name>.tpkpartN）的文件按原路径判断，各分片一起延后（loader 等分片到齐再拼回）。
//
// 分错只影响快慢、不影响正确：loader 对每个延后文件都能在用到时取到（阻塞类引用先等、图片类引用到了再补），
// 所以这里宁可把拿不准的留在首屏。用到 Worker 的站点不分（Worker 内垫片按启动时的文件表映射）。
//
// 环状依赖的懒加载模块留在首屏：延后模块之间的静态 import 由 loader 直接写成 blob 地址，环状无法先后建出。


const dec = new TextDecoder();
const LAZY_BIN = /\.wasm$/i;
export const LAZY_MEDIA = /\.(png|jpe?g|gif|webp|avif|ico|bmp|mp4|webm|ogv|ogg|mp3|wav|m4a|aac|flac)$/i;
const JS = /\.m?js$/i;
const CSS = /\.css$/i;
const HTML = /\.html?$/i;

const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');

// 模块说明符（与 loader 渲染段 SPEC 同口径：只认相对 / 根路径，含反引号）
const STATIC_RE = /(?:\bfrom\s*|\bimport\s*)(["'`])((?:\.\.?)?\/[^"'`\s$]*)\1/g;
const DYNAMIC_RE = /\bimport\s*\(\s*(["'`])((?:\.\.?)?\/[^"'`\s$]*)\1/g;
const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]+))\s*\)/gi;
const CSS_IMPORT_RE = /@import\s*(?:url\(\s*)?(?:"([^"]+)"|'([^']+)')/gi;
const STR_RE = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g;

/**
 * @param {Array<{ path: string, bytes: Uint8Array }>} files 已优化、已分片的站点文件
 * @returns {Set<string>} 可延后的路径
 */
export function classifyLazy(files) {
  files = files.filter((f) => !f.path.startsWith('.tpk-')); // loader 渲染段、卷索引等打包器文件不参与
  if (spawnsWorker(files)) return new Set();
  const byPath = new Map(files.map((f) => [f.path, f]));
  // 分片文件：原路径 → 各分片（站点里引用的是原路径）
  const splits = new Map();
  for (const f of files) { const m = /^(.*)\.tpkpart\d+$/.exec(f.path); if (m) { if (!splits.has(m[1])) splits.set(m[1], []); splits.get(m[1]).push(f.path); } }
  const texts = new Map();
  const text = (p) => { if (!texts.has(p)) texts.set(p, byPath.has(p) ? dec.decode(byPath.get(p).bytes) : ''); return texts.get(p); }; // 分片文件的原路径不在表里：按空文本
  const resolve = (ref, fromDir) => {
    if (!ref || /^(data:|blob:|https?:|\/\/|mailto:|tel:|javascript:|#)/i.test(ref)) return null;
    try {
      const u = new URL(ref, 'https://t.invalid/' + fromDir);
      if (u.origin !== 'https://t.invalid') return null;
      const p = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      return byPath.has(p) || splits.has(p) ? p : null;
    } catch { return null; }
  };
  // 模块说明符：第 1 组是引号，第 2 组是路径
  const grab = (re, s, dir, out) => { re.lastIndex = 0; let m; while ((m = re.exec(s))) { const t = resolve(m[2], dir); if (t) out.push(t); } return out; };
  const urls = (s, dir) => {
    const out = [];
    for (const re of [CSS_URL_RE, CSS_IMPORT_RE]) { re.lastIndex = 0; let m; while ((m = re.exec(s))) { const t = resolve((m[1] ?? m[2] ?? m[3] ?? '').trim(), dir); if (t) out.push(t); } }
    return out;
  };
  const statics = (p) => grab(STATIC_RE, text(p), dirOf(p), []).filter((t) => JS.test(t));
  const dynamics = (p) => grab(DYNAMIC_RE, text(p), dirOf(p), []).filter((t) => JS.test(t));

  // —— 首屏集合：从每个 HTML 页面出发 ——
  const eager = new Set();
  const queue = [];
  const need = (p) => { if (p && !eager.has(p)) { eager.add(p); queue.push(p); } };
  for (const f of files) {
    if (!HTML.test(f.path)) continue;
    need(f.path);
    const html = text(f.path), dir = dirOf(f.path);
    let m;
    // <script src>：经典脚本与模块入口
    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    while ((m = scriptRe.exec(html))) {
      const src = m[1].match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      if (src) need(resolve(src[1] ?? src[2] ?? src[3], dir));
      // 内联模块的静态 import
      else grab(STATIC_RE, m[2], dir, []).forEach(need);
    }
    // <link rel=stylesheet / modulepreload / preload(非图片)>
    const linkRe = /<link\b([^>]*)>/gi;
    while ((m = linkRe.exec(html))) {
      const rel = (m[1].match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i) || []).slice(1).find((x) => x != null) || '';
      const as = (m[1].match(/\bas\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i) || []).slice(1).find((x) => x != null) || '';
      const href = m[1].match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      if (!href) continue;
      if (/\b(stylesheet|modulepreload)\b/i.test(rel) || (/\bpreload\b/i.test(rel) && !/^(image|video|audio)$/i.test(as))) need(resolve(href[1] ?? href[2] ?? href[3], dir));
    }
    // 内联 <style> 与 style 属性里的 url() / @import
    const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
    while ((m = styleRe.exec(html))) urls(m[1], dir).forEach(need);
    const attrRe = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    while ((m = attrRe.exec(html))) urls(m[1] ?? m[2], dir).forEach(need);
  }
  // 展开：首屏 CSS 的 url() / @import，首屏 JS 的静态 import
  const drain = () => {
    while (queue.length) {
      const p = queue.pop();
      if (CSS.test(p)) urls(text(p), dirOf(p)).forEach(need);
      else if (JS.test(p)) statics(p).forEach(need);
    }
  };
  drain();

  // —— 延后的 JS：import() 的目标及其静态闭包，减去首屏 ——
  const dynTargets = new Set();
  for (const f of files) if (JS.test(f.path)) for (const t of dynamics(f.path)) dynTargets.add(t);
  for (const f of files) if (HTML.test(f.path)) { const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi; let m; while ((m = re.exec(text(f.path)))) grab(DYNAMIC_RE, m[1], dirOf(f.path), []).forEach((t) => dynTargets.add(t)); }
  let lazyJs;
  for (;;) {
    lazyJs = new Set();
    const q = [...dynTargets].filter((t) => !eager.has(t));
    while (q.length) { const p = q.pop(); if (eager.has(p) || lazyJs.has(p)) continue; lazyJs.add(p); q.push(...statics(p)); }
    // 延后模块之间的环（含自环）→ 整个强连通分量回到首屏，重算
    const cyc = cyclic(lazyJs, (p) => statics(p).filter((t) => lazyJs.has(t)));
    if (!cyc.size) break;
    cyc.forEach(need); drain();
  }

  // —— 延后的 CSS：页面没直接引用、首屏 CSS 也没 @import，但站里有人提到它（JS 字符串 / 延后 CSS 的 @import）——
  const mentioned = new Set();
  for (const f of files) {
    if (JS.test(f.path)) { STR_RE.lastIndex = 0; let m; while ((m = STR_RE.exec(text(f.path)))) { const s = m[2]; if (s.length < 512) for (const d of [dirOf(f.path), '']) { const t = resolve(s, d); if (t) mentioned.add(t); } } }
    else if (CSS.test(f.path)) urls(text(f.path), dirOf(f.path)).forEach((t) => mentioned.add(t));
  }
  const lazy = new Set(lazyJs);
  for (const f of files) {
    const p = f.path;
    if (eager.has(p) || p.startsWith('.tpk-') || p.includes('.tpkpart')) continue;
    if (LAZY_MEDIA.test(p) || LAZY_BIN.test(p)) lazy.add(p);
    else if (CSS.test(p) && mentioned.has(p)) lazy.add(p);
  }
  for (const [base, parts] of splits) if (!eager.has(base) && (LAZY_MEDIA.test(base) || LAZY_BIN.test(base))) parts.forEach((x) => lazy.add(x));
  return lazy;
}

/** 站点是否起 Worker（只看构造调用；import.meta.url 本身不碍事——Vite 预加载助手就用它） */
// 从内存代码起的 Worker（new Worker(URL.createObjectURL(blob))，如 esbuild-wasm）不读站点文件，
// loader 的 Worker 文件表也管不到它们，不妨碍延后；只有从站点文件起的 Worker 才算
function spawnsWorker(files) {
  return files.some((f) => /\.(m?js|html?)$/i.test(f.path) && /\b(?:Shared)?Worker\s*\(\s*(?!URL\.createObjectURL\s*\()/.test(dec.decode(f.bytes)));
}

/** 有向图里处在环上的节点（Tarjan 强连通分量：大小 > 1 或带自环） */
function cyclic(nodes, edges) {
  let idx = 0;
  const index = new Map(), low = new Map(), stack = [], on = new Set(), out = new Set();
  const visit = (v) => {
    index.set(v, idx); low.set(v, idx); idx++; stack.push(v); on.add(v);
    for (const w of edges(v)) {
      if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
    }
    if (low.get(v) === index.get(v)) {
      const scc = [];
      let w;
      do { w = stack.pop(); on.delete(w); scc.push(w); } while (w !== v);
      if (scc.length > 1 || edges(v).includes(v)) scc.forEach((x) => out.add(x));
    }
  };
  for (const v of nodes) if (!index.has(v)) visit(v);
  return out;
}
