// 命令行 / MCP 部署（Node）：打包（以链上现有档案为增量基准）→ 与链上逐文件比对 → 服务费报价 →
// 操作员模式上传。上传、续传、退款、服务费收取与网页版是同一套（onchain.uploadWithOperator）。
// 主钱包缺省用浏览器授权（wallet-bridge.mjs）：给出临时钱包地址、打开本机授权页，持有人在浏览器钱包里确认
// 充值与授权，拿到授权后再上传——不碰主钱包私钥。CI 等无浏览器环境可改用本地私钥（只从环境变量读，不落盘）。
// 临时钱包钥匙存在 ~/.tapepack（0600），中断后下次部署接着用其中的余额，或用 refund 退回。
//
// 服务费与网页版一致（fee.mjs）：节省额 × 20%，封顶 $2，节省不到 $0.10 免费；取不到实时币价时不收。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Wallet, Transaction, getAddress } from 'ethers';
import { pack, readSite, outputsFromDir } from './pack.mjs';
import { chainContext, chainKeyOf, resolveContainer, fetchBase, planUpload, uploadWithOperator, refundOperator, operatorStatus, gasPriceOf, listContainers, retryRefund, INTERFACES, OPERATOR_TTL } from './onchain.mjs';
import { startWalletBridge, openInBrowser } from './wallet-bridge.mjs';
// 收费层已移除：改用本地零费用实现（接口与上游 fee.mjs 一致）
import { serviceFee, FEE_TO, FEE_CAP_USD, FEE_FREE_BELOW_USD, FEE_RATE_BP } from './fee-off.mjs';
import { COMPACT_STALE_RATIO } from './incremental.mjs';
import { fetchPriceQuotes } from './prices.mjs';

const hex = (n) => '0x' + BigInt(n).toString(16);
const native = (wei) => +(Number(wei) / 1e18).toFixed(8);
const usd = (wei, price) => (price ? +((Number(wei) / 1e18) * price).toFixed(4) : null);
const normKey = (k) => (String(k).trim().startsWith('0x') ? String(k).trim() : '0x' + String(k).trim());

/** 本地私钥 → EIP-1193 主钱包（uploadWithOperator 只用到 eth_chainId / eth_sendTransaction） */
export function keyWallet(ctx, privateKey) {
  const w = new Wallet(normKey(privateKey));
  return {
    address: w.address,
    async request({ method, params = [] }) {
      if (method === 'eth_chainId') return hex(ctx.chainId);
      if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [w.address];
      if (method !== 'eth_sendTransaction') throw new Error('unsupported wallet method: ' + method);
      const t = params[0];
      const [nonce, gasPrice] = await Promise.all([
        ctx.rpc.call('eth_getTransactionCount', [w.address, 'pending']).then((n) => Number(BigInt(n))),
        gasPriceOf(ctx),
      ]);
      const gasLimit = t.gas ? BigInt(t.gas)
        : (BigInt(await ctx.rpc.call('eth_estimateGas', [{ from: w.address, to: t.to, value: t.value || '0x0', data: t.data || '0x' }])) * 12n) / 10n;
      const raw = await w.signTransaction({ type: 0, chainId: ctx.chainId, nonce, to: t.to, value: BigInt(t.value || 0), data: t.data || '0x', gasPrice, gasLimit });
      try { await ctx.rpc.call('eth_sendRawTransaction', [raw]); }
      catch (e) { if (!/already known|known transaction/i.test(String(e.message))) throw e; }
      return Transaction.from(raw).hash;
    },
  };
}

