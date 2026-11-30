// 链上站点读取：基于 vendored TapeKit 内核（MIT，零依赖，见 vendor/tapekit/）。
// 用于 inspect（现状盘点）与 diff（增量更新计划）——只读，不签名不花钱。

import { createHash } from 'node:crypto';
import { createKernel } from '../../vendor/tapekit/kernel.js';
import { NETWORKS, BSC_MAINNET } from '../../vendor/tapekit/config.js';
import { buildDeployPlan } from './deploy-plan.mjs';
import { chainById } from './chains.mjs';
import { estimateGasForFiles } from './estimate.mjs';
import { isDotPath } from './external.mjs';

const sha256Hex = (u8) => '0x' + createHash('sha256').update(u8).digest('hex');

export function makeKernel() {
  return createKernel(); // 多链内核：名字带区号自动选链，容器地址全链并查
}

/**
 * 盘点一个链上站点：清单 + 每文件 size/sha/updatedAt + 成本估算。
 * input 支持：链上名字（4246.0 或 1.2.344）/ 容器地址 / 处理器合约#ID（与内核 parseInput 一致）
 */
export async function inspectSite(input, opts = {}) {
  const kernel = opts.kernel || makeKernel();
  const res = await kernel.resolve(input, { fresh: !!opts.fresh });
  if (res.status !== 'ok') {
    const e = new Error(`site status: ${res.status}`);
    e.detail = res;
    throw e;
  }
  const site = await kernel.openSite(res);
  const man = site.manifest;
  // 内核 site.info(p) 是单路径接口；并发逐查（内部各自合并成批请求）
  const infos = await Promise.all(man.paths.map((p) => site.info(p)));
  const files = man.paths.map((p, i) => {
    const f = infos[i];
    return { path: p, size: f?.size ?? 0, chunks: f?.chunkCount ?? 0, sha: f?.sha ?? null, updatedAt: f?.updatedAt ?? 0 };
  });
  const bytes = files.reduce((s, f) => s + f.size, 0);
  return {
    input, name: res.name, container: res.container, chainId: res.chainId,
    fallback: man.fallback, files, fileCount: files.length, bytes,
    gasEstimate: estimateGasForFiles(files.map((f) => ({ path: f.path, bytes: new Uint8Array(f.size) }))),
  };
}

/**
 * 增量更新计划：本地 TapePack 产物 vs 链上现状。
 * 返回 { same, changed, added, removed, plan }——plan 只含需要上链的调用（putFile/appendChunk/removeFile）。
 */
export async function diffSite(localOutputs, siteInput, opts = {}) {
  const remote = await inspectSite(siteInput, opts);
  const remoteBy = new Map(remote.files.map((f) => [f.path, f]));
  const localBy = new Map(localOutputs.map((o) => [o.path, o]));

  const same = [], changed = [], added = [];
  for (const o of localOutputs) {
    const r = remoteBy.get(o.path);
    // 增量保留卷：链上已有即算相同（不上传、不删除）；链上没有说明基准与链上不符
    if (o.keep) {
      if (!r || r.chunks === 0) throw new Error(`增量保留卷 ${o.path} 不在链上：基准与链上现状不符，请以链上为基准重新打包`);
      same.push({ path: o.path, bytes: r.size, kept: true });
      continue;
    }
    const localSha = sha256Hex(o.bytes);
    if (!r || r.chunks === 0) added.push({ path: o.path, bytes: o.bytes.length });
    else if (r.sha?.toLowerCase() === localSha.toLowerCase() && r.size === o.bytes.length) same.push({ path: o.path, bytes: o.bytes.length });
    else changed.push({ path: o.path, bytes: o.bytes.length, wasBytes: r.size });
  }
  // 点开头的目录（.well-known/ 等）不进档案、别的程序直接读：不列入删除，单独报出
  const extra = remote.files.filter((f) => f.chunks > 0 && !localBy.has(f.path));
  const removed = extra.filter((f) => !isDotPath(f.path)).map((f) => ({ path: f.path, bytes: f.size }));
  const keptDot = extra.filter((f) => isDotPath(f.path)).map((f) => f.path);

  const needsUpload = localOutputs.filter((o) => changed.some((c) => c.path === o.path) || added.some((a) => a.path === o.path));
  const plan = buildDeployPlan(needsUpload, remote.container, {
    remove: removed.map((r) => r.path),
    fallback: opts.fallback,
    registry: chainById(remote.chainId)?.registry,
  });
  return {
    site: { input: siteInput, name: remote.name, container: remote.container, chainId: remote.chainId },
    same, changed, added, removed, keptDot,
    updateBytes: needsUpload.reduce((s, o) => s + o.bytes.length, 0),
    fullBytes: localOutputs.reduce((s, o) => s + o.bytes.length, 0),
    plan,
    planGas: estimateGasForFiles(needsUpload.map((o) => ({ path: o.path, bytes: o.bytes }))),
  };
}
