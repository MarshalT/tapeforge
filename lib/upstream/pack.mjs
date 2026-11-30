// TapePack 打包器（Node 侧）：静态站点目录 → 上链产物（loader + .tpk 档案组）+ 报告。
// 流程：读取 → L1 资产优化（optimize.mjs，永不变大）→ 分组装配（assemble.mjs，与 web 端共用）。
// 浏览器端同款流程见 packages/web/src/pipeline.js。

import fs from 'node:fs';
import path from 'node:path';
import { transform } from 'esbuild';
import { gzipSync, gunzipSync } from 'node:zlib';
import { estimateGasForFiles } from './estimate.mjs';
import { optimizeSite, minifyHtml, PRESETS } from './optimize.mjs';
import { renderEntries, renderBootJs, splitBigFiles, splitGroups, BOOT_PATH, G_GZIP, G_LAZY } from './assemble.mjs';
import { pruneUnreferenced } from './prune.mjs';
import { tapeDataNodes } from './external.mjs';
import { parseLoaderGroups, volumesOf, resolveBaseFile } from './incremental.mjs';
import { assembleArchive } from './archive.mjs';
import { strategyOptions, planLazy, strategySummary } from './strategy.mjs';

export function readSite(dir, { maxFiles = 5000, maxBytes = 64 * 1024 * 1024 } = {}) {
  const out = [];
  const walk = (rel) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      if (name.startsWith('.') || name === 'node_modules' || name === '__MACOSX') continue;
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.statSync(path.join(dir, r));
      if (st.isDirectory()) walk(r);
      else out.push({ path: r, bytes: new Uint8Array(fs.readFileSync(path.join(dir, r))) });
    }
  };
  walk('');
  if (out.length === 0) throw new Error(`empty site: ${dir}`);
  if (out.length > maxFiles) throw new Error(`too many files: ${out.length} > ${maxFiles}`);
  const total = out.reduce((s, f) => s + f.bytes.length, 0);
  if (total > maxBytes) throw new Error(`site too large: ${total} > ${maxBytes}`);
  if (!out.some((f) => /^(index\.html|index\.htm)$/i.test(f.path))) {
    throw new Error('site must have index.html at root');
  }
  return out;
}

/**
 * 产物目录里真正要上链的文件：以 tpack-manifest.json 为准（入口 + 档案卷），
 * 目录里的 deploy.html、.DS_Store 等工具 / 杂文件一律不算（否则会被当成站点文件上链）。
 * 没有清单（非 TapePack 产物）时退回目录列表，同样排除这些文件。
 */
export function outputsFromDir(dir) {
  const mf = path.join(dir, 'tpack-manifest.json');
  if (!fs.existsSync(mf)) {
    return fs.readdirSync(dir).filter((n) => !n.startsWith('tpack-') && !n.startsWith('.') && n !== 'deploy.html' && fs.statSync(path.join(dir, n)).isFile())
      .map((n) => ({ path: n, bytes: new Uint8Array(fs.readFileSync(path.join(dir, n))) }));
  }
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
  const kept = new Set(m.kept || []);
  return [...(m.entries || ['index.html']), ...(m.single ? [] : m.groups.filter((g) => !g.embedded).map((g) => g.path))].map((n) => {
    const f = path.join(dir, n);
    if (fs.existsSync(f)) return { path: n, bytes: new Uint8Array(fs.readFileSync(f)), ...(kept.has(n) ? { keep: true } : {}) };
    if (kept.has(n)) return { path: n, keep: true }; // 增量保留卷：链上已有，不上传、也不得删除
    throw new Error(`产物缺文件：${n}`);
  });
}

