#!/usr/bin/env node
// 构建 TapeForge 单文件 CLI。
//
// 用法：
//   node build-binary.mjs
//   node build-binary.mjs --target node22-macos-arm64
//   node build-binary.mjs --out ./dist/tapeforge
//
// 说明：
// - ethers 打进二进制；solc 不打进去（保持可选，避免 100MB+）。
// - onchainos 是外部钱包程序，仍然外置。
// - loader-template.html 作为 pkg asset 嵌入。
// - 构建过程在 dist/.build 临时目录完成，不污染技能目录。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const CLI_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(CLI_DIR, 'dist');
const BUILD_DIR = path.join(DIST_DIR, '.build');

function parseArgs(argv) {
  const opts = { target: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target' || arg === '-t') opts.target = argv[++i];
    else if (arg === '--out' || arg === '-o') opts.out = argv[++i];
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

function defaultTarget() {
  if (process.platform === 'darwin') {
    return process.arch === 'arm64' ? 'node22-macos-arm64' : 'node22-macos-x64';
  }
  if (process.platform === 'win32') {
    return process.arch === 'arm64' ? 'node22-win-arm64' : 'node22-win-x64';
  }
  if (process.platform === 'linux') {
    return process.arch === 'arm64' ? 'node22-linux-arm64' : 'node22-linux-x64';
  }
  throw new Error(`暂不支持当前平台：${process.platform}/${process.arch}`);
}

function run(cmd, args, cwd) {
  // Windows 的 npm/npx 是 .cmd，execFileSync 直接调用会 EINVAL，需走 shell。
  execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
}

function copyIntoBuild() {
  const entries = ['cli.mjs', 'bootstrap.mjs', 'lib', 'vendor', 'package.json', 'package-lock.json'];
  for (const name of entries) {
    const src = path.join(CLI_DIR, name);
    const dst = path.join(BUILD_DIR, name);
    if (!fs.existsSync(src)) throw new Error(`缺少构建文件：${src}`);
    fs.cpSync(src, dst, { recursive: true });
  }
}

function addPkgConfig(target) {
  const manifestPath = path.join(BUILD_DIR, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.pkg = {
    assets: ['lib/upstream/loader-template.html', 'lib/upstream/auth-page.html'],
    targets: [target],
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node build-binary.mjs [--target node22-macos-arm64] [--out ./dist/tapeforge]');
    return;
  }
  const target = opts.target || defaultTarget();
  const outFile = path.resolve(opts.out || path.join(DIST_DIR, process.platform === 'win32' ? 'tapeforge.exe' : 'tapeforge'));

  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.rmSync(BUILD_DIR, { recursive: true, force: true });
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  copyIntoBuild();
  fs.mkdirSync(path.join(BUILD_DIR, 'build'), { recursive: true });
  fs.writeFileSync(
    path.join(BUILD_DIR, 'build', 'bundled-flag.cjs'),
    'globalThis.__TAPEFORGE_BUNDLED__ = true;\n',
  );

  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';

  console.log(`[1/3] 安装构建依赖（仅 ethers，跳过 solc）`);
  run(npm, ['ci', '--omit=optional', '--no-audit', '--no-fund'], BUILD_DIR);

  console.log(`[2/3] 打包 CLI 为 CJS（目标 ${target}）`);
  run(npx, [
    '--yes', 'esbuild', 'cli.mjs',
    '--bundle',
    '--platform=node',
    '--format=cjs',
    '--target=node22',
    '--outfile=build/cli.cjs',
    '--external:solc',
    '--inject:build/bundled-flag.cjs',
  ], BUILD_DIR);

  addPkgConfig(target);
  console.log(`[3/3] 生成单文件二进制：${outFile}`);
  run(npx, [
    '--yes', '@yao-pkg/pkg', 'build/cli.cjs',
    '--config', 'package.json',
    '--target', target,
    '--output', outFile,
  ], BUILD_DIR);

  const stat = fs.statSync(outFile);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(outFile)).digest('hex');
  console.log(`完成：${outFile}`);
  console.log(`大小：${(stat.size / 1024 / 1024).toFixed(1)} MB`);
  console.log(`sha256：${sha}`);
  console.log('注意：solc 未打入；合约编译请用项目自己的 Hardhat/Foundry，或使用完整版 CLI。');
  console.log('注意：onchainos 仍需单独安装；--key 模式不依赖 onchainos。');
}

try {
  main();
} catch (err) {
  console.error(`构建失败：${err.message}`);
  process.exit(1);
}