/** 临时钱包钥匙：按链存 <dir>/operator-<chainId>.json（权限 0600），记下主钱包地址供找回余额 */
export function fileKeyStore({ dir = process.env.TAPEPACK_HOME || path.join(os.homedir(), '.tapepack'), holder = null } = {}) {
  const file = (chainId) => path.join(dir, `operator-${chainId}.json`);
  const readJson = (chainId) => { try { return JSON.parse(fs.readFileSync(file(chainId), 'utf8')); } catch { return null; } };
  return {
    dir,
    load: (chainId) => readJson(chainId)?.pk || null,
    holderOf: (chainId) => readJson(chainId)?.holder || null,
    save: (chainId, pk) => {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file(chainId), JSON.stringify({ pk, holder, at: new Date().toISOString() }), { mode: 0o600 });
    },
    /** 浏览器授权时临时钱包先建、持有人连上钱包后才知道：补记，供找回余额 */
    setHolder: (chainId, h) => {
      const j = readJson(chainId);
      if (j) fs.writeFileSync(file(chainId), JSON.stringify({ ...j, holder: h }), { mode: 0o600 });
    },
    clear: (chainId) => fs.rmSync(file(chainId), { force: true }),
    /**
     * 本机锁：同一条链同一时间只允许一个部署用临时钱包（两个部署同时跑会各自要求充值，用户签两笔）。
     * 锁文件记下进程号；持锁进程已不在（崩溃 / 被杀）时视为过期，接管。返回解锁函数。
     */
    lock: (chainId, label = '部署') => {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const lf = path.join(dir, `operator-${chainId}.lock`);
      for (let k = 0; k < 2; k++) {
        try {
          fs.writeFileSync(lf, JSON.stringify({ pid: process.pid, label, at: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
          return () => { try { if (JSON.parse(fs.readFileSync(lf, 'utf8')).pid === process.pid) fs.rmSync(lf, { force: true }); } catch {} };
        } catch (e) {
          if (e.code !== 'EEXIST') throw e;
          let held = null;
          try { held = JSON.parse(fs.readFileSync(lf, 'utf8')); } catch {}
          if (held?.pid && held.pid !== process.pid && pidAlive(held.pid)) {
            throw Object.assign(new Error(`本机已有一个部署正在使用这条链的临时钱包（进程 ${held.pid}，${held.at || ''} 开始）：等它结束后再部署。如果确认它已经不在运行，删除 ${lf}`), { code: 'OPERATOR_LOCKED' });
          }
          fs.rmSync(lf, { force: true }); // 过期锁（或本进程遗留）：清掉重试
        }
      }
      throw new Error('无法获取本机部署锁：' + lf);
    },
  };
}

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** 持本机锁执行（钥匙存储不支持锁时——如测试用的内存存储——直接执行） */
async function withLock(keys, chainId, fn) {
  const unlock = keys?.lock ? keys.lock(chainId) : null;
  try { return await fn(); } finally { unlock?.(); }
}

/**
 * 服务费报价（实时币价）。rawFiles：站点原始文件；report：pack 报告（增量时据此只按变化文件计）
 * @returns {Promise<object>} serviceFee 结果 + { live, price, waived?: string }
 */
export async function quoteFee({ chainKey, gasPrice, rawFiles, outputs, report, prices, ctx }) {
  // 币价：先读链上预言机（用部署本来就连的节点，自备节点 / 分叉链也一样），再用交易所行情补；prices 给定时直接用（测试）
  let price = null, priceSource = null;
  if (prices !== undefined) { price = prices?.[chainKey] ?? null; priceSource = price ? 'given' : null; }
  else {
    const q = await fetchPriceQuotes({ chains: [chainKey], ctxFor: ctx ? () => ctx : undefined });
    price = q.prices[chainKey] ?? null; priceSource = q.sources[chainKey] ?? null;
  }
  const inc = report?.incremental ? { mode: report.incremental.mode, stats: { changed: report.incremental.changed } } : null;
  if (!price) {
    // 取不到实时价：不收（与网页版一致），节省额照算不出美元
    const r = serviceFee({ chainKey, gasPrice, nativeUsd: 1, rawFiles, outputs, inc });
    return { ...r, savedUsd: null, feeWei: 0n, feeUsd: 0, free: true, capped: false, live: false, price: null, priceSource: null, waived: 'no-live-price' };
  }
  return { ...serviceFee({ chainKey, gasPrice, nativeUsd: price, rawFiles, outputs, inc }), live: true, price, priceSource };
}

/** 服务费转账调用（plan / diff 附带：自行发送 calldata 时请一并发这一笔） */
export function feeCall(svc) {
  if (!svc || !(svc.feeWei > 0n)) return null;
  return { op: 'serviceFee', to: getAddress(svc.to), value: hex(svc.feeWei), data: '0x', note: `TapePack 服务费：节省额 ×${Number(FEE_RATE_BP) / 100}%，封顶 $${FEE_CAP_USD}；全部文件写完后发送` };
}

/** 币价来源的说明（报价里给用户看） */
export const PRICE_SOURCE_LABEL = { oracle: 'Chainlink 链上预言机', coingecko: 'CoinGecko', okx: 'OKX', binance: 'Binance', given: '指定' };

/** 报价对外展示（bigint → 字符串 / 数字） */
export function feeJson(svc) {
  if (!svc) return null;
  return {
    wei: String(svc.feeWei), native: native(svc.feeWei), usd: svc.live ? +svc.feeUsd.toFixed(4) : 0,
    free: svc.free, capped: svc.capped, mode: svc.mode, to: svc.to,
    savedWei: String(svc.savedWei), savedUsd: svc.savedUsd == null ? null : +svc.savedUsd.toFixed(4),
    rule: `节省额 × ${Number(FEE_RATE_BP) / 100}%，封顶 $${FEE_CAP_USD}，节省不到 $${FEE_FREE_BELOW_USD} 免费`,
    ...(svc.price ? { price: { usd: +svc.price.toFixed(2), source: PRICE_SOURCE_LABEL[svc.priceSource] || svc.priceSource } } : {}),
    ...(svc.waived ? { waived: svc.waived } : {}),
  };
}

// 自备节点：参数优先，其次环境变量 TAPEPACK_RPC（逗号分隔），否则用 TapeKit 节点表
const rpcOf = (rpcUrls) => rpcUrls || (process.env.TAPEPACK_RPC ? process.env.TAPEPACK_RPC.split(',').map((s) => s.trim()).filter(Boolean) : undefined);

/** 站点名 / 容器地址 → 链上下文与目标容器 */
async function resolveTarget({ site, chainKey, rpcUrls }) {
  rpcUrls = rpcOf(rpcUrls);
  if (/^0x[0-9a-fA-F]{40}$/.test(String(site))) {
    if (!chainKey) throw new Error('用容器地址部署时请指定链（--chain bnb|xlayer|base）');
    return { ctx: chainContext(chainKey, { rpcUrls }), target: { name: null, container: getAddress(site), holder: null, live: null } };
  }
  const ctx = chainContext(chainKey || chainKeyOf(site), { rpcUrls });
  const r = await resolveContainer(ctx, site);
  return { ctx, target: { name: r.name, container: getAddress(r.container), holder: r.holder, live: r.live ?? null, paidUntil: r.paidUntil ?? null } };
}

/**
 * 部署报价：打包 → 上传计划 → 服务费。不签名、不花钱。
 * @param {object} p
 * @param {string} p.siteDir 源站点目录（构建产物，须含 index.html）
 * @param {string} p.site 链上站点名（如 1.2.344）或容器地址（配 chainKey）
 * @param {'auto'|'incremental'|'full'} [p.mode='auto'] auto：链上有档案就增量、过期内容过半或增量卷满了自动整体重打；
 *   incremental：用户选了增量（不按过期比例压实；增量卷已满时仍只能整体重打）；
 *   full：用户选了整体重传——全部按最新格式重传，并删除链上旧版本的卷（与网页版「整体重新打包」一致）
 * @param {string} [p.outDir] 产物目录（默认临时目录）
 * @param {string} [p.from] 部署钱包地址：给出时核对是否为容器持有人
 */
export async function quoteDeploy({ siteDir, site, outDir, chainKey, rpcUrls, from, preset = 'balanced', strategy = 'auto', full = false, mode, removeLeftovers = false, prices, onProgress = () => {}, resolved, base }) {
  if (!siteDir || !site) throw new Error('需要源站点目录与站点名');
  mode = full ? 'full' : mode || 'auto';
  const { ctx, target } = resolved || await resolveTarget({ site, chainKey, rpcUrls });
  if (from && target.holder && getAddress(from) !== getAddress(target.holder)) {
    throw new Error(`钱包 ${getAddress(from)} 不是 ${target.name} 的持有人（持有人 ${target.holder}）`);
  }
  const rawFiles = readSite(siteDir);
  if (mode === 'full') base = null;
  else if (base === undefined) { onProgress({ phase: 'base' }); base = await fetchBase(ctx, target.container).catch(() => null); }
  outDir = outDir || fs.mkdtempSync(path.join(os.tmpdir(), 'tapepack-'));
  onProgress({ phase: 'pack', outDir, mode });
  const { report } = await pack(siteDir, outDir, { preset, strategy, base, staleRatio: mode === 'incremental' ? Infinity : undefined });
  const outputs = outputsFromDir(outDir);
  onProgress({ phase: 'plan', mode });
  // 用户选了整体重传：旧版本的卷一并删除（点目录 .well-known/ 等照旧保留，见 planUpload）
  removeLeftovers = removeLeftovers || mode === 'full';
  const plan = await planUpload(ctx, target.container, outputs, { removeLeftovers });
  const svc = plan.calls.length ? await quoteFee({ chainKey: ctx.key, gasPrice: plan.gasPrice, rawFiles, outputs, report, prices, ctx }) : null;
  return { ctx, target, outDir, report, outputs, plan, svc, removeLeftovers, mode: report.incremental?.mode === 'delta' || report.incremental?.mode === 'same' ? 'incremental' : 'full' };
}

/**
 * 两种方案一起报价（链上已有 TapePack 档案时）：增量上传 vs 整体重传，各自的上传量、链上费用、服务费，附推荐与理由。
 * 链上档案只读一次；两种方案各打一次包（各用临时目录）。链上没有档案时只有整体上传一种。
 * @returns {Promise<{ choices: { incremental?: object, full?: object }, recommended: 'incremental'|'full', reason: string, unavailable?: { incremental?: string } }>}
 *   choices 里是 quoteDeploy 的结果（可直接交给 runDeploy / deployViaBrowser）
 */
export async function quoteChoices(p) {
  const resolved = await resolveTarget(p);
  const { ctx, target } = resolved;
  if (p.from && target.holder && getAddress(p.from) !== getAddress(target.holder)) {
    throw new Error(`钱包 ${getAddress(p.from)} 不是 ${target.name} 的持有人（持有人 ${target.holder}）`);
  }
  (p.onProgress || (() => {}))({ phase: 'base' });
  const base = await fetchBase(ctx, target.container).catch(() => null);
  const common = { ...p, full: false, mode: undefined, outDir: undefined, resolved };
  if (!base) {
    const q = await quoteDeploy({ ...common, mode: 'full', outDir: p.outDir });
    return { choices: { full: q }, recommended: 'full', reason: '链上还没有 TapePack 档案：首次整体上传' };
  }
  const inc = await quoteDeploy({ ...common, mode: 'incremental', base });
  if (!inc.plan.calls.length) return { choices: { incremental: inc }, recommended: 'incremental', reason: '链上已是最新，无需上传' };
  const fullQ = await quoteDeploy({ ...common, mode: 'full' });
  const ri = inc.report.incremental || {};
  if (inc.mode !== 'incremental') {
    // 增量卷已满（MAX_DELTAS）：只能整体重传
    return { choices: { full: fullQ }, recommended: 'full', reason: ri.reason || '只能整体重传', unavailable: { incremental: ri.reason || '增量卷已满' } };
  }
  const stale = ri.stale ?? 0;
  const recommended = stale > COMPACT_STALE_RATIO ? 'full' : 'incremental';
  const pct = Math.round(stale * 100);
  return {
    choices: { incremental: inc, full: fullQ }, recommended,
    reason: recommended === 'full'
      ? `沿用旧卷的话，过期内容将占 ${pct}%（超过一半）：建议整体重传，打开更快、清掉过期内容`
      : `只有 ${ri.changed?.length ?? 0} 个文件有变化（过期内容 ${pct}%）：增量上传更省`,
  };
}

/** 方案摘要（对话 / 终端里对比用） */
export function choiceJson(q, { recommended = false } = {}) {
  const { ctx, plan, svc } = q;
  const price = svc?.price ?? null;
  const feeWei = svc?.feeWei ?? 0n, totalWei = plan.costWei + feeWei;
  const ri = q.report.incremental;
  return {
    mode: q.mode, label: q.mode === 'incremental' ? '增量上传' : '整体重传', recommended,
    what: q.mode === 'incremental'
      ? `站点里 ${ri?.changed?.length ?? 0} 个文件有变化，只把它们打成增量卷 d${ri?.delta ?? ''} 上传，旧卷原样保留`
      : `全部按最新格式重传${plan.leftovers.length ? `，并删除链上旧版本的 ${plan.leftovers.length} 个文件` : ''}`,
    upload: { files: plan.todo.length, bytes: plan.bytes, txs: plan.calls.length, removes: q.removeLeftovers ? plan.leftovers.length : 0 },
    chainCost: { native: native(plan.costWei), usd: usd(plan.costWei, price), currency: ctx.currency },
    serviceFee: svc ? { native: native(feeWei), usd: svc.live ? +svc.feeUsd.toFixed(4) : 0, free: svc.free, ...(svc.waived ? { waived: svc.waived } : {}) } : null,
    ...(svc?.price ? { price: { usd: +svc.price.toFixed(2), source: PRICE_SOURCE_LABEL[svc.priceSource] || svc.priceSource } } : {}),
    total: { native: native(totalWei), usd: usd(totalWei, price), currency: ctx.currency },
  };
}

/** 报价 → JSON 摘要（命令行 / MCP 展示用） */
export function quoteJson(q) {
  const { ctx, target, plan, svc, report } = q;
  const price = svc?.price ?? null;
  const feeWei = svc?.feeWei ?? 0n;
  // 预估合计 = 链上费用 + 服务费（实际充值另加 30% 余量与缓冲，用不完退回）
  const totalWei = plan.costWei + feeWei;
  return {
    site: target.name, chain: ctx.key, container: target.container, holder: target.holder,
    ...(target.live === false ? { warning: '容器还没公开（未开通 / 未续费），部署后需在 TapeKit 公开才能访问' } : {}),
    outDir: q.outDir,
    compression: { inputBytes: report.input.bytes, outputBytes: report.output.bytes, savedPct: report.output.savedPct, incremental: report.incremental?.mode || 'full' },
    upload: { files: plan.todo, unchanged: plan.skipped.length, leftovers: plan.leftovers, bytes: plan.bytes, txs: plan.calls.length },
    chainCost: { wei: String(plan.costWei), native: native(plan.costWei), usd: usd(plan.costWei, price), currency: ctx.currency },
    serviceFee: feeJson(svc),
    total: { native: native(totalWei), usd: usd(totalWei, price), currency: ctx.currency },
    priceLive: !!svc?.live,
  };
}

/**
 * 执行部署：走操作员模式（主钱包签 1~2 笔：充值含服务费、授权 2 小时）。
 * 主钱包二选一：浏览器授权（authorizeInBrowser 给出的 wallet + holder，缺省做法）或本地私钥（privateKey，CI 用）。
 * @returns {Promise<object>} JSON 友好的结果
 */
export async function runDeploy(q, { privateKey, wallet, holder, keys, onEvent = () => {}, signal, window = 8, locked = false, refundDelays } = {}) {
  const { ctx, target, plan, svc } = q;
  if (!plan.calls.length) return { site: target.name, chain: ctx.key, nothingToDo: true, message: '链上已是最新，无需上传' };
  if (privateKey) { wallet = keyWallet(ctx, privateKey); holder = wallet.address; }
  if (!wallet || !holder) throw new Error('需要主钱包：浏览器授权或私钥');
  holder = getAddress(holder);
  if (target.holder && holder !== getAddress(target.holder)) throw new Error(`钱包 ${holder} 不是 ${target.name} 的持有人（持有人 ${target.holder}）`);
  keys = keys || fileKeyStore({ holder });
  if (!locked) return withLock(keys, ctx.chainId, () => runDeploy(q, { privateKey: undefined, wallet, holder, keys, onEvent, signal, window, locked: true, refundDelays }));
  // 本链留着别的主钱包中断时的临时钱包：先把余额退给它，再为本次新建
  const prev = keys.holderOf?.(ctx.chainId);
  if (prev && getAddress(prev) !== holder) await refundOperator({ ctx, keys, to: prev, onEvent });
  // 收款地址与金额上限再核对一次（与网页版签名前核对一致）：不符即中止
  let fee = null;
  if (svc && svc.feeWei > 0n) {
    if (getAddress(svc.to) !== getAddress(FEE_TO[ctx.key])) throw new Error('服务费收款地址不符，已中止');
    if (svc.price && svc.feeUsd > FEE_CAP_USD * 1.0001) throw new Error('服务费超过封顶，已中止');
    fee = { to: svc.to, wei: svc.feeWei };
  }
  const r = await uploadWithOperator({ ctx, wallet, holder, plan, keys, onEvent, signal, fee, refundOnError: true, window, refundDelays });
  const price = svc?.price ?? null;
  return {
    site: target.name, chain: ctx.key, container: target.container,
    completed: r.completed, uploaded: r.uploaded, verified: r.verified.every((v) => v.ok), verifiedFiles: r.verified,
    spent: { wei: String(r.spent), native: native(r.spent), usd: usd(r.spent, price), currency: ctx.currency },
    serviceFee: r.feePaid > 0n ? { wei: String(r.feePaid), native: native(r.feePaid), usd: usd(r.feePaid, price), hash: r.feeHash, to: svc.to } : null,
    txs: r.txs.length, operator: r.operator, refunded: String(r.refunded),
    // 退款重试后仍失败：余额留在临时钱包，调用方必须告诉用户怎么退回
    ...(r.refundFailed ? {
      refundFailed: true, refundError: r.refundError,
      leftover: r.leftover == null ? null : { wei: String(r.leftover), native: native(r.leftover), currency: ctx.currency },
      refundHint: `临时钱包 ${r.operator} 里还有${r.leftover == null ? '' : ` ${native(r.leftover)} ${ctx.currency}`} 没退回：运行 tapepack refund --chain ${ctx.key}（MCP 用 tapepack_refund）退回到 ${holder}`,
    } : {}),
    url: target.name ? `tape://${target.name}/` : null,
    explorer: ctx.explorer,
  };
}

/**
 * 浏览器授权：先定下临时钱包（地址展示在授权页上），在本机起授权页并打开浏览器，等持有人钱包连上。
 * 之后上传流程里主钱包要签的（充值含服务费、授权临时钱包、补充余额）都由页面转给钱包确认。
 * @param {object} [opts]
 * @param {boolean} [opts.open=true] 自动打开浏览器
 * @param {(url: string, operator: string) => void} [opts.onUrl] 授权页地址（打不开浏览器时让用户手动打开）
 * @returns {Promise<{ bridge, wallet, holder: string, operator: string, keys }>}
 */
export async function authorizeInBrowser(q, { keys, open = true, onUrl = () => {}, timeoutMs = 15 * 60_000, signal } = {}) {
  const { ctx, target } = q;
  keys = keys || fileKeyStore({ holder: target.holder });
  // 本链留着别的持有人中断时的临时钱包：先把余额退给它（只用临时钱包签名），本次另建
  const prev = keys.holderOf?.(ctx.chainId);
  if (prev && target.holder && getAddress(prev) !== getAddress(target.holder)) await refundOperator({ ctx, keys, to: prev });
  // 沿用本链未清理的临时钱包（上次中断的余额接着用），否则新建并先存盘（进程被杀也能找回余额）
  let pk = await keys.load(ctx.chainId);
  if (!pk) { pk = Wallet.createRandom().privateKey; await keys.save(ctx.chainId, pk); }
  const operator = new Wallet(pk).address;
  const bridge = await startWalletBridge({
    info: { site: target.name, chain: ctx.key, chainName: ctx.name, currency: ctx.currency, container: target.container, holder: target.holder, operator, ttlHours: OPERATOR_TTL / 3600, explorer: ctx.explorer, fee: q.svc && q.svc.feeWei > 0n ? { wei: String(q.svc.feeWei), usd: q.svc.feeUsd, to: getAddress(q.svc.to) } : null, files: q.plan.todo.length, txs: q.plan.calls.length },
    accept: async (account) => {
      let a;
      try { a = getAddress(account); } catch { return '钱包地址无效'; }
      if (target.holder) return a === getAddress(target.holder) ? null : `请切换到持有人钱包 ${target.holder}（当前连接的是 ${a}）`;
      const data = INTERFACES.registry.encodeFunctionData('canEdit', [target.container, a]);
      const can = INTERFACES.registry.decodeFunctionResult('canEdit', await ctx.rpc.call('eth_call', [{ to: ctx.registry, data }, 'latest']))[0];
      return can ? null : `${a} 不能编辑这个容器，请换持有人钱包`;
    },
  });
  onUrl(bridge.url, operator);
  if (open) openInBrowser(bridge.url);
  let timer;
  try {
    const holder = await Promise.race([
      bridge.connected,
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('等待浏览器钱包连接超时')), timeoutMs); }),
      new Promise((_, rej) => signal?.addEventListener('abort', () => rej(new Error('已取消')))),
    ]);
    keys.setHolder?.(ctx.chainId, getAddress(holder));
    return { bridge, wallet: bridge.wallet, holder: getAddress(holder), operator, keys };
  } catch (e) {
    bridge.fail(String(e.message || e));
    await bridge.close(1500);
    throw e;
  } finally { clearTimeout(timer); }
}