/** 上次的产物目录 → 增量基准 { groups, volumes }；单文件模式（档案内嵌）返回 null */
export function baseFromDir(dir) {
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'tpack-manifest.json'), 'utf8'));
  if (m.single) return null;
  // 卷表以入口里的为准（内嵌卷的 base64 只在入口 / tpk-base.js 里）；读不到再按清单
  const entry = (m.entries || ['index.html']).find((e) => e === 'tpk-loader.js') || 'index.html';
  const ef = path.join(dir, entry), bf = path.join(dir, 'tpk-base.js');
  const raw = (fs.existsSync(ef) && parseLoaderGroups(fs.readFileSync(ef, 'utf8')))
    || m.groups.map((g) => [g.path, (g.gzip ? G_GZIP : 0) | (g.lazy ? G_LAZY : 0)]);
  const resolved = resolveBaseFile(raw, fs.existsSync(bf) ? fs.readFileSync(bf, 'utf8') : null);
  if (!resolved) return null;
  const { groups, baseFile } = resolved;
  // 目录里没有字节的保留卷（链上增量时未下载的存储卷 / 延后卷）只给路径，由卷索引还原
  return { groups, baseFile, volumes: volumesOf(groups).map((v) => {
    const f = path.join(dir, v.path);
    return v.bytes || !fs.existsSync(f) ? v : { ...v, bytes: new Uint8Array(fs.readFileSync(f)) };
  }) };
}

/** 输入是否是 TapePack 产物（含 loader 与 .tpk）——避免二次打包 */
export function isTapePackOutput(files) {
  const names = new Set(files.map((f) => f.path));
  return [...names].some((n) => n.endsWith('.tpk')) && names.has('index.html');
}

/**
 * 打包。
 * @param {string} siteDir 源站点目录
 * @param {string} outDir 产物目录（覆写）
 * @param {{ preset?: 'fast'|'balanced'|'max', single?: boolean, gzipLevel?: number,
 *           minifyLoader?: boolean, lossyImageAsWebp?: boolean, title?: string,
 *           strategy?: 'auto'|'speed'|'gas', lazy?: boolean, embedMax?: number, costRatio?: number,
 *           lazyTextMin?: number, lazyStoredMin?: number, staleRatio?: number }} [opts]
 *   strategy：加载策略（见 strategy.mjs）——auto 按多花的 gas 占比为每个站点自动选（缺省）、speed 加载优先、gas 省钱优先；
 *   lazy：false 关闭首屏分卷；embedMax：首屏卷内嵌进入口的上限（0 不内嵌）；costRatio：auto 档的占比上限
 */
