#!/usr/bin/env node
// TapeForge 环境自检 / 首次安装入口。
// 只使用 Node 内置模块，不 import ethers，因此可以在依赖缺失时先运行。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const BUNDLED = typeof __TAPEFORGE_BUNDLED__ !== 'undefined'
  ? __TAPEFORGE_BUNDLED__
  : process.env.TAPEFORGE_BUNDLED === '1';
const CLI_DIR = BUNDLED
  ? path.dirname(process.execPath)
  : path.dirname(fileURLToPath(import.meta.url));
const REQUIRE = BUNDLED ? null : createRequire(import.meta.url);
const DEFAULT_RPC = 'https://rpc.xlayer.tech';
const REQUIRED_NODE_MAJOR = 20;

const CORE_DEPS = [{ name: 'ethers', label: 'ethers' }, { name: 'esbuild', label: 'esbuild' }];
const OPTIONAL_DEPS = [{ name: 'solc', label: 'solc' }];

function argParser(argv) {
  const opts = { keep: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') break;
    if (!token.startsWith('--')) continue;
    const body = token.slice(2);
    const eq = body.indexOf('=');
    const name = eq >= 0 ? body.slice(0, eq) : body;
    const inline = eq >= 0 ? body.slice(eq + 1) : null;
    if (name === 'with-contract' || name === 'no-rpc' || name === 'fix' || name === 'ensure' || name === 'json' || name === 'quiet' || name === 'help') {
      opts[name] = inline == null ? true : inline !== 'false';
      continue;
    }
    if (name === 'rpc') {
      opts.rpc = inline ?? argv[++i] ?? '';
      continue;
    }
    throw new Error(`未知参数：--${name}`);
  }
  return opts;
}

function npmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    timeout: options.timeout || 15_000,
    // Windows 上 npm/npx 是 .cmd，spawnSync 直接调用会 EINVAL。
    shell: process.platform === 'win32',
    ...options,
  });
}

function packageVersion(name) {
  if (BUNDLED) return name === 'ethers' ? 'bundled' : '';
  const direct = path.join(CLI_DIR, 'node_modules', name, 'package.json');
  try {
    return JSON.parse(fs.readFileSync(direct, 'utf8')).version || '';
  } catch {
    // npm 可能把依赖提升到上层 node_modules；继续按 Node 的解析规则查找。
  }
  if (!REQUIRE) return '';
  try {
    let dir = path.dirname(REQUIRE.resolve(name));
    while (dir && dir !== path.dirname(dir)) {
      const manifest = path.join(dir, 'package.json');
      if (fs.existsSync(manifest)) {
        const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        if (pkg.name === name) return pkg.version || '';
      }
      dir = path.dirname(dir);
    }
  } catch {
    // 未安装时 resolve 会抛错，按未安装处理。
  }
  return '';
}

function checkNode() {
  const version = process.versions.node || '';
  const major = Number(version.split('.')[0]);
  return {
    version,
    major,
    required: `>=${REQUIRED_NODE_MAJOR}`,
    ok: Number.isInteger(major) && major >= REQUIRED_NODE_MAJOR,
  };
}

function checkNpm() {
  const result = run(npmCommand(), ['--version'], { timeout: 10_000 });
  const version = String(result.stdout || '').trim();
  return {
    version: version || '',
    ok: result.status === 0 && Boolean(version),
    error: result.status === 0 ? '' : String(result.stderr || result.error?.message || '').trim(),
  };
}

function checkDep(name, optional = false) {
  const version = packageVersion(name);
  return {
    name,
    version: version || null,
    ok: Boolean(version),
    optional,
  };
}

function executableName() {
  return process.platform === 'win32' ? 'onchainos.exe' : 'onchainos';
}

function findExecutable(name) {
  const candidates = [];
  if (process.env.ONCHAINOS_BIN) candidates.push(process.env.ONCHAINOS_BIN);
  candidates.push(path.join(os.homedir(), '.local', 'bin', name));
  candidates.push(path.join(os.homedir(), 'bin', name));
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  const which = process.platform === 'win32' ? 'where' : 'which';
  const result = run(which, [name], { timeout: 10_000 });
  const first = String(result.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
  return first || '';
}

function checkOnchainos() {
  const bin = findExecutable(executableName());
  if (!bin) {
    return { found: false, path: '', version: '', optional: true, ok: true };
  }
  const result = run(bin, ['--version'], { timeout: 10_000 });
  const text = String(result.stdout || result.stderr || '').trim();
  const match = text.match(/(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/);
  return {
    found: true,
    path: bin,
    version: match ? match[1] : text.split(/\r?\n/)[0] || '',
    optional: true,
    ok: true,
    error: result.status === 0 ? '' : text.slice(0, 200),
  };
}

function configDir() {
  if (process.env.TAPEFORGE_CONFIG_DIR) return path.resolve(process.env.TAPEFORGE_CONFIG_DIR);
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'tapeforge');
  }
  return path.join(os.homedir(), '.config', 'tapeforge');
}

function writableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return { path: dir, writable: true, error: '' };
  } catch (error) {
    return { path: dir, writable: false, error: error.message || String(error) };
  }
}

async function checkRpc(url) {
  const started = Date.now();
  if (typeof fetch !== 'function') {
    return { url, ok: false, chainId: null, latencyMs: 0, error: '当前 Node 没有 fetch，请升级到 Node 20+' };
  }
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const json = await response.json();
    if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
    const chainId = Number(BigInt(json.result));
    return { url, ok: chainId === 196, chainId, latencyMs: Date.now() - started, error: chainId === 196 ? '' : `chainId 不是 196：${chainId}` };
  } catch (error) {
    return { url, ok: false, chainId: null, latencyMs: Date.now() - started, error: error.message || String(error) };
  }
}

async function checkEnvironment({ checkRpc: shouldCheckRpc = true, rpcUrl = DEFAULT_RPC } = {}) {
  const node = checkNode();
  const npm = checkNpm();
  const deps = {
    ethers: checkDep('ethers'),
    esbuild: checkDep('esbuild'),
    solc: checkDep('solc', true),
  };
  const agent = { onchainos: checkOnchainos() };
  const paths = {
    cliDir: writableDir(CLI_DIR),
    configDir: writableDir(configDir()),
  };
  const rpc = shouldCheckRpc && node.ok ? await checkRpc(rpcUrl) : { url: rpcUrl, ok: false, skipped: true, error: '' };

  const warnings = [];
  if (!deps.solc.ok) warnings.push(BUNDLED
    ? '单文件二进制不含 solc：合约编译请用项目自己的 Hardhat/Foundry，或使用完整版 CLI'
    : 'solc 未安装：仅 contract compile 需要，可运行 tapeforge setup --with-contract');
  if (!agent.onchainos.found) warnings.push('onchainos 未安装：只有 --agent 签名需要，可改用 --key，或安装 OnchainOS 后重试');
  if (!rpc.ok && !rpc.skipped) warnings.push(`RPC 不可用：${rpc.error}`);
  if (!paths.cliDir.writable) warnings.push(`CLI 目录不可写：${paths.cliDir.path}`);
  if (!paths.configDir.writable) warnings.push(`配置目录不可写：${paths.configDir.path}`);

  const actions = [];
  if (!node.ok) actions.push('安装 Node.js 20+，再重新运行');
  if (node.ok && !npm.ok) actions.push('修复 npm 后重新运行');
  if (node.ok && !deps.ethers.ok) actions.push('运行 tapeforge setup（自动安装 ethers / esbuild）');
  if (node.ok && !deps.esbuild.ok) actions.push('运行 tapeforge setup（自动安装 esbuild，打包压缩需要）');
  if (!deps.solc.ok) actions.push(BUNDLED
    ? '合约编译请用项目自己的 Hardhat/Foundry，或使用完整版 CLI'
    : '需要合约编译时运行 tapeforge setup --with-contract');

  const ok = node.ok && npm.ok && deps.ethers.ok && deps.esbuild.ok;
  return {
    ok,
    coreReady: ok,
    checkedAt: new Date().toISOString(),
    node,
    npm,
    deps,
    agent,
    rpc,
    paths,
    warnings,
    actions,
  };
}