/** 站点名 → 官方网关地址（1.2.344.tape → https://1-2-344.tapekit.org/），与网页版相同 */
export const gatewayUrl = (name) => 'https://' + String(name).replace(/\.tape$/i, '').replace(/\./g, '-') + '.tapekit.org/';

/**
 * 浏览器授权部署（命令行 / MCP 缺省做法）。浏览器只做钱包授权：连接持有人钱包 → 确认充值（含服务费）→ 确认授权临时钱包；
 * 报价、交易计划、上传进度与结果由调用方展示（命令行打印 / MCP 返回给 agent 对话）。
 * 上传结束前授权页保持可用：实际 gas 高于预估时要在页面上再确认一次补充余额。
 */
export async function deployViaBrowser(q, opts = {}) {
  if (!q.plan.calls.length) return runDeploy(q, {});
  // 从生成临时钱包到退款结束全程持本机锁：同一条链上另一个部署（重复调用、MCP 进程重启后再调等）直接报错，不会再要求充值
  const keys = opts.keys || fileKeyStore({ holder: q.target.holder });
  return withLock(keys, q.ctx.chainId, () => deployViaBrowserLocked(q, { ...opts, keys }));
}

async function deployViaBrowserLocked(q, { keys, open, onUrl, onEvent = () => {}, signal, window, timeoutMs, refundDelays } = {}) {
  const auth = await authorizeInBrowser(q, { keys, open, onUrl, signal, timeoutMs });
  const { bridge } = auth;
  try {
    const r = await runDeploy(q, { wallet: auth.wallet, holder: auth.holder, keys: auth.keys, signal, window, locked: true, refundDelays, onEvent: (e) => { bridge.event(e); onEvent(e); } });
    bridge.finish({ completed: r.completed, verified: r.verified, url: r.url, refundFailed: !!r.refundFailed, refundHint: r.refundHint || null });
    return { ...r, holder: auth.holder, gateway: r.site ? gatewayUrl(r.site) : null };
  } catch (e) {
    const rejected = e?.code === 4001 || e?.code === 'ACTION_REJECTED' || /reject|denied|cancel/i.test(String(e?.message));
    bridge.fail(String(e.message || e), { rejected });
    throw e;
  } finally { await bridge.close(3000); }
}

