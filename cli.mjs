#!/usr/bin/env node
// TapeForge CLI：把站点压成 TapePack 档案 → 生成部署计划 → 用本地私钥或 OnchainOS Agent 钱包发布到 X Layer。
// 不沿用原站服务费。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { Contract, formatEther, getAddress, Interface, JsonRpcProvider, Wallet } from 'ethers';
import { packSite, loadPack } from './lib/pack.mjs';
import { fetchChainBase } from './lib/base.mjs';
import { readSite } from './lib/upstream/pack.mjs';
import { compareChains } from './lib/upstream/estimate.mjs';
import { inspectSite, diffSite } from './lib/upstream/chain-read.mjs';
import { listSites } from './lib/upstream/deploy-run.mjs';
import { createBoard } from './lib/board.mjs';
import { normalizeChain, scanOwnedCircuits } from './lib/circuits.mjs';
import { compileContract, deployContract, callContract, DEFAULT_CREATE2_FACTORY } from './lib/contract.mjs';
import { checkDomainDns, dnsRecords, DOMAIN_IFACE, formatDomainRow, normalizeDomain, readDomainState, scanDomainBindings } from './lib/domain.mjs';
import { formatDoctor, runDoctor } from './bootstrap.mjs';
import {
  CHAIN,
  agentWalletAddress,
  buildPlan,
  chunkLimitLabel,
  chooseRpc,
  parseSiteName,
  planHash,
  readExisting,
  readFileInfo,
  resolveSite,
  rpcAt,
  sendPlan,
  sendPlanWithAgent,
  sha256Hex,
  shortAddress,
} from './lib/chain.mjs';

const BOOL_FLAGS = new Set([
  'no-prune', 'force-prune', 'no-fallback', 'cleanup', 'dry-run', 'yes',
  'json', 'quiet', 'help', 'no-resume', 'agent', 'create2', 'no-cache',
  'fix', 'with-contract', 'no-rpc', 'incremental', 'full', 'fresh', 'read',
  'refresh',
]);
const VALUE_FLAGS = new Set(['site', 'out', 'key', 'rpc', 'preset', 'gas-price', 'chunk-size', 'keep', 'address', 'progress', 'processor', 'cpu', 'token', 'state', 'months', 'artifact', 'contract', 'framework', 'sol', 'constructor-args', 'value', 'salt', 'factory', 'chain', 'owner', 'container', 'fn', 'args', 'abi', 'domain', 'from-block']);

// 单文件二进制里用实际 exe 名，源码/包装脚本模式统一用 tapeforge。
const BUNDLED = typeof __TAPEFORGE_BUNDLED__ !== 'undefined'
  ? __TAPEFORGE_BUNDLED__
  : process.env.TAPEFORGE_BUNDLED === '1';
const PROG = BUNDLED ? path.basename(process.execPath) : 'tapeforge';

function usage() {
  console.log(`TapeForge CLI（X Layer）

提示：下面的 ${PROG} 就是当前可执行文件的文件名；Windows 下直接运行 .\\${PROG}。

环境自检 / 首次安装：
  ${PROG} doctor [--json] [--fix] [--with-contract] [--no-rpc]
  ${PROG} setup [--with-contract]
  说明：第一次运行会检查 Node、npm、ethers；缺核心依赖时用 setup 自动 npm install。
        solc 和 onchainos 是可选依赖，只在 contract compile 或 --agent 时需要。

压缩：
  ${PROG} pack <站点目录> [--out <产物目录>] [--no-prune] [--keep <路径>] [--force-prune]
  ${PROG} pack <站点目录> --site 275.2.265 --incremental   # 以链上现有档案为基准，只产出变化卷
  ${PROG} pack <站点目录> --json

建电路板（没有容器时）：
  ${PROG} board --agent [--processor 0] [--state .tapepack-board.json] [--yes]
  ${PROG} board --key env:TAPEPACK_PRIVATE_KEY --processor 0 [--dry-run]
  说明：默认自动在所有还有晶体管供应的已有处理器中，选 mint 总价（mintPrice+protocolFee）最低的；只比较 OKB 计价，BEM 计价不参与自动比价；也可用 --processor 指定序号或 --cpu 指定地址；
        依次 mint 晶体管 → tapeout 流片 → open ERC-6551 容器；
        成功后输出站点名（如 123.2.0）和容器地址，再用 publish/deploy 发布。
        已有电路 NFT 时可加 --token <id> 只补 open；已有容器时不需要 board。

查看计划（不发送交易）：
  ${PROG} plan <产物目录> --site 1.2.344 [--rpc <url>] [--cleanup]

估算链上费用（只读，三链对比）：
  ${PROG} estimate <站点目录|产物目录> [--json]
  说明：逐链给出写入字节、笔数、Gas 与 L1 数据费折算的原生币与美元；不含服务费。

盘点链上站点（只读）：
  ${PROG} inspect <站点名|容器地址> [--fresh] [--json]
  说明：列出链上文件、字节、分片数、SHA、更新时间，以及整站重写一遍的 gas 估算。

差异预演（只读，不发交易）：
  ${PROG} diff <产物目录|站点目录> --site 275.2.265 [--json]
  说明：逐文件对比本地与链上，列出 same/changed/added/removed 与要发的 putFile/appendChunk/removeFile；
        .well-known 等点目录链上文件单独保留，不计删除。

按钱包查持有的站点（只读）：
  ${PROG} sites <钱包地址> [--chain bnb,xlayer,base] [--json]
  ${PROG} sites --agent [--chain xlayer]
  说明：不记得站点名时按地址反查；首次约 40 秒（遍历各链处理器），之后走缓存。

扫描当前钱包持有的电路（只读）：
  ${PROG} circuits [--chain xlayer] [--agent | --address 0x...] [--no-cache] [--json]
  说明：遍历 factory 的全部 CPU，统计地址名下所有电路 NFT，并列出 tokenId / 站点 / 容器；
        不传 --address 且没有 --agent 时，尝试读取本机 Agent 钱包；当前只支持 X Layer；
        CPU 列表缓存在 ~/.tapepack/cpu-cache.json，默认只读 cpuCount 并增量追加新 CPU，--no-cache 强制全量刷新。

开通链上名字（让网关真正展示站点）：
  ${PROG} bind --site 27.2.2 --months 1 --agent [--yes]
  ${PROG} bind --site 27.2.2 --months 1 --key env:TAPEPACK_PRIVATE_KEY --dry-run
  说明：新容器 open 后还需要 DomainBinding.bind 激活；X Layer 当前 monthlyFee 为 0 时也应调用一次，
        value = months × monthlyFee，months 1–120。持有人才能调用。

自有域名（绑定到已有容器）：
  ${PROG} domain list --site 275.2.265 [--full] [--no-cache] [--json]
  ${PROG} domain check app.example.com --site 275.2.265
  ${PROG} domain bind app.example.com --site 275.2.265 --months 12 --dry-run
  ${PROG} domain bind app.example.com --site 275.2.265 --months 12 --agent --yes
  ${PROG} domain renew app.example.com --site 275.2.265 --months 12 --agent --yes
  ${PROG} domain unbind app.example.com --site 275.2.265 --agent --yes
  说明：共用 DomainBinding 合约；绑定只产生 gas。DNS 需加两条记录：
        TXT  _tapeout.<域名> = 容器地址；CNAME <域名> = xlayer-origin.hashport.org。
        根域名不能 CNAME（用子域名或 ALIAS/ANAME）；两条记录先保持「仅 DNS / 灰云」。
        绑定后网关接入并签发 HTTPS 通常几分钟；domain check 会同时查链上、TXT、CNAME 和响应头。

发布（不收费）：
  ${PROG} publish <产物目录> --site 1.2.344 --key env:TAPEPACK_PRIVATE_KEY [--yes]
  ${PROG} publish <产物目录> --site 1.2.344 --agent [--yes]
  ${PROG} publish <站点目录> --site 275.2.265 --incremental --agent [--dry-run]   # 源目录直接增量发布

一条命令压缩并发布：
  ${PROG} deploy <站点目录> --site 1.2.344 --key env:TAPEPACK_PRIVATE_KEY [--out <产物目录>] [--yes]
  ${PROG} deploy <站点目录> --site 1.2.344 --agent [--out <产物目录>] [--yes]

合约（编译 / 部署）：
  ${PROG} contract compile <项目目录> --contract MyToken [--framework auto|hardhat|foundry|solc] [--sol contracts/MyToken.sol] [--out artifact.json]
  ${PROG} contract deploy --artifact .tapepack/contracts/MyToken.json --key env:TAPEPACK_PRIVATE_KEY [--constructor-args '["0x..."]'] [--value 0] [--create2] [--dry-run]
  ${PROG} contract deploy --artifact .tapepack/contracts/MyToken.json --agent [--constructor-args '["0x..."]'] [--salt my-salt] [--yes]
  ${PROG} contract deploy --artifact .tapepack/contracts/MyToken.json --agent --owner wallet [--dry-run]
  ${PROG} contract deploy --artifact .tapepack/contracts/MyToken.json --agent --owner container --site 275.2.265 [--dry-run]
  ${PROG} contract call --abi .tapepack/contracts/MyToken.json --address 0x... --fn "balanceOf(address)" --args '["0x..."]' --read
  ${PROG} contract call --artifact .tapepack/contracts/MyToken.json --address 0x... --fn "setCap(uint256)" --args '[1000]' --agent --dry-run
  ${PROG} contract call --artifact .tapepack/contracts/MyToken.json --address 0x... --fn "setCap(uint256)" --args '[1000]' --agent --container 0x... [--yes]
  说明：--read 只做 eth_call，不发交易；带 --container 或 --site 自动包成容器 execute 并支付 EXEC_FEE，不带则钱包直调。
  说明：普通钱包默认标准 CREATE；--agent 默认走 CREATE2（Arachnid 工厂 0x4e59...），也可 --key ... --create2 手动走 CREATE2。
        编译会优先用项目自己的 Hardhat/Foundry；都没有时用内置 solc 0.8.39。安装指导见技能 references/contracts.md。
        --owner wallet 表示合约 owner 是签名钱包；--owner container 表示 owner 是站点容器（需 --site 或 --container）。
        注入 owner 要求构造函数第一个参数是 address；--constructor-args 从此只需给后面的参数。
        构造函数第一个参数是 address 时 --owner 必填：缺失直接报错，dry-run 也不会通过。
        owner 是容器时，部署钱包不是 owner，管理调用用 contract call --container/--site 包成 execute。
        未给 --owner 时保持原行为；CREATE2 部署若合约用 Ownable(msg.sender)，owner 会是工厂，请显式指定 owner。

通用参数：
  --rpc <url>        指定 X Layer RPC（默认自动切换官方节点）
  --gas-price <wei>  固定 gasPrice；缺省读 eth_gasPrice
  --chunk-size <bytes> 单笔 calldata 的分片大小；默认 macOS/Linux 24000，Windows 8000
  --agent            使用本机 OnchainOS Agent 钱包（免私钥、Gas Station 代付）
  --dry-run          只生成并估算计划，不发交易
  --json             最后输出一段 JSON 到 stdout（过程日志走 stderr）
  --quiet            不输出压缩过程日志
  --no-resume        忽略 deploy-progress.json，从头发送

私钥只从环境变量或文件读取：
  --key env:TAPEPACK_PRIVATE_KEY
  --key file:/绝对路径/private-key.txt
  --agent（和 --key 二选一）

退出码：0 成功，1 失败。`);
}

