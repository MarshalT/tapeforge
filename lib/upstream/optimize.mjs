// L1 资产级优化管线：JS bundle+minify（esbuild；多入口共享代码时只 minify）、CSS/HTML/JSON/SVG 压缩、图片（sharp，默认无损；png/jpeg/webp）。
// 原则：
//   1) 默认无损——任何优化产物若不小于原文件，保留原文件（"永不变大"）；
//   2) 有损操作（WebP/AVIF 转码）只在 preset=max 或显式参数下启用；
//   3) 语义不变——esbuild 仅作用于 JS/CSS；HTML 只做保守空白/注释压缩。

import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { transform, build } from 'esbuild';
import { minifyHtml, minifySvg } from './text-min.mjs';
import { webpInfo } from './webp-meta.mjs';
import { pinnedFiles } from './sri.mjs';
import { createHash } from 'node:crypto';

export { minifyHtml, minifySvg };

export const PRESETS = Object.freeze({
  fast: { jsMinify: true, jsBundle: true, css: true, html: true, json: true, svg: true, image: 'lossless' },
  balanced: { jsMinify: true, jsBundle: true, css: true, html: true, json: true, svg: true, image: 'lossless' },
  max: { jsMinify: true, jsBundle: true, css: true, html: true, json: true, svg: true, image: 'lossy', toWebpQuality: 82 },
});

let sharpMod = null;
async function getSharp() {
  if (sharpMod !== null) return sharpMod;
  try {
    const m = await import('sharp');
    sharpMod = typeof m === 'function' ? m : m.default; // CJS 互操作：命名空间不可直接调用
    if (typeof sharpMod !== 'function') sharpMod = false;
  } catch { sharpMod = false; }
  return sharpMod;
}

/**
 * 图片多候选取最小：原生重编码（png 无损档 / jpeg mozjpeg）与 WebP 各试一遍，谁小用谁。
 * 返回 { bytes, ext } 或 null（没有一个比原文件小）。高熵图片（噪点/照片）只有 WebP 能压时，
 * 旧行为（仅本地编码失败才试 WebP）会漏掉收益。
 */
async function bestImage(sharp, bytes, ext, imageMode, webpQuality) {
  const cands = [];
  const push = async (buf, e) => { if (buf && buf.length < bytes.length) cands.push({ bytes: new Uint8Array(buf), ext: e }); };
  try { await push(await sharp(bytes, { failOn: 'none' }).png({ compressionLevel: 9, effort: 10 }).toBuffer(), 'png'); } catch {}
  if (imageMode === 'lossy') {
    if (ext === 'jpg' || ext === 'jpeg') {
      try { await push(await sharp(bytes, { failOn: 'none' }).jpeg({ quality: 78, mozjpeg: true }).toBuffer(), 'jpg'); } catch {}
    }
    if (webpQuality) {
      try { await push(await sharp(bytes, { failOn: 'none' }).webp({ quality: webpQuality }).toBuffer(), 'webp'); } catch {}
    }
  }
  if (!cands.length) return null;
  return cands.reduce((a, b) => (b.bytes.length < a.bytes.length ? b : a));
}

/**
 * WebP 重编码（格式不变，不改名）：原图是无损编码时无损重编码（像素不变）；max 档再试有损。
 * 动图跳过（sharp 默认只读第一帧）。保留元数据（ICC / EXIF 方向）。无损档可见像素逐个不变；完全透明像素底下存的
 * 颜色值会被编码器清掉（看不见，浏览器按预乘 alpha 存储、canvas 读回也一样）——保留它（exact）反而比原图大。返回更小的字节或 null。
 */
async function bestWebp(sharp, bytes, imageMode, webpQuality) {
  const info = webpInfo(bytes);
  if (!info || info.animated) return null;
  const cands = [];
  const tryEnc = async (opts) => {
    try {
      const buf = await sharp(bytes, { failOn: 'none' }).keepMetadata().webp({ effort: 6, ...opts }).toBuffer();
      if (buf.length < bytes.length) cands.push(new Uint8Array(buf));
    } catch {}
  };
  if (info.lossless) await tryEnc({ lossless: true });
  if (imageMode === 'lossy' && webpQuality) await tryEnc({ quality: webpQuality });
  if (!cands.length) return null;
  return cands.reduce((a, b) => (b.length < a.length ? b : a));
}