export async function pack(siteDir, outDir, opts = {}) {
  if (fs.existsSync(outDir)) fs.rmSync(outDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const rawFiles = readSite(siteDir);
  if (isTapePackOutput(rawFiles)) throw new Error('input looks like a TapePack output already');
  // 别的程序直接读链上原始页面里的数据节点（TapeBrowser 的 tape-ads 等）：压缩后读不到 → 提示（不拦着，报告里写明）
  const tapeNodes = tapeDataNodes(rawFiles);
  if (tapeNodes.length) process.stderr.write(`⚠ ${tapeNodes.map((n) => n.path + '（' + n.ids.join('、') + '）').join('；')} 里有 TapeOut 生态数据节点：TapeBrowser 等程序会直接读链上原始页面里的这些节点，压缩后读不到。这类站点建议不压缩、原样上传\n`);

  // —— 引用图剪枝（默认开，--no-prune 关闭）：README、孤儿资源、源码目录等不上链 ——
  let pruned = [];
  let files0 = rawFiles;
  let pruneSuspect = null;
  if (opts.prune !== false) {
    const r = pruneUnreferenced(rawFiles, { gunzip: (b) => gunzipSync(b), keepPaths: opts.keep || [] });
    // 要剪掉大半运行时资源：多半是站点用了扫描不到的加载方式，默认不剪（--force-prune 强制）
    if (r.suspect && opts.prune !== 'force') {
      pruneSuspect = { count: r.dropped.length, bytes: r.droppedBytes };
      process.stderr.write(`⚠ 剪枝找不到 ${r.dropped.length} 个文件（${(r.droppedBytes / 1048576).toFixed(2)} MB）的引用，占整站大半——站点可能用自己的方式加载资源，已全部保留。确认没用可加 --force-prune\n`);
    } else if (r.kept.some((f) => /^(index\.html|index\.htm)$/i.test(f.path))) {
      files0 = r.kept;
      pruned = r.dropped;
    } // 剪完连 index 都没了就放弃剪枝（异常输入防呆）
  }

  // —— L1 优化（异步，原地更新）——
  const map = new Map(files0.map((f) => [f.path, f.bytes]));
  const { stages } = await optimizeSite(map, {
    rootDir: siteDir, preset: opts.preset ?? 'balanced', lossyImageAsWebp: !!opts.lossyImageAsWebp,
  });
  const files = [...map.entries()].map(([p, bytes]) => ({ path: p, bytes }));

  // —— 大文件分片（>7.8MB 拆 .tpkpartN）+ 分组多卷（每卷 ≤ 8.4MB 平台单文件上限）——
  const splitThreshold = opts.splitThreshold ?? 7_800_000;
  const { files: splitFiles, splits } = splitBigFiles(files, splitThreshold);
  // loader 渲染段进档案首位（gzip 文本组）；index.html 只留引导段
  const template = fs.readFileSync(new URL('./loader-template.html', import.meta.url), 'utf8');
  // 加载策略：首屏分卷要在渲染段生成前定；延后支持在分出延后卷、或增量基准里已有延后卷时保留
  const S = strategyOptions(opts);
  const textGzBytes = gzipSync(Buffer.concat(splitGroups(files).text.map((f) => f.bytes)), { level: 6 }).length;
  const lazyPlan = opts.single ? { on: false, lazy: false, reason: 'single' } : planLazy(files, { ...opts, lazy: S.lazy, costRatio: S.costRatio, textGzBytes });
  const baseLazy = !!opts.base?.groups?.some((g) => g[1] & G_LAZY && !g[2]);
  const level = opts.gzipLevel ?? 9;
  const gzip = (u8) => Promise.resolve(new Uint8Array(gzipSync(u8, { level, mtime: 0 })));
  // 首屏分卷 + 增量（有现有档案 opts.base 时只把变化的文件打成增量卷，旧卷原样保留，见 baseFromDir / onchain.fetchBase）
  // + 按策略内嵌首屏卷
  const assemble = async (lazyRuntime, base) => {
    let bootJs = renderBootJs(template, files, { worker: opts.worker, lazy: lazyRuntime });
    if (opts.minifyLoader !== false) bootJs = (await transform(bootJs, { minify: true, target: 'es2020', charset: 'utf8' })).code;
    const withBoot = [{ path: BOOT_PATH, bytes: new TextEncoder().encode(bootJs) }, ...splitFiles];
    return assembleArchive(withBoot, {
      gzip, gunzip: (u8) => Promise.resolve(new Uint8Array(gunzipSync(u8))),
      single: !!opts.single, base, lazy: lazyPlan.lazy, embedMax: S.embedMax, costRatio: S.costRatio, pages: opts.pages, staleRatio: opts.staleRatio,
      lazyTextMin: opts.lazyTextMin, lazyStoredMin: opts.lazyStoredMin,
    });
  };
  // 基准里有延后卷时渲染段须带延后支持（旧卷沿用）；但若判定整体重打，旧卷作废，按站点本身重打——
  // 否则这次带着基准遗留的延后支持上链，下次以它为基准时渲染段又变回去，同样内容要再传一次（与网页版 assembleIncremental 一致）
  let assembled = await assemble(!opts.single && (baseLazy || lazyPlan.on), opts.base);
  if (assembled.incremental?.mode === 'full' && baseLazy && !lazyPlan.on && !opts.single) {
    assembled = { ...(await assemble(false, null)), incremental: assembled.incremental };
  }
  const { outputs: groupOutputs, groups, incremental, baseFile, embedPlan } = assembled;
  const outputs = groupOutputs.map((o) => ({ ...o, contentType: 'application/octet-stream' }));

  const minify = opts.minifyLoader === false
    ? undefined
    : async (tpl) => {
        const m = tpl.match(/<script>\n([\s\S]*?)<\/script>/);
        if (m) {
          const r = await transform(m[1], { minify: true, target: 'es2020', charset: 'utf8' });
          tpl = tpl.replace(m[0], '<script>' + r.code + '</script>');
        }
        return minifyHtml(tpl).replace(/<!doctype html>/i, '<!doctype html>');
      };
  // 入口：单页站点一个 index.html；多页站点每个 HTML 页一个极小入口 + 共享 tpk-loader.js
  // 多页站点 tpk-base.js 放哪些卷由装配决定（增量时照基准重写，内容不变就不重传）
  const entries = await renderEntries(template, files, groups, { minify, title: opts.title, pages: opts.pages, baseFile });
  outputs.unshift(...entries.map((e) => ({
    path: e.path, bytes: new Uint8Array(Buffer.from(e.text, 'utf8')),
    contentType: /\.js$/.test(e.path) ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8', group: 'loader',
  })));

  // single 模式：档案已内嵌进 loader，不再作为独立文件产出（部署只需一个 index.html）
  const deliverables = opts.single ? outputs.filter((o) => o.group === 'loader') : outputs;
  // 增量保留的旧卷（keep）链上已有：手里有字节的照写（便于下次以本目录为基准），没有的只记进清单
  for (const o of deliverables) if (o.bytes) { fs.mkdirSync(path.dirname(path.join(outDir, o.path)), { recursive: true }); fs.writeFileSync(path.join(outDir, o.path), o.bytes); } // 子目录页面的入口（docs/a.html）
  const kept = deliverables.filter((o) => o.keep).map((o) => o.path);

  const report = buildReport(rawFiles, files, deliverables.filter((o) => !o.keep), stages, opts, pruned, splits);
  if (pruneSuspect) report.pruned.suspect = pruneSuspect;
  if (tapeNodes.length) report.externalRead = { tapeNodes };
  // 加载布局：哪些卷内嵌在入口里（不用再读链）、哪些是延后卷（首屏不等）
  report.layout = {
    volumes: groups.map(([p, flags, b64]) => ({ path: p, gzip: !!(flags & G_GZIP), lazy: !!(flags & G_LAZY), embedded: !!b64 })),
    lazyBytes: outputs.filter((o) => o.lazy && o.bytes).reduce((s, o) => s + o.bytes.length, 0),
    strategy: strategySummary(S.mode, lazyPlan, embedPlan),
  };
  if (incremental) {
    const { mode, reason, stats = {} } = incremental;
    report.incremental = { mode, reason, changed: stats.changed, removed: stats.removed, delta: stats.delta, deltaBytes: stats.deltaBytes, stale: stats.stale, kept };
  }
  fs.writeFileSync(path.join(outDir, 'tpack-report.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(outDir, 'tpack-manifest.json'), JSON.stringify({
    format: 'tapepack/0',
    entry: 'index.html',
    entries: outputs.filter((o) => o.group === 'loader').map((o) => o.path), // 链上入口文件（多页站点每页一个 + tpk-loader.js）
    single: !!opts.single,
    groups: groups.map(([p, flags, b64]) => ({ path: p, gzip: !!(flags & G_GZIP), ...(flags & G_LAZY ? { lazy: true } : {}), ...(b64 ? { embedded: true } : {}) })),
    kept, // 增量：沿用链上已有、本次不上传的旧卷（目录里可能没有字节）
    splitFiles: splits.map((s) => ({ path: s.path, parts: s.parts })),
    files: files.map((f) => f.path),
  }, null, 2));
  return { outputs, report };
}