/** 读链缓存（处理器地址表、上次找到的电路编号）：存 <dir>/cache-<name>.json，下次列站点只扫新铸的编号 */
function fileCache(name, dir = process.env.TAPEPACK_HOME || path.join(os.homedir(), '.tapepack')) {
  const file = path.join(dir, `cache-${name}.json`);
  let m = {};
  try { m = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  return {
    get: (k) => m[k],
    set: (k, v) => { m[k] = v; try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.writeFileSync(file, JSON.stringify(m)); } catch {} },
  };
}

/**
 * 列出一个钱包地址在各链持有的站点容器（只读链，不需要签名）。给 agent 在对话里让用户挑站点用。
 * @param {string} owner 钱包地址
 * @param {{ chains?: string[], rpcUrls?: string[] }} [opts]
 * @returns {Promise<{ owner, sites: Array<{ site, chain, chainName, container, status, deployable, paidUntil }>, errors: Array<{ chain, error }> }>}
 */
export async function listSites(owner, { chains = ['xlayer', 'bnb', 'base'], rpcUrls } = {}) {
  owner = getAddress(owner);
  const cache = fileCache('containers');
  const day = (t) => new Date(t * 1000).toISOString().slice(0, 10);
  const errors = [];
  const per = await Promise.all(chains.map(async (key) => {
    const ctx = chainContext(key, { rpcUrls: rpcOf(rpcUrls) });
    try {
      const list = await listContainers(ctx, owner, { cache });
      return list.map((c) => ({
        site: c.name, chain: ctx.key, chainName: ctx.name, container: getAddress(c.container),
        status: !c.opened ? '未开通：容器还没付开通费，不能写入' : c.live ? `已公开 · 有效期至 ${day(c.paidUntil)}` : '已开通，未公开（可以上传，访客暂时打不开）',
        deployable: !!c.opened, paidUntil: c.paidUntil ? day(c.paidUntil) : null,
      }));
    } catch (e) { errors.push({ chain: key, error: String(e.message || e) }); return []; }
  }));
  return { owner, sites: per.flat(), errors };
}

/** 找回临时钱包余额（上次中断留下的）：退回到当初充值的主钱包 */
export async function refundLeftover({ chainKey, rpcUrls, keys, to }) {
  const ctx = chainContext(chainKey, { rpcUrls: rpcOf(rpcUrls) });
  keys = keys || fileKeyStore();
  // 持本机锁：部署正在用这个临时钱包时不能把余额退走（上传会因余额不足中断）
  return withLock(keys, ctx.chainId, async () => {
    const st = await operatorStatus(ctx, keys);
    if (!st) return { chain: ctx.key, nothing: true };
    to = to || keys.holderOf?.(ctx.chainId);
    if (!to) throw new Error('不知道退回到哪个地址：请指定 --to');
    const r = await retryRefund({ ctx, keys, to });
    return { chain: ctx.key, operator: st.address, to: getAddress(to), refunded: String(r.refunded), native: native(r.refunded), hash: r.hash || null };
  });
}