function parseArgs(argv) {
  const cmd = argv.shift();
  const opts = { keep: [] };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      const name = eq >= 0 ? body.slice(0, eq) : body;
      const value = eq >= 0 ? body.slice(eq + 1) : null;
      if (BOOL_FLAGS.has(name)) {
        if (value != null) throw new Error(`--${name} 不需要值`);
        opts[name] = true;
        continue;
      }
      if (!VALUE_FLAGS.has(name)) throw new Error('未知参数：--' + name);
      const next = value != null ? value : argv[++i];
      if (next == null) throw new Error(`--${name} 缺少值`);
      if (name === 'keep') opts.keep.push(next);
      else opts[name] = next;
      continue;
    }
    positional.push(token);
  }
  return { cmd, opts, positional };
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function log(...args) {
  console.error(...args);
}

function readKey(ref) {
  if (!ref) throw new Error('发布需要 --key env:<变量名> 或 --key file:<路径>');
  if (ref.startsWith('env:')) {
    const name = ref.slice(4);
    const value = process.env[name];
    if (!value) throw new Error(`环境变量 ${name} 没有值`);
    return value.trim();
  }
  if (ref.startsWith('file:')) {
    const file = ref.slice(5);
    if (!fs.existsSync(file)) throw new Error('私钥文件不存在：' + file);
    return fs.readFileSync(file, 'utf8').trim();
  }
  throw new Error('私钥只从 env:<变量名> 或 file:<路径> 读取，不接受命令行明文');
}

function keyAddress(key) {
  return new Wallet(key).address;
}