const dec = new TextDecoder();
const enc = new TextEncoder();
// 文本进档案前会 gzip：按 gzip 后的大小比较。已压缩过的代码（Vite 产物等）再 minify 一遍，原始字节常略小、
// gzip 后反而更大（实测 123.888 站主包 145.1KB → 148.2KB）——只看原始字节会换进更差的版本
const gz = (u8) => gzipSync(u8, { level: 9 }).length;
const gzSmaller = (out, orig) => out.length > 0 && gz(out) < gz(orig);

/** 收集 HTML 里的模块脚本入口（相对该 HTML 的 src），esbuild 打包为单文件 */
function moduleEntriesOf(htmlPath, files) {
  const html = dec.decode(files.get(htmlPath));
  const dir = htmlPath.includes('/') ? htmlPath.slice(0, htmlPath.lastIndexOf('/') + 1) : '';
  const out = [];
  const re = /<script\b[^>]*type=["']module["'][^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const src = m[1];
    if (/^(data:|blob:|https?:)/i.test(src)) continue;
    const p = path.posix.normalize(dir + src).replace(/^\.\//, '');
    if (files.has(p) && /\.m?js$/i.test(p)) out.push({ htmlPath, ref: p });
  }
  return out;
}

/**
 * 优化整站。files: Map<path, Uint8Array>（可变，原地更新）；rootDir 为磁盘根（esbuild 入口用）。
 * 返回 { files, stages, notes }。stages 供报告归因。
 */
export async function optimizeSite(files, { rootDir, preset = 'balanced', lossyImageAsWebp = false } = {}) {
  const P = PRESETS[preset] || PRESETS.balanced;
  const stages = [];
  const track = (name, before, after) => stages.push({ stage: name, filesIn: before.n, bytesIn: before.b, filesOut: after.n, bytesOut: after.b, saved: before.b - after.b });

  // 被哈希固定的文件（SRI integrity / CSP 哈希，见 sri.mjs）保持原字节：优化期间先拿出来，各阶段都碰不到，最后原样放回
  const held = new Map();
  for (const p of await pinnedFiles(files, (alg, b) => createHash(alg).update(b).digest('base64'))) { held.set(p, files.get(p)); files.delete(p); }
  if (held.size) stages.push({ stage: 'pinned', files: [...held.keys()] });
  const heldText = [...held].filter(([p]) => /\.(html?|css)$/i.test(p)).map(([, b]) => dec.decode(b));

  // —— 1) JS：每页模块入口 bundle 成单文件，其余 js 仅 minify ——
  if (P.jsBundle) {
    const htmls = [...files.keys()].filter((p) => /\.html?$/i.test(p));
    const entries = new Map(); // js path -> Set(html)
    for (const h of htmls) for (const e of moduleEntriesOf(h, files)) {
      if (!entries.has(e.ref)) entries.set(e.ref, new Set());
      entries.get(e.ref).add(e.htmlPath);
    }
    // 先把每个入口打包一遍，从 metafile 拿到它吸进来的模块。只在「各入口互不相干」时采用：
    // 一个页面挂多个入口、或多个入口共享模块（含入口互相引用）时，各自打包会把共享代码复制多份
    // （实测 188.1 站 JS gzip 后 104KB → 152KB），共享模块的状态也会分裂成多份——这时整站只压缩不打包。
    const bundles = new Map(); // js path -> { bytes, inputs: Set<path> }
    for (const [js] of entries) {
      try {
        const res = await build({
          entryPoints: [path.join(rootDir, js)], absWorkingDir: path.resolve(rootDir),
          bundle: true, minify: P.jsMinify, write: false, format: 'esm', charset: 'utf8', metafile: true,
          splitting: false, // 单入口 + 不分片 = 动态导入内联（esbuild 0.28 行为）
          legalComments: 'none', logLevel: 'silent',
          loader: { '.json': 'json' },
        });
        bundles.set(js, { bytes: new Uint8Array(res.outputFiles[0].contents), inputs: new Set(Object.keys(res.metafile.inputs)) });
      } catch (e) {
        stages.push({ stage: 'js-bundle', error: `${js}: ${String(e.message || e).slice(0, 120)}` });
      }
    }
    const perPage = new Map();
    for (const [js, hs] of entries) for (const h of hs) perPage.set(h, (perPage.get(h) || 0) + 1);
    const seen = new Map();
    for (const { inputs } of bundles.values()) for (const p of inputs) seen.set(p, (seen.get(p) || 0) + 1);
    const multiEntryPage = [...perPage.values()].some((n) => n > 1);
    const shared = [...seen.values()].some((n) => n > 1);
    if (multiEntryPage || shared) {
      bundles.clear();
      stages.push({ stage: 'js-bundle', skipped: multiEntryPage ? 'multi-entry-page' : 'shared-modules' });
    }
    let inN = 0, inB = 0, outB = 0;
    for (const [js, { bytes }] of bundles) {
      inN++; inB += files.get(js).length; outB += bytes.length;
      files.set(js, bytes);
    }
    // 没有打包的 js：transform 级 minify（打包会把依赖吸进入口，未引用的保持独立）
    for (const [p, b] of files) {
      if (/\.m?js$/i.test(p) && !bundles.has(p) && P.jsMinify) {
        inN++; inB += b.length;
        const r = await transform(dec.decode(b), { minify: true, loader: 'js', charset: 'utf8' });
        const out = enc.encode(r.code);
        if (gzSmaller(out, b)) { files.set(p, out); outB += out.length; } else outB += b.length;
      }
    }
    track('js', { n: inN, b: inB }, { n: inN, b: outB });
  }

  // —— 2) CSS / JSON / SVG / HTML ——
  const groups = { css: { n: 0, b: 0, ob: 0 }, json: { n: 0, b: 0, ob: 0 }, svg: { n: 0, b: 0, ob: 0 }, html: { n: 0, b: 0, ob: 0 } };
  for (const [p, b] of files) {
    const ext = p.slice(p.lastIndexOf('.') + 1).toLowerCase();
    const text = () => dec.decode(b);
    const setIfSmaller = (out) => { if (out && out.length < b.length) { groups[ext].ob += out.length; files.set(p, out); } else groups[ext].ob += b.length; };
    if (ext === 'css' && P.css) { groups.css.n++; groups.css.b += b.length; const r = await transform(text(), { minify: true, loader: 'css', charset: 'utf8' }); const o = enc.encode(r.code); setIfSmaller(gzSmaller(o, b) ? o : null); }
    else if (ext === 'json' && P.json) { groups.json.n++; groups.json.b += b.length; try { setIfSmaller(enc.encode(JSON.stringify(JSON.parse(text())))); } catch { groups.json.ob += b.length; } }
    else if (ext === 'svg' && P.svg) { groups.svg.n++; groups.svg.b += b.length; setIfSmaller(enc.encode(minifySvg(text()))); }
    else if (/^html?$/.test(ext) && P.html) { groups.html.n++; groups.html.b += b.length; setIfSmaller(enc.encode(minifyHtml(text()))); }
  }
  for (const [k, g] of Object.entries(groups)) if (g.n) track(k, { n: g.n, b: g.b }, { n: g.n, b: g.ob });

  // —— 3) 图片（默认无损：png 重编码、无损 WebP 重编码；有损需显式）——
  if (P.image !== 'off') {
    const sharp = await getSharp();
    let n = 0, bin = 0, bout = 0;
    for (const [p, b] of files) {
      const ext = p.slice(p.lastIndexOf('.') + 1).toLowerCase();
      if (!/^(png|jpe?g|webp)$/.test(ext)) continue;
      n++; bin += b.length;
      if (!sharp) { bout += b.length; continue; }
      if (ext === 'webp') {
        const w = await bestWebp(sharp, b, P.image, P.toWebpQuality);
        if (w) files.set(p, w);
        bout += (w || b).length;
        continue;
      }
      // 多候选取最小；WebP 胜出且用户允许格式转换时改名并同步 HTML/CSS 引用
      const best = await bestImage(sharp, b, ext, P.image, lossyImageAsWebp ? P.toWebpQuality : null);
      if (!best) { bout += b.length; continue; }
      bout += best.bytes.length;
      const wantExt = best.ext === 'jpg' ? 'jpeg' : best.ext;
      const sameKind = best.ext === ext || (best.ext === 'jpg' && ext === 'jpeg');
      if (sameKind) {
        files.set(p, best.bytes);
      } else if (wantExt === 'webp' && lossyImageAsWebp && !heldText.some((t) => t.includes(p))) { // 被固定的页面 / 样式表引用它：不改名（改不了那边的引用）
        const np = p.replace(/\.(png|jpe?g)$/i, '.webp');
        files.delete(p);
        files.set(np, best.bytes);
        for (const [q, qb] of files) {
          if (!/\.(html?|css)$/i.test(q)) continue;
          const t = dec.decode(qb);
          const re2 = new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
          const nt = t.replace(re2, np);
          if (nt !== t) files.set(q, enc.encode(nt));
        }
      } else {
        files.set(p, best.bytes);
      }
    }
    if (n) track('image', { n, b: bin }, { n, b: bout });
  }

  for (const [p, b] of held) files.set(p, b);
  return { files, stages };
}