function buildReport(rawFiles, optimizedFiles, outputs, stages, opts, pruned = [], splits = []) {
  const before = rawFiles.reduce((s, f) => s + f.bytes.length, 0);
  const afterOpt = optimizedFiles.reduce((s, f) => s + f.bytes.length, 0);
  const after = outputs.reduce((s, o) => s + o.bytes.length, 0);
  const naive = estimateGasForFiles(rawFiles.map((f) => ({ path: f.path, bytes: f.bytes })));
  const packed = estimateGasForFiles(outputs.map((o) => ({ path: o.path, bytes: o.bytes })));
  return {
    tool: 'tapepack', version: '0.1.0',
    preset: opts.preset ?? 'balanced', single: !!opts.single,
    input: { files: rawFiles.length, bytes: before },
    pruned: {
      count: pruned.length,
      bytes: pruned.reduce((s, d) => s + d.bytes, 0),
      files: pruned.map((d) => d.path),
    },
    splits,
    afterOptimize: { files: optimizedFiles.length, bytes: afterOpt },
    stages,
    output: {
      files: outputs.length, bytes: after,
      ratio: +(after / before).toFixed(4),
      savedPct: Math.round((1 - after / before) * 1000) / 10,
      filesList: outputs.map((o) => ({ path: o.path, bytes: o.bytes.length, group: o.group })),
      loaderBytes: outputs.filter((o) => o.group === 'loader').reduce((s, o) => s + o.bytes.length, 0),
    },
    gasEstimate: { naive, packed, savedPct: Math.round((1 - Number(packed.gasTotal) / Number(naive.gasTotal)) * 1000) / 10 },
  };
}