async function confirm(question, opts) {
  if (opts.yes) return true;
  if (!process.stdin.isTTY) throw new Error('非交互环境请加 --yes 确认发布');
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  const answer = await rl.question(question);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function pickRpc(opts) {
  return chooseRpc(opts.rpc ? [opts.rpc] : CHAIN.rpcs);
}

function siteJson(site) {
  return {
    name: site.short,
    chainId: CHAIN.id,
    chain: CHAIN.chain || CHAIN.name,
    cpu: site.cpu,
    container: site.container,
    owner: site.owner,
    opened: site.opened,
    live: site.live,
    pathCount: site.count,
    fallback: site.fallback,
    canEdit: site.canEdit,
    gateway: site.gateway,
    serviceFee: 0,
  };
}

function printSite(site) {
  log(`站点     ${site.short}（${CHAIN.name}）`);
  log(`容器     ${site.container}`);
  log(`持有人   ${site.owner || '未知'}${site.walletAddress ? `（当前钱包 ${site.walletAddress}${site.canEdit ? '，有编辑权限' : ''}）` : ''}`);
  log(`状态     ${site.opened ? '已开通' : '未开通'} · ${site.live ? '已公开' : '未公开'} · ${site.count} 个链上文件 · 入口 ${site.fallback || '未设置'}`);
  log('服务费   0（CLI 不生成任何服务费转账）');
}

function formatGasPrice(value) {
  try {
    const wei = BigInt(value);
    return `${(Number(wei) / 1e9).toFixed(4)} gwei（${wei} wei）`;
  } catch { return String(value); }
}

function printPlan(plan, site, gasPrice) {
  log(`计划     ${plan.calls.length} 笔写入，跳过 ${plan.skipped} 个相同文件，共 ${formatBytes(plan.totals.bytes)}`);
  const chunkSource = plan.chunkMaxExplicit ? '手动指定' : chunkLimitLabel();
  log(`分片     ${plan.chunkMax.toLocaleString()} 字节/笔（${chunkSource}）`);
  if (gasPrice) log(`GasPrice ${formatGasPrice(gasPrice)}`);
  for (let i = 0; i < plan.calls.length; i++) {
    const call = plan.calls[i];
    log(`[${String(i + 1).padStart(2, '0')}] ${call.op.padEnd(12)} ${call.path}  (估算 ${Number(call.gas).toLocaleString()} gas)`);
  }
  if (!plan.calls.length) log('链上内容已经是最新，无需写入。');
  else log(`完成后打开：${site.gateway}`);
}

function planJson(site, plan, hash, gasPrice) {
  return {
    site: siteJson(site),
    planHash: hash,
    gasPrice: gasPrice ? String(gasPrice) : null,
    chunkMax: plan.chunkMax,
    chunkMaxSource: plan.chunkMaxExplicit ? 'manual' : chunkLimitLabel(),
    skipped: plan.skipped,
    calls: plan.calls.map((call) => ({
      op: call.op,
      path: call.path,
      to: call.target,
      data: call.data,
      gas: String(call.gas),
    })),
  };
}

/**
 * 读取链上现有档案作为增量基准（只读）。
 * @returns {Promise<object|null>} null 表示链上还没有可用的 TapePack 档案
 */
async function baseForSite(opts, address = '') {
  const rpcUrl = await pickRpc(opts);
  const site = await resolveSite(rpcUrl, opts.site, address);
  log(`增量基准  读取链上档案 ${site.short}（容器 ${shortAddress(site.container)}）`);
  const base = await fetchChainBase({
    container: site.container,
    chainKey: 'xlayer',
    rpcUrl,
    onProgress: (p) => { if (!opts.quiet) log(`  取回 ${p.path || p.phase}`); },
  });
  if (!base) {
    log('增量基准  链上没有可用的 TapePack 档案：本次整体上传');
    return null;
  }
  log(`增量基准  ${base.groups.length} 个卷组，已下载 ${base.downloaded} 字节，跳过 ${base.skipped} 字节`);
  return base;
}

async function cmdPack(opts, positional) {
  const siteDir = positional[0];
  if (!siteDir) throw new Error('pack 需要站点目录');
  const outDir = path.resolve(opts.out || path.join(process.cwd(), path.basename(siteDir) + '-tpk'));
  const base = (opts.incremental && !opts.full) ? (opts.site ? await baseForSite(opts) : null) : null;
  const mode = opts.incremental && base ? 'incremental' : 'auto';
  if (opts.incremental && !opts.site) log('增量需要 --site（链上站点名或容器地址），已改为整体打包');
  const { manifest } = await packSite(siteDir, outDir, {
    prune: !opts['no-prune'],
    forcePrune: Boolean(opts['force-prune']),
    keep: opts.keep,
    preset: opts.preset || 'default',
    strategy: opts.strategy,
    base,
    mode,
    quiet: Boolean(opts.quiet),
  });
  const inc = manifest.report?.incremental;
  if (inc) log(`增量结果  ${inc.mode}：${inc.reason || ''}${inc.changed ? `（变更 ${inc.changed.length} 个文件）` : ''}`);
  if (opts.json) {
    console.log(JSON.stringify({
      ok: true,
      outDir,
      manifest: path.join(outDir, 'tapepack-pack.json'),
      sourceFiles: manifest.sourceFiles,
      keptFiles: manifest.keptFiles,
      rawBytes: manifest.rawBytes,
      optimizedBytes: manifest.optimizedBytes,
      packedBytes: manifest.packedBytes,
      pruned: manifest.pruned,
      prunedBytes: manifest.prunedBytes || 0,
      pruneSuspect: manifest.pruneSuspect,
      incremental: inc ? { mode: inc.mode, reason: inc.reason, changed: inc.changed, removed: inc.removed, kept: inc.kept } : null,
      outputs: manifest.outputs.map((o) => ({ path: o.path, size: o.size, sha256: o.sha256 })),
    }, null, 2));
  } else {
    log(`产物目录：${outDir}`);
  }
}

async function cmdEstimate(opts, positional) {
  const target = positional[0];
  if (!target) throw new Error('estimate 需要站点目录或产物目录');
  const resolved = path.resolve(target);
  const files = fs.existsSync(path.join(resolved, 'tapepack-pack.json'))
    ? loadPack(resolved).outputs.map((o) => ({ path: o.path, bytes: o.bytes }))
    : readSite(resolved);
  const rows = await compareChains(files, {});
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, dir: resolved, files: files.length, rows }, null, 2));
    return;
  }
  log(`对比目录  ${resolved}（${files.length} 个文件）`);
  for (const r of rows) {
    if (r.error) { log(`${String(r.chain).padEnd(8)} 取价失败：${r.error}`); continue; }
    log(`${String(r.chain).padEnd(8)} ${String(r.bytes).padStart(8)} B  ${String(r.calls).padStart(3)} 笔  ${r.totalNative} ${r.currency}  ≈ $${r.totalUsd}  (${r.gasPriceGwei} gwei)`);
  }
  log('说明：仅估算链上写入费用（Gas + L1 数据费），不含任何服务费；本 CLI 不收服务费。');
}

async function cmdInspect(opts, positional) {
  const target = positional[0];
  if (!target) throw new Error('inspect 需要站点名或容器地址，例如 275.2.265');
  const r = await inspectSite(target, { fresh: Boolean(opts.fresh) });
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, ...r }, null, 2));
    return;
  }
  log(`站点      ${r.name}（chainId ${r.chainId}）`);
  log(`容器      ${r.container}`);
  log(`入口      ${r.fallback || '-'}`);
  log(`文件      ${r.fileCount} 个 / ${r.bytes} 字节`);
  for (const f of r.files) {
    const when = f.updatedAt ? new Date(Number(f.updatedAt) * 1000).toISOString().slice(0, 10) : '-';
    log(`  ${f.path.padEnd(24)} ${String(f.size).padStart(9)} B  chunks=${String(f.chunks).padStart(2)}  sha=${String(f.sha).slice(0, 12)}  ${when}`);
  }
  log(`重写估算  ${r.gasEstimate.gasTotal} gas`);
}

async function cmdDiff(opts, positional) {
  const target = positional[0];
  if (!target) throw new Error('diff 需要产物目录或站点目录');
  if (!opts.site) throw new Error('diff 需要 --site，例如 275.2.265');
  const dir = path.resolve(target);
  let outputs;
  if (fs.existsSync(path.join(dir, 'tapepack-pack.json'))) {
    outputs = loadPack(dir).outputs;
  } else {
    if (!fs.existsSync(path.join(dir, 'index.html'))) throw new Error('目录里既没有 tapepack-pack.json，也没有 index.html');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapeforge-diff-'));
    await packSite(dir, tmp, {
      prune: !opts['no-prune'],
      forcePrune: Boolean(opts['force-prune']),
      keep: opts.keep,
      preset: opts.preset || 'default',
      strategy: opts.strategy,
      quiet: Boolean(opts.quiet),
    });
    outputs = loadPack(tmp).outputs;
    log(`临时产物  ${tmp}`);
  }
  // 链上入口已经正确时不再生成 setFallback（上游 CLI 无条件带这一笔，属于白花 gas）
  const remote = await inspectSite(opts.site);
  const fallbackOpt = remote.fallback === 'index.html' ? undefined : 'index.html';
  const d = await diffSite(outputs, opts.site, { fallback: fallbackOpt });
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, site: d.site, same: d.same, changed: d.changed, added: d.added, removed: d.removed, keptDot: d.keptDot, updateBytes: d.updateBytes, fullBytes: d.fullBytes, planCalls: d.plan.calls.map((c) => ({ op: c.op, path: c.path })) }, null, 2));
    return;
  }
  log(`站点      ${d.site.name}（容器 ${shortAddress(d.site.container)}）`);
  log(`相同      ${d.same.length} 个：${d.same.map((x) => x.path).join('、') || '-'}`);
  log(`变更      ${d.changed.length} 个：${d.changed.map((x) => `${x.path}(${x.wasBytes}→${x.bytes})`).join('、') || '-'}`);
  log(`新增      ${d.added.length} 个：${d.added.map((x) => `${x.path}(${x.bytes})`).join('、') || '-'}`);
  log(`删除      ${d.removed.length} 个：${d.removed.map((x) => `${x.path}(${x.bytes})`).join('、') || '-'}`);
  if (d.keptDot.length) log(`保留点目录 ${d.keptDot.join('、')}`);
  log(`上传量    ${d.updateBytes} 字节（整体重传 ${d.fullBytes} 字节）`);
  if (d.plan.calls.length) {
    log(`计划      ${d.plan.calls.length} 笔：`);
    for (const c of d.plan.calls) log(`  ${c.op.padEnd(12)} ${c.path || ''}`);
  } else {
    log('链上已是最新，无需写入。');
  }
  log('说明：diff 只读，不发交易；本 CLI 不收服务费。');
}

