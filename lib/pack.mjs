// 打包层（TapeForge）：直接调用同步自 @tapepack/core@0.2.4 的完整管线（lib/upstream，已去掉收费层），
// 再把产物整理成 TapeForge 自己的清单格式 tapepack-pack.json，供 plan / publish 使用。
// 与过去相比补齐了上游能力：L1 资产优化（HTML/SVG/JSON 压缩、图片）、加载策略、
// 首屏分卷/内嵌、增量基准、多页入口、TPK 分组装配；收费层不存在（fee-off.mjs 恒返回 0）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pack as upstreamPack } from './upstream/pack.mjs';

const PRESET_MAP = { default: 'balanced', fast: 'fast', balanced: 'balanced', max: 'max' };

export function sha256Hex(bytes) {
  return '0x' + crypto.createHash('sha256').update(bytes).digest('hex');
}

function contentTypeFor(p) {
  if (/\.html?$/i.test(p)) return 'text/html; charset=utf-8';
  if (/\.js$/i.test(p)) return 'text/javascript; charset=utf-8';
  if (p.endsWith('.tpk') || p.endsWith('.tpkpart') || /\.bin$/) return 'application/octet-stream';
  return 'application/octet-stream';
}

/**
 * 打包站点（上游完整管线）。
 * @param {string} siteDir
 * @param {string} outDir
 * @param {{prune?:boolean, forcePrune?:boolean, keep?:string[], preset?:string,
 *   strategy?:'auto'|'speed'|'gas', single?:boolean, base?:object, title?:string,
 *   quiet?:boolean, log?:(s:string)=>void}} opts
 * @returns {Promise<{manifest:object, outDir:string}>}
 */
export async function packSite(siteDir, outDir, opts = {}) {
  const log = opts.quiet ? () => {} : (opts.log || ((line) => process.stderr.write(line + '\n')));
  const site = path.resolve(siteDir);
  const out = path.resolve(outDir);
  const preset = PRESET_MAP[opts.preset || 'default'] || 'balanced';
  const prune = opts.prune === false ? false : (opts.forcePrune ? 'force' : true);

  const { outputs, report } = await upstreamPack(site, out, {
    preset,
    prune,
    keep: opts.keep || [],
    strategy: opts.strategy || 'auto',
    single: Boolean(opts.single),
    base: opts.base ?? null,
    // 显式增量：不按过期比例压实，只把变化的文件打成增量卷（与上游 mode='incremental' 一致）
    staleRatio: opts.mode === 'incremental' ? Infinity : undefined,
    title: opts.title,
    lazy: opts.lazy,
    costRatio: opts.costRatio,
    minifyLoader: opts.minifyLoader,
    gzipLevel: opts.gzipLevel,
    lossyImageAsWebp: opts.lossyImageAsWebp,
    pages: opts.pages,
  });

  // 只收录真正要上链的文件：增量沿用、目录里没有字节的旧卷（keep）不上传。
  const uploads = outputs.filter((o) => !o.keep && o.bytes);
  const outputsForManifest = uploads.map((o) => ({
    path: o.path,
    file: o.path,
    size: o.bytes.length,
    sha256: sha256Hex(o.bytes),
    contentType: o.contentType || contentTypeFor(o.path),
    group: o.group || 'archive',
  }));

  const packedBytes = outputsForManifest.reduce((sum, o) => sum + o.size, 0);
  const prunedFiles = (report.pruned?.files || []).map((p) => ({ path: p }));

  const manifest = {
    format: 'tapepack-cli-pack',
    formatVersion: 1,
    engine: 'tapepack-core-0.2.4 (fee removed)',
    createdAt: new Date().toISOString(),
    sourceDir: site,
    rootName: path.basename(site),
    preset,
    strategy: report.layout?.strategy?.mode || opts.strategy || 'auto',
    single: Boolean(opts.single),
    prune: prune !== false,
    forcePrune: Boolean(opts.forcePrune),
    keep: opts.keep || [],
    sourceFiles: report.input?.files ?? 0,
    rawBytes: report.input?.bytes ?? 0,
    optimizedBytes: report.afterOptimize?.bytes ?? 0,
    packedBytes,
    keptFiles: report.afterOptimize?.files ?? 0,
    pruned: prunedFiles,
    prunedBytes: report.pruned?.bytes ?? 0,
    pruneSuspect: report.pruned?.suspect ?? null,
    splits: report.splits || [],
    volumes: (report.layout?.volumes || []).map((v) => [v.path, v.lazy ? (v.gzip ? 3 : 2) : v.gzip ? 1 : 0]),
    outputs: outputsForManifest,
    report,
  };

  fs.writeFileSync(path.join(out, 'tapepack-pack.json'), JSON.stringify(manifest, null, 2) + '\n');

  log(`打包完成：${manifest.sourceFiles} 个源文件 / ${manifest.rawBytes} 字节 → ${outputsForManifest.length} 个上链文件 / ${packedBytes} 字节`);
  log(`优化后：${manifest.optimizedBytes} 字节；裁剪 ${prunedFiles.length} 个文件 / ${manifest.prunedBytes} 字节`);
  log(`产物：${path.join(out, 'tapepack-pack.json')}`);
  return { manifest, outDir: out };
}

export function loadPack(packDir) {
  const file = path.join(packDir, 'tapepack-pack.json');
  if (!fs.existsSync(file)) throw new Error('不是 TapePack 产物目录：缺少 tapepack-pack.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (manifest.format !== 'tapepack-cli-pack') throw new Error('不支持的产物格式：' + manifest.format);
  const outputs = manifest.outputs.map((output) => {
    const bytes = new Uint8Array(fs.readFileSync(path.join(packDir, output.file)));
    if (bytes.length !== output.size) throw new Error(`产物大小不一致：${output.path}`);
    const sha = sha256Hex(bytes);
    if (output.sha256 && sha.toLowerCase() !== output.sha256.toLowerCase()) throw new Error(`产物 SHA 不一致：${output.path}`);
    return { ...output, bytes };
  });
  return { manifest, outputs, packDir };
}
