// 加载策略（零依赖、双端）：每个站点按自己的体量决定要不要开加载提速，而不是一刀切。
//
// 两项加载提速都要多付一点 gas，而且只在真能缩短首屏时才有用：
//   - 首屏分卷：渲染段多带延后支持（gzip 后约 1.35KB），可能多一个链上文件；
//   - 首屏卷内嵌：base64 多 1/3 字节（少一个链上文件的固定开销）。
// 这笔钱对大站（图片多、整站几百 KB 起）只是零头，对几 KB 的小站却是一大截。所以按「多花的 gas 占整站上链 gas
// 的比例」决定：不超过 costRatio（缺省 5%）才开，否则这项让位给省 gas（小站本来读链次数就少）；首屏分卷另要求
// 真能缩短首屏（例如 Vite 应用的主包本来就是最慢的一卷，把路由图片挪走也不会更快，就不分）。
//
// 策略档：auto（缺省，按比例自动选）/ speed（加载优先，总是开）/ gas（省钱优先，都不开）。

import { classifyLazy } from './firstscreen.mjs';
import { splitGroups, embedVolumes, LAZY_TEXT_MIN, LAZY_STORED_MIN, G_LAZY } from './assemble.mjs';
import { estimateGasForFiles } from './estimate.mjs';

export const COST_RATIO = 0.05;
/** 首屏分卷至少要让首屏最慢的那一卷少这么多字节才算有收益（首屏卷并行取，只有最慢的那卷决定等多久） */
export const LAZY_GAIN_MIN = 16_000;
/** 渲染段延后支持 gzip 后的字节数（实测 1.34KB，见 BENCHMARK「加载速度」） */
export const LAZY_RUNTIME_BYTES = 1350;
/** 估算用的入口体积：单页 index.html / 多页 tpk-loader.js 的引导段，多页每页入口 */
const ENTRY_BYTES = 3600, PAGE_BYTES = 360;
/** 渲染段（档案内）体积粗估；调用方没给文本组 gzip 后的实际大小时按这个压缩比估。只用于算比例，不进产物 */
const BOOT_BYTES = 2500, TEXT_GZIP_RATIO = 2.5;

const gasOf = (sizes) => Number(estimateGasForFiles(sizes.map((n, i) => ({ path: String(i), bytes: { length: Math.round(n) } }))).gasTotal);
const sum = (a) => a.reduce((s, f) => s + f.bytes.length, 0);
const byteGas = (n) => gasOf([n]) - gasOf([0]); // 已有文件里多 n 字节
const fileGas = () => gasOf([0]);               // 多一个链上文件的固定开销
const isMulti = (files, pages) => pages ?? files.filter((f) => /\.html?$/i.test(f.path)).length > 1;
const entrySizes = (files, pages) => {
  const n = files.filter((f) => /\.html?$/i.test(f.path)).length;
  return isMulti(files, pages) ? [ENTRY_BYTES, ...Array(n).fill(PAGE_BYTES)] : [ENTRY_BYTES];
};

/** 策略档 → 打包选项（显式的 lazy / embedMax / costRatio 优先） */
export function strategyOptions(opts = {}) {
  const mode = opts.strategy || 'auto';
  if (!['auto', 'speed', 'gas'].includes(mode)) throw new Error('strategy 只能是 auto / speed / gas：' + mode);
  return {
    mode,
    lazy: opts.lazy ?? (mode === 'gas' ? false : undefined),
    embedMax: opts.embedMax ?? (mode === 'gas' ? 0 : undefined),
    costRatio: opts.costRatio ?? (mode === 'speed' ? Infinity : COST_RATIO),
  };
}

/**
 * 首屏分卷要不要开（渲染段生成前就要定：没有延后卷的站点剥离延后支持）。
 * @param {Array<{ path, bytes }>} files 已优化的站点文件
 * @param {{ lazy?: boolean | Set<string>, lazyTextMin?, lazyStoredMin?, costRatio?: number, pages?: boolean, textGzBytes?: number }} [opts]
 *   textGzBytes：文本组整体 gzip 后的字节数（调用方算好传入，更准；缺省按压缩比估）
 * @returns {{ on: boolean, lazy: Set<string> | false, reason: 'off'|'none'|'cost'|'ok', gas?: number, ratio?: number, bytes?: number }}
 *   gas / ratio：分卷多花的 gas 及其占整站上链 gas 的比例
 *   lazy 交给 assembleArchive；reason：off 关闭 / none 没有值得延后的内容 / no-gain 首屏最慢的一卷不会变快 /
 *   cost 多花的 gas 占比太高 / ok 开启（speed 档只看有没有可延后的内容）
 */