async function cmdSites(opts, positional) {
  let owner = positional[0] || opts.address || '';
  if (!owner && opts.agent) owner = await agentWalletAddress();
  if (!owner) throw new Error('sites 需要钱包地址，或用 --agent 查询本机 Agent 钱包');
  const chains = opts.chain ? String(opts.chain).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  log('读取各链名下的站点（首次约 40 秒，之后有缓存）…');
  const r = await listSites(owner, { chains, rpcUrls: opts.rpc ? [opts.rpc] : undefined });
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, ...r }, null, 2));
    return;
  }
  log(`钱包      ${r.owner}  站点 ${r.sites.length} 个`);
  for (const x of r.sites) {
    log(`${x.deployable ? '✓' : '·'} ${String(x.site).padEnd(16)} ${String(x.chainName).padEnd(14)} ${x.status}`);
  }
  for (const e of r.errors) log(`  ${e.chain} 读取失败：${e.error}`);
}

async function buildRemotePlan(opts, pack, siteName, key, agentAddress = '') {
  const rpcUrl = await pickRpc(opts);
  const address = key ? keyAddress(key) : (agentAddress || opts.address || '');
  const site = await resolveSite(rpcUrl, siteName, address);
  if (!site.opened) throw new Error('站点尚未开通，请先在 TapeKit 开通');
  if (address && !site.canEdit && site.owner && site.owner.toLowerCase() !== address.toLowerCase()) {
    throw new Error(`当前钱包 ${address} 不是站点持有人，也没有编辑权限；持有人 ${site.owner}`);
  }
  const existing = await readExisting(rpcUrl, site.container, site.count);
  const delta = pack.manifest?.report?.incremental?.mode === 'delta';
  if (delta && opts.cleanup) log('增量打包：忽略 --cleanup，避免删除仍被入口引用的旧卷');
  const plan = buildPlan(pack.outputs, site.container, {
    chunkMax: opts['chunk-size'],
    fallback: site.fallback,
    cleanup: Boolean(opts.cleanup) && !delta,
    existing,
    noFallback: Boolean(opts['no-fallback']),
  });
  const gasPrice = await (async () => {
    try {
      return opts['gas-price'] ? String(opts['gas-price']) : String(await rpcAt(rpcUrl, 'eth_gasPrice', []));
    } catch { return null; }
  })();
  return { rpcUrl, address, site, existing, plan, gasPrice, hash: planHash(plan.calls) };
}

async function cmdPlan(opts, positional) {
  const packDir = positional[0];
  if (!packDir) throw new Error('plan 需要产物目录');
  if (!opts.site) throw new Error('plan 需要 --site，例如 1.2.344');
  const pack = loadPack(path.resolve(packDir));
  const { site, plan, gasPrice, hash, rpcUrl } = await buildRemotePlan(opts, pack, opts.site, null);
  printSite(site);
  printPlan(plan, site, gasPrice);
  if (opts.json) console.log(JSON.stringify({ ok: true, rpc: rpcUrl, ...planJson(site, plan, hash, gasPrice) }, null, 2));
}

async function cmdCircuits(opts) {
  const chain = normalizeChain(opts.chain || 'xlayer');
  if (opts.agent && opts.address) throw new Error('--agent 和 --address 只能选一个');

  let address = opts.address || '';
  if (!address) {
    if (opts.agent) {
      address = await agentWalletAddress(chain.key);
    } else {
      try {
        address = await agentWalletAddress(chain.key);
      } catch {
        throw new Error('circuits 需要 --agent 或 --address 0x...');
      }
    }
  }

  const result = await scanOwnedCircuits({
    chain: chain.key,
    address,
    rpcUrl: opts.rpc,
    noCache: Boolean(opts['no-cache']),
  });

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    return;
  }

  log(`地址      ${result.address}`);
  log(`链        ${result.chain}（chainId ${result.chainId}）`);
  log(`处理器    ${result.cpuCount} 个，已扫描 ${result.processorsScanned} 个`);
  const cacheLabel = result.cpuCache.mode === 'hit'
    ? '命中'
    : result.cpuCache.mode === 'incremental' ? '增量追加' : '全量重建';
  log(`CPU 缓存  ${cacheLabel}（${result.cpuCache.path}）`);
  log(`电路板    ${result.total} 块`);
  for (const board of result.boards) {
    const state = board.opened
      ? `已开通 · ${board.live ? '已公开' : '未公开'} · ${board.pathCount || 0} 个链上文件`
      : '未开通';
    log(`  #${board.tokenId}  ${board.site}  CPU #${board.cpuIndex} ${shortAddress(board.cpu)}  容器 ${board.container && board.container !== '0x0000000000000000000000000000000000000000' ? board.container : '-'}  ${state}`);
  }
  if (result.total > result.boards.length) {
    log(`警告：总数为 ${result.total}，只列出 ${result.boards.length} 块；其余无法枚举 tokenId。`);
  }
  for (const warning of result.warnings) log(`警告：${warning}`);
}

