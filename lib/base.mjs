// 增量基准：从链上现有档案取回卷表与必要的卷字节，供打包器按增量方式装配。
// 只读，不签名、不发交易；不是 TapePack 站点或单文件模式时返回 null。

import { chainContext, fetchBase } from './upstream/onchain.mjs';

/**
 * @param {{ container:string, chainKey?:string, rpcUrl?:string,
 *   onProgress?:(p:{phase:string,path?:string})=>void }} p
 * @returns {Promise<{groups:any[], volumes:any[], baseFile:Set<string>, downloaded:number, skipped:number}|null>}
 */
export async function fetchChainBase({ container, chainKey = 'xlayer', rpcUrl, onProgress }) {
  const ctx = chainContext(chainKey, rpcUrl ? { rpcUrls: [rpcUrl] } : {});
  return fetchBase(ctx, container, { onProgress });
}
