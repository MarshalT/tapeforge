// TapePack 命令行打包：使用 @tapepack/core 的装配、引用裁剪与 loader 模板。
// 产物：<out>/tapepack-pack.json + <out>/files/*.bin（不生成 HTML 站点，只生成上链字节）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  BOOT_PATH,
  buildOutputs,
  renderBootJs,
  renderEntries,
  splitBigFiles,
} from '../vendor/tapepack/vendor/assemble.mjs';
import { pruneUnreferenced } from '../vendor/tapepack/vendor/prune.mjs';

const MAX_FILES = 5000;
const MAX_TOTAL = 64 * 1024 * 1024;
const TEMPLATE = (() => {
  // pkg / CJS bundle：模板随二进制打进 snapshot，按 __dirname 找。
  if (typeof __dirname !== 'undefined') {
    return path.join(__dirname, '..', 'vendor', 'tapepack', 'assets', 'loader-template.html');
  }
  try {
    return fileURLToPath(new URL('../vendor/tapepack/assets/loader-template.html', import.meta.url));
  } catch {
    // CJS bundle 里 import.meta 可能为空；pkg 模式走 __dirname。
    return '';
  }
})();
const SKIP_DIRS = new Set(['node_modules', '__MACOSX']);
const SKIP_FILES = new Set(['.DS_Store']);

function shouldSkipName(name, isDir = false) {
  if (!name || name.startsWith('.')) return true;
  if (SKIP_FILES.has(name)) return true;
  if (isDir && SKIP_DIRS.has(name)) return true;
  return false;
}

function loadLoaderTemplate() {
  return fs.readFileSync(TEMPLATE, 'utf8');
}

function readDirFiles(root) {
  const out = [];
  const walk = (rel) => {
    for (const name of fs.readdirSync(path.join(root, rel)).sort()) {
      const local = path.join(root, rel, name);
      const st = fs.statSync(local);
      if (st.isDirectory()) {
        if (!shouldSkipName(name, true)) walk(rel ? rel + '/' + name : name);
        continue;
      }
      if (shouldSkipName(name)) continue;
      const relPath = rel ? rel + '/' + name : name;
      out.push({ path: relPath, bytes: new Uint8Array(fs.readFileSync(local)) });
    }
  };
  walk('');
  return out;
}

export function readSite(siteDir) {
  if (!fs.existsSync(siteDir)) throw new Error('站点目录不存在：' + siteDir);
  if (!fs.statSync(siteDir).isDirectory()) throw new Error('不是目录：' + siteDir);
  const files = readDirFiles(siteDir);
  if (!files.length) throw new Error('目录里没有文件：' + siteDir);
  if (!files.some((f) => /^(index\.html|index\.htm)$/i.test(f.path))) {
    throw new Error('站点根目录必须包含 index.html 或 index.htm');
  }
  const total = files.reduce((sum, f) => sum + f.bytes.length, 0);
  if (files.length > MAX_FILES) throw new Error(`文件数超过 ${MAX_FILES} 个限制`);
  if (total > MAX_TOTAL) throw new Error('站点总大小超过 64 MB 限制');
  return { files, total, rootName: path.basename(path.resolve(siteDir)) };
}

export function gzip(bytes) {
  return gzipSync(bytes, { level: 9 });
}

export function contentTypeFor(filePath) {
  const ext = filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase();
  const map = {
    html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
    css: 'text/css; charset=utf-8', js: 'application/javascript; charset=utf-8',
    mjs: 'application/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
    svg: 'image/svg+xml', txt: 'text/plain; charset=utf-8', xml: 'application/xml',
    webmanifest: 'application/manifest+json', map: 'application/json', csv: 'text/csv; charset=utf-8',
    wasm: 'application/wasm', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf',
  };
  return map[ext] || 'application/octet-stream';
}

export function budgetFor(preset = 'default') {
  if (preset === 'fast') return { text: 3_000_000, stored: 3_000_000 };
  if (preset === 'max') return { text: 24_000_000, stored: 6_000_000 };
  return { text: 9_000_000, stored: 8_000_000 };
}

export function sha256Hex(bytes) {
  return '0x' + crypto.createHash('sha256').update(bytes).digest('hex');
}

function sortFiles(files) {
  return files.slice().sort((a, b) => {
    if (a.path === 'index.html') return -1;
    if (b.path === 'index.html') return 1;
    return a.path.localeCompare(b.path);
  });
}

/**
 * 打包站点。
 * @param {string} siteDir
 * @param {string} outDir
 * @param {{prune?:boolean, forcePrune?:boolean, keep?:string[], preset?:string, quiet?:boolean, log?:(s:string)=>void}} opts
 */