export function planLazy(files, opts = {}) {
  if (opts.lazy === false) return { on: false, lazy: false, reason: 'off' };
  const set = opts.lazy instanceof Set ? opts.lazy : classifyLazy(files);
  const all = splitGroups(files), later = splitGroups(files.filter((f) => set.has(f.path)));
  const text = sum(later.text) >= (opts.lazyTextMin ?? LAZY_TEXT_MIN) ? sum(later.text) : 0;
  const stored = sum(later.stored) >= (opts.lazyStoredMin ?? LAZY_STORED_MIN) ? sum(later.stored) : 0;
  if (!text && !stored) return { on: false, lazy: set, reason: 'none' };
  // 不分卷时的上链 gas（文本按 gzip 粗估）；分卷多出：延后支持的字节（进首屏文本卷）+ 新增的卷文件
  // （延后文本卷总是多一个文件；延后存储卷只在首屏还剩存储文件时多一个，否则只是 g1 换名为 g3）
  const gz = sum(all.text) ? (opts.textGzBytes ?? sum(all.text) / TEXT_GZIP_RATIO) / sum(all.text) : 0; // 文本每字节压缩后
  const textVol = BOOT_BYTES + sum(all.text) * gz, storedVol = sum(all.stored);
  const base = gasOf([...entrySizes(files, opts.pages), textVol, ...(storedVol ? [storedVol] : [])]);
  const auto = Number.isFinite(opts.costRatio ?? COST_RATIO);
  // 首屏卷并行取，等待时间由最慢的一卷决定：分卷前后它少了多少字节
  const gain = Math.max(textVol, storedVol) - Math.max(textVol - text * gz, storedVol - stored);
  if (auto && gain < LAZY_GAIN_MIN) return { on: false, lazy: false, reason: 'no-gain', gain: Math.round(gain) };
  const extraFiles = (text ? 1 : 0) + (stored && storedVol > stored ? 1 : 0);
  const extra = byteGas(LAZY_RUNTIME_BYTES) + extraFiles * fileGas();
  const ratio = extra / base;
  if (ratio > (opts.costRatio ?? COST_RATIO)) return { on: false, lazy: false, reason: 'cost', gas: extra, ratio };
  return { on: true, lazy: set, reason: 'ok', gas: extra, ratio, bytes: text + stored };
}

/**
 * 首屏卷内嵌（装配后定，此时卷的真实字节已知）。候选 = embedVolumes 的加载优先方案（首屏卷全部内嵌）；
 * 与不内嵌相比多出的 gas，占比超过 costRatio 就不内嵌。增量时沿用基准的布局（不再比较）。
 * @param {{ outputs, groups }} built 分卷结果
 * @param {{ files, single?: boolean, embedMax?: number, costRatio?: number, pages?: boolean, continuing?: boolean }} opts
 *   continuing：增量且基准的首屏卷已内嵌——保持内嵌，否则更新后打开反而多读一次链
 * @returns {{ outputs, groups, embedded, baseFile: Set<string> | undefined, plan: { on, reason, gas?, ratio? } }}
 *   baseFile：整体打包时多页站点放进 tpk-base.js 的卷（增量时调用方改用基准的）
 *   plan.on：首屏卷是否全部内嵌；reason：ok / cost（多花的 gas 占比太高）/ too-big / off / continuing / single
 */
export function planEmbed(built, opts) {
  if (opts.single) return { ...embedVolumes(built.outputs, built.groups, { all: true }), plan: { on: true, reason: 'single' } };
  const speed = embedVolumes(built.outputs, built.groups, { max: opts.embedMax });
  const whole = (r) => r.groups.every((g) => g[1] & G_LAZY || g[2]); // 首屏卷全部内嵌（打开时不再为首屏读链）
  const none = (plan) => ({ outputs: built.outputs, groups: built.groups, embedded: [], baseFile: new Set(), plan: { on: whole(built), ...plan } });
  if (opts.continuing) return { ...speed, baseFile: undefined, plan: { on: whole(speed), reason: 'continuing' } };
  if (!speed.embedded.length) return none({ reason: opts.embedMax === 0 ? 'off' : 'too-big' });
  const files = opts.files;
  // 两种布局的上链 gas：链上卷 + 入口（内嵌的 base64 算进单页 index.html；多页多一个 tpk-base.js）
  const b64 = speed.groups.reduce((s, g) => s + (typeof g[2] === 'string' ? g[2].length : 0), 0);
  const chainVols = (r) => r.outputs.filter((o) => o.bytes && !o.keep).map((o) => o.bytes.length);
  const entries = entrySizes(files, opts.pages);
  const base = gasOf([...entries, ...chainVols(built)]);
  const withEmbed = isMulti(files, opts.pages) ? [...entries, b64] : [entries[0] + b64, ...entries.slice(1)];
  const extra = gasOf([...withEmbed, ...chainVols(speed)]) - base, ratio = extra / base;
  if (ratio > (opts.costRatio ?? COST_RATIO)) return none({ reason: 'cost', gas: extra, ratio });
  return { ...speed, baseFile: new Set(speed.embedded.map((o) => o.path)), plan: { on: true, reason: 'ok', gas: extra, ratio } };
}

/**
 * 报告用的策略摘要。priority：gas = 有加载提速因多花的 gas 占比太高而没开（小站，省钱优先）；
 * speed = 开了加载提速；none = 没有可做的（首屏卷太大、没有可延后的内容等）。
 */
export function strategySummary(mode, lazyPlan, embedPlan) {
  const pick = (p) => p && { on: !!p.on, reason: p.reason, ...(p.gas != null ? { gas: Math.round(p.gas), ratio: +p.ratio.toFixed(4) } : {}) };
  const lazy = pick(lazyPlan), embed = pick(embedPlan);
  const priority = [lazy, embed].some((p) => p?.reason === 'cost') ? 'gas' : [lazy, embed].some((p) => p?.on) ? 'speed' : 'none';
  return { mode, priority, costRatio: mode === 'speed' ? null : COST_RATIO, lazy, embed };
}