async function cmdPublish(opts, positional) {
  const input = positional[0];
  if (!input) throw new Error('publish 需要站点目录或产物目录（产物目录先用 pack 生成）');
  if (!opts.site) throw new Error('publish 需要 --site，例如 1.2.344');
  const dir = path.resolve(input);
  let packDir = dir;
  // 直接传源站点目录：先打包（--incremental 时以链上档案为基准）
  if (!fs.existsSync(path.join(dir, 'tapepack-pack.json'))) {
    if (!fs.existsSync(path.join(dir, 'index.html'))) throw new Error('目录里既没有 tapepack-pack.json，也没有 index.html');
    const outDir = opts.out ? path.resolve(opts.out) : fs.mkdtempSync(path.join(os.tmpdir(), 'tapeforge-pack-'));
    const base = (opts.incremental && !opts.full) ? await baseForSite(opts) : null;
    await packSite(dir, outDir, {
      prune: !opts['no-prune'],
      forcePrune: Boolean(opts['force-prune']),
      keep: opts.keep,
      preset: opts.preset || 'default',
      strategy: opts.strategy,
      base,
      mode: opts.incremental && base ? 'incremental' : 'auto',
      quiet: Boolean(opts.quiet),
    });
    packDir = outDir;
  }
  const pack = loadPack(packDir);
  if (opts.agent && opts.key) throw new Error('--agent 和 --key 只能选一个');
  const useAgent = Boolean(opts.agent);
  const key = useAgent ? null : (opts['dry-run'] && !opts.key ? null : readKey(opts.key || 'env:TAPEPACK_PRIVATE_KEY'));
  const agentAddress = useAgent ? await agentWalletAddress() : '';
  const { rpcUrl, address, site, plan, gasPrice, hash } = await buildRemotePlan(opts, pack, opts.site, key, agentAddress);
  printSite(site);
  printPlan(plan, site, gasPrice);
  if (useAgent) log(`签名     Agent 钱包（${address}，Gas Station 代付）`);
  const inc = pack.manifest?.report?.incremental;
  if (inc) log(`增量     ${inc.mode}：${inc.reason || ''}${inc.changed ? `（变更 ${inc.changed.length} 个文件）` : ''}`);

  if (!plan.calls.length) {
    if (opts.json) console.log(JSON.stringify({ ok: true, noop: true, ...planJson(site, plan, hash, gasPrice) }, null, 2));
    return;
  }

  if (opts['dry-run']) {
    log('dry-run：没有发送交易。');
    if (opts.json) console.log(JSON.stringify({ ok: true, dryRun: true, rpc: rpcUrl, ...planJson(site, plan, hash, gasPrice) }, null, 2));
    return;
  }

  if (!(await confirm(`确认用 ${address} 发送 ${plan.calls.length} 笔交易到 ${site.short}？[y/N] `, opts))) {
    throw new Error('已取消');
  }

  const result = useAgent
    ? await sendPlanWithAgent({
        packDir: pack.packDir,
        container: site.container,
        calls: plan.calls,
        address,
        rpcUrl,
        strategy: 'tapepack',
        noResume: Boolean(opts['no-resume']),
      })
    : await sendPlan({
        packDir: pack.packDir,
        container: site.container,
        calls: plan.calls,
        key,
        address,
        rpcUrl,
        gasPrice: opts['gas-price'],
        noResume: Boolean(opts['no-resume']),
      });
  log(`发布完成：${site.gateway}`);
  if (opts.json) {
    console.log(JSON.stringify({
      ok: true,
      site: siteJson(site),
      planHash: result.hash,
      gasPrice: result.gasPrice,
      sent: result.sent,
      completed: result.completed.length,
      total: plan.calls.length,
    }, null, 2));
  }
}

async function cmdBind(opts) {
  if (!opts.site) throw new Error('bind 需要 --site，例如 27.2.2');
  if (opts.agent && opts.key) throw new Error('--agent 和 --key 只能选一个');
  const months = Number(opts.months ?? 1);
  if (!Number.isInteger(months) || months < 1 || months > 120) throw new Error('--months 必须是 1-120 的整数');
  const dryRun = Boolean(opts['dry-run']);
  if (!dryRun && !opts.agent && !opts.key) throw new Error('bind 需要 --agent 或 --key env:TAPEPACK_PRIVATE_KEY');

  const rpcUrl = await pickRpc(opts);
  const key = !opts.agent && (opts.key || !dryRun) ? readKey(opts.key || 'env:TAPEPACK_PRIVATE_KEY') : null;
  const address = opts.agent ? await agentWalletAddress() : (opts.address || (key ? keyAddress(key) : ''));
  const site = await resolveSite(rpcUrl, opts.site, address);
  if (!site.opened) throw new Error(`站点 ${site.short} 容器尚未开通，请先 ${PROG} board --token ${site.token}`);
  if (address && site.owner && site.owner.toLowerCase() !== address.toLowerCase()) {
    throw new Error(`当前钱包 ${address} 不是电路 NFT 持有人 ${site.owner}，不能 bind`);
  }

  const provider = new JsonRpcProvider(rpcUrl, CHAIN.id, { staticNetwork: true });
  const binding = new Contract(CHAIN.binding, [
    'function monthlyFee() view returns (uint256)',
    'function isLive(string name, address container) view returns (bool)',
    'function isContainerLive(address container) view returns (bool)',
    'function bind(string name, address container, uint256 months) payable',
  ], provider);
  const monthlyFee = BigInt(await binding.monthlyFee());
  const alreadyLive = site.live;
  const value = monthlyFee * BigInt(months);
  const iface = new Interface(['function bind(string name, address container, uint256 months) payable']);
  const call = {
    op: 'bind',
    key: `bind-${site.short}-${months}`,
    target: CHAIN.binding,
    data: iface.encodeFunctionData('bind', [site.name, site.container, months]),
    value: String(value),
    gas: 250_000n,
    path: site.name,
  };

  log(`站点      ${site.short}`);
  log(`名字      ${site.name}`);
  log(`容器      ${site.container}`);
  log(`持有人    ${site.owner}`);
  log(`状态      ${alreadyLive ? '已开通' : '未开通'}`);
  log(`月费      ${formatEther(monthlyFee)} OKB / 30 天 × ${months} = ${formatEther(value)} OKB`);

  if (alreadyLive) {
    if (opts.json) console.log(JSON.stringify({ ok: true, noop: true, site: siteJson(site), months }, null, 2));
    else log('名字已经开通，无需 bind。');
    return;
  }
  if (dryRun) {
    if (opts.json) console.log(JSON.stringify({ ok: true, dryRun: true, site: siteJson(site), months, monthlyFeeWei: String(monthlyFee), valueWei: String(value) }, null, 2));
    else log('dry-run：没有发送交易。');
    return;
  }
  if (!(await confirm(`确认用 ${address} 为 ${site.name} 开通 ${months} 个月（${formatEther(value)} OKB）？[y/N] `, opts))) {
    throw new Error('已取消');
  }

  const packDir = path.resolve(opts.out || path.join(process.cwd(), '.tapepack-bind'));
  fs.mkdirSync(packDir, { recursive: true });
  const result = opts.agent
    ? await sendPlanWithAgent({ packDir, calls: [call], address, rpcUrl, container: site.container, strategy: 'tapepack-bind', noResume: true })
    : await sendPlan({ packDir, calls: [call], key, address, rpcUrl, container: site.container, noResume: true });
  const sent = result.sent?.[0];
  if (sent?.hash) {
    const receipt = await provider.waitForTransaction(sent.hash, 1, 180_000);
    if (!receipt || Number(receipt.status) !== 1) throw new Error(`bind 交易失败：${sent.hash}`);
  }
  const after = await resolveSite(rpcUrl, opts.site, address);
  log(`bind 完成：${after.live ? '已开通' : '交易已上链，但网关尚未读到开通状态'}`);
  if (opts.json) console.log(JSON.stringify({ ok: true, site: siteJson(after), months, monthlyFeeWei: String(monthlyFee), valueWei: String(value), sent }, null, 2));
}

async function cmdDeploy(opts, positional) {
  const siteDir = positional[0];
  if (!siteDir) throw new Error('deploy 需要站点目录');
  if (!opts.site) throw new Error('deploy 需要 --site，例如 1.2.344');
  const outDir = path.resolve(opts.out || path.join(process.cwd(), path.basename(siteDir) + '-tpk'));
  const base = (opts.incremental && !opts.full) && opts.site ? await baseForSite(opts) : null;
  await packSite(siteDir, outDir, {
    prune: !opts['no-prune'],
    forcePrune: Boolean(opts['force-prune']),
    keep: opts.keep,
    preset: opts.preset || 'default',
    strategy: opts.strategy,
    base,
    mode: opts.incremental && base ? 'incremental' : 'auto',
    quiet: Boolean(opts.quiet),
  });
  // 让 deploy 复用 publish 的完整流程；命令参数原样传入。
  opts.out = outDir;
  await cmdPublish(opts, [outDir]);
}