export async function packSite(siteDir, outDir, opts = {}) {
  const log = opts.quiet ? () => {} : (opts.log || ((line) => process.stderr.write(line + '\n')));
  const source = readSite(siteDir);
  let files = sortFiles(source.files);
  const rawBytes = source.total;
  const pruneOn = opts.prune !== false;
  let pruned = [];
  let pruneSuspect = null;
  let applied = files;

  if (pruneOn) {
    const keepPaths = opts.keep || [];
    const baseline = pruneUnreferenced(files, { gunzip: gunzipSync });
    log(`引用裁剪：候选剔除 ${baseline.dropped.length} 个 / ${baseline.droppedBytes} 字节`);
    const result = pruneUnreferenced(files, { gunzip: gunzipSync, keepPaths });
    if (result.suspect && !opts.forcePrune) {
      pruneSuspect = { count: result.dropped.length, bytes: result.droppedBytes };
      log(`⚠ 可疑：被剔除的运行时资源超过整站一半且不少于 8 个，已保留全部。确认可用 --force-prune 强制。`);
    } else {
      applied = result.kept;
      pruned = result.dropped;
    }
    if (applied.length && !applied.some((f) => /^(index\.html|index\.htm)$/i.test(f.path))) {
      log('⚠ 裁剪后没有 index.html，回退为整目录打包');
      applied = files;
      pruned = [];
    }
  }

  const keptFiles = sortFiles(applied);
  const split = splitBigFiles(keptFiles, 7_800_000);
  // Git 在 Windows 上可能把模板 checkout 成 CRLF；loader 模板里的
  // `<script type="tpk/boot">\n` 正则按 LF 匹配，先统一换行避免跨平台打包失败。
  const template = loadLoaderTemplate().replace(/\r\n/g, '\n');
  const boot = renderBootJs(template, keptFiles, { lazy: false });
  const withBoot = [{ path: BOOT_PATH, bytes: new TextEncoder().encode(boot) }, ...split.files];
  const budgets = budgetFor(opts.preset);
  const { outputs: volumes, groups } = await buildOutputs(withBoot, {
    gzip,
    lazy: false,
    textBudget: budgets.text,
    storedBudget: budgets.stored,
  });
  const entries = await renderEntries(template, keptFiles, groups, { title: source.rootName });
  const outputs = [
    ...entries.map((entry) => ({
      path: entry.path,
      bytes: new TextEncoder().encode(entry.text),
      group: 'entry',
      contentType: contentTypeFor(entry.path),
    })),
    ...volumes.map((volume) => ({
      ...volume,
      contentType: 'application/octet-stream',
    })),
  ];

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, 'files'), { recursive: true });

  const manifestOutputs = [];
  let packedBytes = 0;
  outputs.forEach((output, index) => {
    const name = String(index + 1).padStart(4, '0') + '.bin';
    const rel = 'files/' + name;
    fs.writeFileSync(path.join(outDir, rel), output.bytes);
    const sha = sha256Hex(output.bytes);
    packedBytes += output.bytes.length;
    manifestOutputs.push({
      path: output.path,
      file: rel,
      size: output.bytes.length,
      sha256: sha,
      contentType: output.contentType,
      group: output.group,
    });
  });

  const manifest = {
    format: 'tapepack-cli-pack',
    formatVersion: 1,
    createdAt: new Date().toISOString(),
    sourceDir: path.resolve(siteDir),
    rootName: source.rootName,
    preset: opts.preset || 'default',
    prune: pruneOn,
    forcePrune: Boolean(opts.forcePrune),
    keep: opts.keep || [],
    sourceFiles: files.length,
    rawBytes,
    packedBytes,
    keptFiles: keptFiles.length,
    pruned: pruned.map((f) => ({ path: f.path, bytes: f.bytes })),
    prunedBytes: pruned.reduce((sum, f) => sum + f.bytes, 0),
    pruneSuspect,
    splits: split.splits,
    volumes: groups,
    outputs: manifestOutputs,
  };
  fs.writeFileSync(path.join(outDir, 'tapepack-pack.json'), JSON.stringify(manifest, null, 2) + '\n');

  log(`打包完成：${files.length} 个源文件 / ${rawBytes} 字节 → ${outputs.length} 个上链文件 / ${packedBytes} 字节`);
  log(`裁剪：${pruned.length} 个文件，${manifest.prunedBytes} 字节；保留 ${keptFiles.length} 个文件`);
  log(`产物：${path.join(outDir, 'tapepack-pack.json')}`);
  return { manifest, outDir };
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