function ensureDeps({ withContract = false, quiet = false } = {}) {
  if (BUNDLED) {
    // 单文件二进制已经把 ethers 打进快照，不能再 npm install 到快照里。
    return { attempted: false, installed: [], skipped: withContract ? ['solc'] : [] };
  }
  const missing = [];
  for (const dep of CORE_DEPS) if (!packageVersion(dep.name)) missing.push(dep.name);
  if (withContract) for (const dep of OPTIONAL_DEPS) if (!packageVersion(dep.name)) missing.push(dep.name);
  if (!missing.length) return { attempted: false, installed: [], skipped: [] };

  const node = checkNode();
  if (!node.ok) throw new Error(`需要 Node.js >=${REQUIRED_NODE_MAJOR}，当前是 ${node.version || '未知'}`);
  const npm = checkNpm();
  if (!npm.ok) throw new Error('npm 不可用，请先修复 npm');

  const cli = writableDir(CLI_DIR);
  if (!cli.writable) {
    throw new Error(`CLI 目录不可写：${CLI_DIR}。请把技能复制到可写目录，或改用 npm 全局安装。`);
  }

  const args = ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'];
  if (!withContract) args.push('--omit=optional');
  if (quiet) args.push('--loglevel=error');

  if (!quiet) {
    process.stderr.write(`首次运行：安装${withContract ? '核心依赖和合约编译依赖' : '核心依赖'}（${missing.join(', ')}）…\n`);
  }
  const result = spawnSync(npmCommand(), args, {
    cwd: CLI_DIR,
    stdio: quiet ? ['ignore', 'ignore', 'inherit'] : ['ignore', 'pipe', 'pipe'],
    timeout: 180_000,
    env: { ...process.env, npm_config_loglevel: quiet ? 'error' : 'notice' },
  });
  if (!quiet && result.stdout) process.stderr.write(result.stdout);
  if (!quiet && result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw new Error(`依赖安装失败：${result.error.message}`);
  if (result.status !== 0) throw new Error(`依赖安装失败（npm exit ${result.status}）`);
  return { attempted: true, installed: missing, skipped: [] };
}

export function formatDoctor(result) {
  const line = (label, value, status) => `${label.padEnd(10)} ${value}${status ? `  ${status}` : ''}`;
  const lines = [];
  lines.push('TapeForge 环境自检');
  lines.push(line('Node', result.node.version || '未找到', result.node.ok ? 'OK' : `需要 ${result.node.required}`));
  lines.push(line('npm', result.npm.version || '未找到', result.npm.ok ? 'OK' : '不可用'));
  lines.push(line('ethers', result.deps.ethers.version || '未安装', result.deps.ethers.ok ? 'OK' : '核心依赖缺失'));
  lines.push(line('esbuild', result.deps.esbuild.version || '未安装', result.deps.esbuild.ok ? 'OK' : '核心依赖缺失'));
  lines.push(line('solc', result.deps.solc.version || '未安装', result.deps.solc.ok ? 'OK' : '可选'));
  lines.push(line('onchainos', result.agent.onchainos.found ? `${result.agent.onchainos.version} ${result.agent.onchainos.path}` : '未安装', result.agent.onchainos.found ? 'OK' : '可选，仅 --agent 需要'));
  if (result.rpc.skipped) lines.push(line('RPC', result.rpc.url, '跳过'));
  else lines.push(line('RPC', result.rpc.ok ? `${result.rpc.url} (chainId ${result.rpc.chainId}, ${result.rpc.latencyMs}ms)` : `${result.rpc.url}  ${result.rpc.error}`, result.rpc.ok ? 'OK' : '警告'));
  lines.push(line('CLI 目录', result.paths.cliDir.path, result.paths.cliDir.writable ? '可写' : '不可写'));
  lines.push(line('配置目录', result.paths.configDir.path, result.paths.configDir.writable ? '可写' : '不可写'));
  lines.push('');
  lines.push(result.ok ? '结论：核心可用。' : '结论：核心不可用，请先处理下面的问题。');
  for (const warning of result.warnings) lines.push(`警告：${warning}`);
  if (result.actions.length) {
    lines.push('下一步：');
    for (const action of result.actions) lines.push(`  - ${action}`);
  }
  return lines.join('\n');
}

export async function runDoctor(options = {}) {
  const {
    fix = false,
    withContract = false,
    checkRpc = true,
    rpcUrl = DEFAULT_RPC,
    quiet = false,
  } = options;

  let install = null;
  if (fix) install = ensureDeps({ withContract, quiet });
  const result = await checkEnvironment({ checkRpc, rpcUrl });
  if (install) result.install = install;
  return result;
}

async function main() {
  const opts = argParser(process.argv.slice(2));
  if (opts.help) {
    console.log(`TapeForge 环境自检

用法：
  node bootstrap.mjs [--fix] [--with-contract] [--no-rpc] [--json] [--quiet]
  node bootstrap.mjs --ensure --quiet   # 包装脚本用：缺核心依赖时自动安装

说明：
  --fix             缺 ethers 时自动 npm install；不会安装 Node 或 onchainos
  --with-contract   同时安装可选 solc（合约编译用）
  --no-rpc          跳过 RPC 连通性检查
  --json            输出 JSON
  --quiet           安装和检查过程静音
`);
    return;
  }
  const result = await runDoctor({
    fix: Boolean(opts.fix || opts.ensure),
    withContract: Boolean(opts['with-contract']),
    checkRpc: opts['no-rpc'] ? false : true,
    rpcUrl: opts.rpc || DEFAULT_RPC,
    quiet: Boolean(opts.quiet),
  });
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (!opts.quiet) {
    console.log(formatDoctor(result));
  }
  if (!result.ok) process.exitCode = 2;
}

if (!BUNDLED && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('错误：' + (process.env.TAPEPACK_DEBUG ? error.stack : error.message || String(error)));
    process.exit(1);
  });
}