async function cmdBoard(opts, positional) {
  if (opts.agent && opts.key) throw new Error('--agent 和 --key 只能选一个');
  const dryRun = Boolean(opts['dry-run']);
  if (!dryRun && !opts.agent && !opts.key) {
    throw new Error('board 需要 --agent 或 --key env:TAPEPACK_PRIVATE_KEY');
  }
  const statePath = path.resolve(opts.state || path.join(process.cwd(), '.tapepack-board.json'));
  let key = null;
  if (!opts.agent && (opts.key || !dryRun)) key = readKey(opts.key || 'env:TAPEPACK_PRIVATE_KEY');
  const address = opts.agent
    ? await agentWalletAddress()
    : (opts.address || (key ? keyAddress(key) : ''));

  const result = await createBoard({
    rpcUrl: opts.rpc || null,
    address,
    key,
    agent: Boolean(opts.agent),
    processor: opts.processor == null ? null : Number(opts.processor),
    cpu: opts.cpu || '',
    token: opts.token || '',
    statePath,
    dryRun,
    onLog: (line) => { if (!opts.quiet) log(line); },
  });

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  log(`链        ${CHAIN.name} (${CHAIN.id})`);
  log(`处理器    #${result.processor} ${result.cpu}`);
  log(`晶体管    ${result.transistors}`);
  log(`持有人    ${result.owner || '-'}`);
  log(`电路 NFT  ${result.tokenId ?? '(待流片)'}`);
  log(`容器      ${result.container || '(待 open)'}`);
  log(`站点      ${result.site || '(待流片后生成)'}`);
  log(`入口      ${result.gateway || '-'}`);
  log(`费用      mint ${formatEther(result.fees.mintCostWei)} OKB / tapeout ${formatEther(result.fees.tapeoutFeeWei)} OKB / open ${formatEther(result.fees.openFeeWei)} OKB`);
  if (result.fees.bem) log(`BEM       ${result.fees.bem}（mint 用 BEM，额 ${result.fees.mintCostWei} wei）`);
  if (result.dryRun) {
    log('dry-run：没有发送交易。');
    if (result.steps.length) log('待执行  ' + result.steps.map((s) => s.key).join(' → '));
    return;
  }
  if (result.noop) {
    log('没有待执行步骤：电路板和容器已就绪。');
    return;
  }
  log('电路板创建完成。下一步：');
  log(`  ${PROG} bind --site ${result.site} --months 1 ${opts.agent ? '--agent' : '--key env:TAPEPACK_PRIVATE_KEY'} --yes`);
  log(`  ${PROG} deploy <站点目录> --site ${result.site} ${opts.agent ? '--agent' : '--key env:TAPEPACK_PRIVATE_KEY'} --yes`);
}

async function cmdContract(opts, positional) {
  const sub = positional.shift();
  if (sub === 'compile') {
    const projectDir = positional[0];
    if (!projectDir) throw new Error('contract compile 需要项目目录');
    if (!opts.contract) throw new Error('contract compile 需要 --contract <合约名>');
    const result = await compileContract({
      projectDir,
      contractName: opts.contract,
      framework: opts.framework || 'auto',
      solFile: opts.sol || '',
      outPath: opts.out || '',
      onLog: (line) => { if (!opts.quiet) log(line); },
    });
    if (opts.json) {
      console.log(JSON.stringify({
        ok: true,
        artifactPath: result.artifactPath,
        contractName: result.artifact.contractName,
        sourceName: result.artifact.sourceName,
        framework: result.framework,
        compiler: result.artifact.compiler,
        bytecodeChars: result.artifact.bytecode.length,
      }, null, 2));
      return;
    }
    log(`合约      ${result.artifact.contractName}`);
    log(`来源      ${result.artifact.sourceName || '-'}`);
    log(`编译器    ${result.artifact.compiler}`);
    log(`artifact  ${result.artifactPath}`);
    log(`bytecode  ${result.artifact.bytecode.length} chars`);
    return;
  }

  if (sub === 'deploy') {
    if (opts.agent && opts.key) throw new Error('--agent 和 --key 只能选一个');
    const dryRun = Boolean(opts['dry-run']);
    let key = null;
    if (!opts.agent && opts.key) key = readKey(opts.key);
    if (!dryRun && !opts.agent && !key) throw new Error('contract deploy 需要 --agent 或 --key env:TAPEPACK_PRIVATE_KEY');
    if (!dryRun && !opts.yes) {
      const ok = await confirm('将发送合约部署交易（会消耗 gas/OKB），继续？[y/N] ', opts);
      if (!ok) throw new Error('已取消');
    }
    let ownerMode = '';
    let ownerAddress = '';
    if (opts.owner) {
      const raw = String(opts.owner).trim();
      const low = raw.toLowerCase();
      if (low === 'agent' || low === 'wallet' || low === 'deployer') ownerMode = 'wallet';
      else if (low === 'container') {
        ownerMode = 'container';
        ownerAddress = opts.container || (opts.site ? (await inspectSite(opts.site)).container : '');
        if (!ownerAddress) throw new Error('--owner container 需要 --site <站点名> 或 --container <0x地址>');
      } else if (/^0x[0-9a-fA-F]{40}$/.test(raw)) {
        ownerMode = 'address';
        ownerAddress = raw;
      } else {
        throw new Error('--owner 只支持 wallet / container / 0x 地址');
      }
    }
    const result = await deployContract({
      artifactPath: opts.artifact,
      constructorArgs: opts['constructor-args'] || '',
      value: opts.value || '0',
      salt: opts.salt || '',
      agent: Boolean(opts.agent),
      key,
      create2: Boolean(opts.create2),
      factory: opts.factory || DEFAULT_CREATE2_FACTORY,
      rpcUrl: opts.rpc || null,
      dryRun,
      ownerMode,
      owner: ownerAddress,
      onLog: (line) => { if (!opts.quiet) log(line); },
    });
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    log(`模式      ${result.mode}`);
    log(`部署者    ${result.deployer || '(dry-run 未指定)'}`);
    if (result.ownerMode) log(`owner     ${result.ownerMode}${result.ownerAddress ? ` (${result.ownerAddress})` : '（按签名钱包）'}`);
    if (ownerMode === 'container') log('提示      owner 是容器：管理调用必须经容器 execute()，部署者钱包不能直接调用 onlyOwner');
    if (result.factory) log(`工厂      ${result.factory}`);
    if (result.salt) log(`salt      ${result.salt}`);
    if (result.predictedAddress) log(`预测地址  ${result.predictedAddress}`);
    log(`initCode  ${result.initCodeChars} chars`);
    if (result.gasEstimate) log(`gas 估算  ${result.gasEstimate}`);
    if (result.gasEstimateError) log(`gas 估算失败：${result.gasEstimateError}`);
    if (dryRun) {
      log('dry-run：没有发送交易。');
      return;
    }
    log(`交易      ${result.txHash}`);
    log(`合约      ${result.contractAddress}`);
    log(`owner     ${result.owner || '(无 owner() 或读取失败)'}`);
    if (result.ownerWarning) log(`警告：${result.ownerWarning}`);
    return;
  }

  if (sub === 'call') {
    if (opts.agent && opts.key) throw new Error('--agent 和 --key 只能选一个');
    const dryRun = Boolean(opts['dry-run']);
    const readOnly = Boolean(opts.read);
    let key = null;
    if (!readOnly) {
      if (!opts.agent && opts.key) key = readKey(opts.key);
      if (!dryRun && !opts.agent && !key) throw new Error('contract call 需要 --agent 或 --key');
      if (!dryRun && !opts.yes) {
        const ok = await confirm('将发送合约调用交易（会消耗 gas/OKB），继续？[y/N] ', opts);
        if (!ok) throw new Error('已取消');
      }
    }
    if (!opts.address) throw new Error('contract call 需要 --address <合约地址>');
    if (!opts.fn) throw new Error('contract call 需要 --fn，例如 "setCap(uint256)"');
    let callArgs = [];
    if (opts.args) {
      try {
        callArgs = JSON.parse(String(opts.args));
      } catch {
        throw new Error('--args 必须是 JSON 数组，例如 \'[1000]\'');
      }
      if (!Array.isArray(callArgs)) throw new Error('--args 必须是 JSON 数组');
    }
    let container = opts.container || '';
    if (!container && opts.site) container = (await inspectSite(opts.site)).container;
    const result = await callContract({
      abiPath: opts.abi || opts.artifact,
      address: opts.address,
      fn: opts.fn,
      args: callArgs,
      value: opts.value || '0',
      agent: Boolean(opts.agent),
      key,
      container,
      rpcUrl: opts.rpc || null,
      dryRun,
      read: readOnly,
      onLog: (line) => { if (!opts.quiet) log(line); },
    });
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (result.mode === 'read') {
      log(`函数      ${result.fn}`);
      log(`结果      ${Array.isArray(result.result) ? (result.result.length ? result.result.join(', ') : '(空)') : result.result}`);
      return;
    }
    log(`模式      ${result.mode === 'container' ? '经容器 execute' : '钱包直调'}`);
    log(`合约      ${result.contract}`);
    log(`函数      ${result.fn}`);
    if (result.container) log(`容器      ${result.container}`);
    log(`发送者    ${result.sender || '(dry-run 未指定)'}`);
    if (result.container) log(`执行费    ${formatEther(BigInt(result.execFeeWei || 0))} OKB（容器 EXEC_FEE）`);
    log(`data      ${result.dataChars} chars`);
    if (result.dryRun) {
      log(`gas 估算  ${result.gasEstimate || result.gasEstimateError || '-'}`);
      log('dry-run：没有发送交易。');
      return;
    }
    log(`交易      ${result.txHash}`);
    log(`gasUsed   ${result.gasUsed}`);
  }

  throw new Error('未知 contract 子命令；可选 compile / deploy / call');
}

