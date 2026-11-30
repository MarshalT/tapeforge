// 档案装配编排（浏览器 / Node 共用，pack.mjs 与 web 的 pipeline.js 都走这里，保证产物一致）：
// 首屏分类 → 整体分卷或增量分层 → 按加载策略决定是否内嵌首屏卷（strategy.mjs）。

import { buildOutputs, BOOT_PATH, G_LAZY, LAZY_RUNTIME_MARK } from './assemble.mjs';
import { classifyLazy } from './firstscreen.mjs';
import { planDelta } from './incremental.mjs';
import { planEmbed } from './strategy.mjs';

/**
 * @param {Array<{ path: string, bytes: Uint8Array }>} splitFiles 已优化、已分片、含渲染段的站点文件
 * @param {{ gzip, gunzip?, single?: boolean, base?: object | null, lazy?: boolean | Set<string>,
 *           embedMax?: number, costRatio?: number, pages?: boolean, lazyTextMin?: number, lazyStoredMin?: number, staleRatio?: number }} opts
 *   single：整站内嵌进 index.html（不分延后卷、不做增量）
 *   base：现有档案（增量，见 incremental.planDelta）；lazy：false 关闭首屏分卷，Set 指定延后路径（strategy.planLazy），缺省自动分类
 *   embedMax：入口内嵌首屏卷的总字节上限（0 = 不内嵌）；costRatio：内嵌多花的 gas 占比上限（见 strategy.planEmbed）
 *   staleRatio：过期内容超过多少就整体重打（缺省 incremental.COMPACT_STALE_RATIO；Infinity = 用户选了增量，不按过期比例压实）
 * @returns {Promise<{ outputs: object[], groups: Array, embedded: object[], incremental: object | null, lazy: Set<string>,
 *           baseFile: Set<string> | undefined, embedPlan: object }>}
 *   outputs：要上链的卷（不含入口、不含已内嵌的卷）；embedded：本次内嵌进入口的卷（校验用）；
 *   baseFile：交给 renderEntries（多页站点 tpk-base.js 里放哪些卷）
 */
export async function assembleArchive(splitFiles, opts) {
  const { gzip, gunzip, single = false } = opts;
  const lazy = single || opts.lazy === false ? new Set() : opts.lazy instanceof Set ? opts.lazy : classifyLazy(splitFiles);
  const sizes = { lazy, lazyTextMin: opts.lazyTextMin, lazyStoredMin: opts.lazyStoredMin };
  const incremental = opts.base && !single ? await planDelta(splitFiles, opts.base, { gzip, gunzip, staleRatio: opts.staleRatio, ...sizes }) : null;
  const layered = incremental && incremental.mode !== 'full';
  const built = layered ? incremental : await buildOutputs(splitFiles, { gzip, ...sizes });
  // 增量且基准的首屏卷已全部内嵌：沿用（否则更新后打开反而多读一次链）
  const continuing = layered && opts.base.groups.every((g) => g[1] & G_LAZY || g[2]);
  const r = planEmbed(built, { files: splitFiles, single, embedMax: opts.embedMax, costRatio: opts.costRatio, pages: opts.pages, continuing });
  const baseFile = layered ? opts.base.baseFile || new Set() : r.baseFile;
  // 有延后卷就必须配带延后支持的渲染段（否则延后卷里的文件永远等不到）
  const boot = splitFiles.find((f) => f.path === BOOT_PATH);
  if (boot && r.groups.some((g) => g[1] & G_LAZY && !g[2]) && !new TextDecoder().decode(boot.bytes).includes(LAZY_RUNTIME_MARK)) {
    throw new Error('渲染段缺少延后卷支持：renderBootJs 需要 lazy: true（增量基准里有延后卷时）');
  }
  return { outputs: r.outputs, groups: r.groups, embedded: r.embedded, incremental, lazy, baseFile, embedPlan: r.plan };
}