async function cmdDomain(opts, positional) {
  const sub = positional[0];
  const domainArg = positional[1] || opts.domain;
  if (!sub || sub === 'help') {
    log('用法：');
    log(`  ${PROG} domain list --site 275.2.265 [--full] [--no-cache] [--json]`);
    log(`  ${PROG} domain check app.example.com --site 275.2.265`);
    log(`  ${PROG} domain bind app.example.com --site 275.2.265 --months 12 --dry-run`);
    log(`  ${PROG} domain bind app.example.com --site 275.2.265 --months 12 --agent --yes`);
    log(`  ${PROG} domain unbind app.example.com --site 275.2.265 --agent --yes`);
    return;
  }
  if (!['list', 'check', 'bind', 'renew', 'unbind'].includes(sub)) {
    throw new Error('未知 domain 子命令；可选 list / check / bind / renew / unbind');
  }
  if (sub !== 'list' && !domainArg) throw new Error(`domain ${sub} 需要域名，例如 app.example.com`);

  if (opts.agent && opts.key) throw new Error('--agent 和 --key 只能选一个');
  const rpcUrl = await pickRpc(opts);
  const domain = sub === 'list' ? null : normalizeDomain(domainArg);

  let site = null;
  let container = opts.container ? getAddress(opts.container) : null;
  if (!container) {
    if (!opts.site) throw new Error(`domain ${sub} 需要 --site（如 275.2.265）或 --container`);
    site = await resolveSite(rpcUrl, opts.site, opts.agent && !opts['dry-run'] ? await agentWalletAddress() : '');
    if (!site.opened) throw new Error(`站点 ${site.short} 容器尚未开通`);
    container = site.container;
  }

  if (sub === 'list') {
    if (!opts.quiet) log(`扫描 DomainBinding 的 Bound 日志（容器 ${shortAddress(container)}；默认最近 100 万块，--full 从 ${CHAIN.bindingBlock} 全量扫，结果会缓存）…`);
    const rows = await scanDomainBindings({
      rpcUrl,
      logRpc: opts.rpc || CHAIN.logRpc,
      container,
      noCache: Boolean(opts['no-cache'] || opts['refresh']),
      fromBlock: opts['from-block'] ? Number(opts['from-block']) : (opts.full ? CHAIN.bindingBlock : undefined),
      onProgress: opts.quiet ? null : (done, total, hits) => {
        if (done === total || done % 100 === 0) log(`  已扫 ${done}/${total} 段，命中 ${hits} 条`);
      },
    });
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, container, domains: rows }, null, 2));
      return;
    }
    if (rows.length === 0) {
      log('这个容器还没有绑定自有域名。');
    } else {
      log('域名'.padEnd(36) + ' 容器       状态    到期');
      for (const r of rows) log(formatDomainRow(r));
    }
    return;
  }

  const months = Number(opts.months ?? 12);
  if (!Number.isInteger(months) || months < 1 || months > 120) throw new Error('--months 必须是 1-120 的整数');
  const state = await readDomainState(rpcUrl, domain, container);
  const feeLabel = (wei) => (BigInt(wei) === 0n ? '0' : formatEther(BigInt(wei)));
  if (!state.containerLive) throw new Error(`容器 ${container} 在 DomainBinding 里不是 live，不能绑定域名`);

  if (sub === 'check') {
    const dns = await checkDomainDns(domain, container);
    const ok = state.live && dns.txtOk && dns.cnameOk !== false;
    if (opts.json) {
      console.log(JSON.stringify({ ok, onchain: state, dns }, null, 2));
    } else {
      log(`域名      ${domain}`);
      log(`容器      ${container}`);
      log(`链上      ${state.live ? '已绑定' : '未绑定'}${state.paidUntil ? `，到期 ${new Date(state.paidUntil * 1000).toISOString().slice(0, 10)}` : ''}`);
      log(`TXT       ${dns.txtOk ? '正确' : '未就绪'} ${dns.txtHost} → ${dns.txtFound.join(' / ') || '(空)'}`);
      log(`CNAME     ${dns.cnameOk === null ? '未检测到' : dns.cnameOk ? '正确' : '不匹配'} ${domain} → ${dns.cnameFound.join(' / ') || '(空)'}（目标 ${dns.cnameTarget}）`);
      log(`响应头    ${dns.headerOk === null ? '未检测到' : dns.headerOk ? '正确' : '不匹配'} x-tapeout-container=${dns.headerValue || '(空)'}`);
      for (const r of dnsRecords(domain, container)) log(`DNS 记录  ${r.type.padEnd(5)} ${r.host} → ${r.value}`);
      if (!ok) log('提示：DNS 记录生效有延迟；网关签发 HTTPS 可能在绑定后几分钟。');
    }
    if (!ok) process.exitCode = 3;
    return;
  }

  if (sub === 'unbind') {
    const bound = state.live || state.paidUntil > 0;
    if (!bound) {
      if (opts.json) console.log(JSON.stringify({ ok: true, noop: true, domain, container }, null, 2));
      else log('这个域名没有绑定到这个容器，无需 unbind。');
      return;
    }
    if (!opts['dry-run'] && !opts.yes) throw new Error('解绑会发链上交易；先加 --dry-run 查看，确认后加 --yes');
    const address = opts.agent ? (opts['dry-run'] ? '' : await agentWalletAddress()) : (opts.key ? keyAddress(readKey(opts.key)) : (opts.address || ''));
    const data = DOMAIN_IFACE.encodeFunctionData('unbind', [domain, container]);
    log(`域名      ${domain}`);
    log(`容器      ${container}`);
    log(`动作      unbind`);
    if (opts['dry-run']) {
      log(`data      ${data}`);
      log('dry-run：没有发送交易。');
      if (opts.json) console.log(JSON.stringify({ ok: true, dryRun: true, action: 'unbind', domain, container, data }, null, 2));
      return;
    }
    if (!opts.agent && !opts.key) throw new Error('unbind 需要 --agent 或 --key env:TAPEPACK_PRIVATE_KEY');
    const packDir = path.resolve(opts.out || path.join(process.cwd(), '.tapepack-bind'));
    fs.mkdirSync(packDir, { recursive: true });
    const call = { op: 'domain-unbind', key: `domain-unbind-${domain}`, target: CHAIN.binding, data, value: '0', gas: 200_000n, path: domain };
    const result = opts.agent
      ? await sendPlanWithAgent({ packDir, calls: [call], address, rpcUrl, container, strategy: 'tapeforge-domain', noResume: true })
      : await sendPlan({ packDir, calls: [call], key: readKey(opts.key), address, rpcUrl, container, noResume: true });
    const sent = result.sent?.[0];
    if (sent?.hash) {
      const provider = new JsonRpcProvider(rpcUrl, CHAIN.id, { staticNetwork: true });
      const receipt = await provider.waitForTransaction(sent.hash, 1, 180_000);
      if (!receipt || Number(receipt.status) !== 1) throw new Error(`unbind 交易失败：${sent.hash}`);
    }
    log(`unbind 完成：${sent?.hash || '-'}`);
    if (opts.json) console.log(JSON.stringify({ ok: true, action: 'unbind', domain, container, sent }, null, 2));
    return;
  }

  // bind / renew
  const dryRun = Boolean(opts['dry-run']);
  if (!dryRun && !opts.yes) throw new Error('绑定域名会发链上交易；先加 --dry-run 查看，确认后加 --yes');
  if (!dryRun && !opts.agent && !opts.key) throw new Error('需要 --agent 或 --key env:TAPEPACK_PRIVATE_KEY');
  const key = !opts.agent && opts.key ? readKey(opts.key) : null;
  const address = opts.agent ? (dryRun ? '' : await agentWalletAddress()) : (key ? keyAddress(key) : (opts.address || ''));
  const value = state.monthlyFeeWei !== '0' ? BigInt(state.monthlyFeeWei) * BigInt(months) : 0n;
  const data = DOMAIN_IFACE.encodeFunctionData('bind', [domain, container, months]);

  log(`域名      ${domain}`);
  log(`容器      ${container}`);
  log(`动作      ${sub}`);
  log(`期限      ${months} 个月`);
  log(`月费      ${feeLabel(state.monthlyFeeWei)} OKB / 30 天 × ${months} = ${feeLabel(value)} OKB`);
  log(`链上状态  ${state.live ? '已绑定' : '未绑定'}`);
  for (const r of dnsRecords(domain, container)) log(`DNS 记录  ${r.type.padEnd(5)} ${r.host} → ${r.value}`);
  if (dryRun) {
    log(`data      ${data}`);
    log('dry-run：没有发送交易。');
    if (opts.json) console.log(JSON.stringify({ ok: true, dryRun: true, action: sub, domain, container, months, monthlyFeeWei: state.monthlyFeeWei, valueWei: String(value), data }, null, 2));
    return;
  }
  if (!address) throw new Error('缺少发送地址');
  if (!opts.agent && !key) throw new Error('需要 --agent 或 --key');

  const packDir = path.resolve(opts.out || path.join(process.cwd(), '.tapepack-bind'));
  fs.mkdirSync(packDir, { recursive: true });
  const call = { op: `domain-${sub}`, key: `domain-${sub}-${domain}-${months}`, target: CHAIN.binding, data, value: String(value), gas: 250_000n, path: domain };
  const result = opts.agent
    ? await sendPlanWithAgent({ packDir, calls: [call], address, rpcUrl, container, strategy: 'tapeforge-domain', noResume: true })
    : await sendPlan({ packDir, calls: [call], key, address, rpcUrl, container, noResume: true });
  const sent = result.sent?.[0];
  if (sent?.hash) {
    const provider = new JsonRpcProvider(rpcUrl, CHAIN.id, { staticNetwork: true });
    const receipt = await provider.waitForTransaction(sent.hash, 1, 180_000);
    if (!receipt || Number(receipt.status) !== 1) throw new Error(`domain ${sub} 交易失败：${sent.hash}`);
  }
  const after = await readDomainState(rpcUrl, domain, container);
  log(`${sub} 完成：${after.live ? '链上已生效' : '交易已上链，但还没读到生效状态'}`);
  log('下一步：加好 TXT/CNAME，等 DNS 生效；' + `${PROG} domain check ${domain} --site ${opts.site || container}`);
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, action: sub, domain, container, months, monthlyFeeWei: state.monthlyFeeWei, valueWei: String(value), onchain: after, sent }, null, 2));
  }
}

async function cmdDoctor(opts, command = 'doctor') {
  const result = await runDoctor({
    fix: command === 'setup' || Boolean(opts.fix),
    withContract: Boolean(opts['with-contract']),
    checkRpc: opts['no-rpc'] ? false : true,
    rpcUrl: opts.rpc || undefined,
    quiet: Boolean(opts.quiet),
  });
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (!opts.quiet) {
    console.log(formatDoctor(result));
  }
  if (!result.ok) process.exitCode = 2;
}

async function main() {
  const rawArgv = process.argv.slice(2);
  if (rawArgv.length === 1 && (rawArgv[0] === '--help' || rawArgv[0] === '-h')) {
    usage();
    return;
  }
  const { cmd, opts, positional } = parseArgs(rawArgv);
  if (!cmd || cmd === 'help' || opts.help) {
    usage();
    return;
  }
  if (opts.quiet) {
    // packSite 的 quiet 已生效；这里只保留最终错误。
  }
  if (cmd === 'doctor' || cmd === 'setup') return cmdDoctor(opts, cmd);
  if (cmd === 'pack') return cmdPack(opts, positional);
  if (cmd === 'board' || cmd === 'circuit') return cmdBoard(opts, positional);
  if (cmd === 'plan') return cmdPlan(opts, positional);
  if (cmd === 'estimate' || cmd === 'cost') return cmdEstimate(opts, positional);
  if (cmd === 'inspect' || cmd === 'audit') return cmdInspect(opts, positional);
  if (cmd === 'diff' || cmd === 'delta') return cmdDiff(opts, positional);
  if (cmd === 'sites' || cmd === 'mysites') return cmdSites(opts, positional);
  if (cmd === 'circuits' || cmd === 'owned' || cmd === 'boards') return cmdCircuits(opts);
  if (cmd === 'bind' || cmd === 'activate') return cmdBind(opts);
  if (cmd === 'domain' || cmd === 'domains') return cmdDomain(opts, positional);
  if (cmd === 'publish' || cmd === 'push') return cmdPublish(opts, positional);
  if (cmd === 'deploy' || cmd === 'all') return cmdDeploy(opts, positional);
  if (cmd === 'contract') return cmdContract(opts, positional);
  throw new Error('未知命令：' + cmd);
}

main().catch((error) => {
  console.error('错误：' + (process.env.TAPEPACK_DEBUG ? error.stack : error.message || String(error)));
  process.exit(1);
});
