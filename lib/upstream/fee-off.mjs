// 收费层已移除（TapeForge 分支）：保留 @tapepack/core 的 fee 接口形状，
// 但服务费恒为 0，不生成任何转账，也不读取收款地址。
// 上游 deploy-run.mjs 通过 `svc.feeWei > 0n` 判断是否收款，这里的返回值永远是 0，
// 因此上传流程不会出现 serviceFee 转账，钱包充值也不含服务费。

const ZERO = '0x0000000000000000000000000000000000000000';

export const FEE_RATE_BP = 0n;      // 0%
export const FEE_CAP_USD = 0;
export const FEE_FREE_BELOW_USD = 0;
export const FEE_TO = { bnb: ZERO, xlayer: ZERO, base: ZERO };

/**
 * 与上游同名同参，但永远返回"免费"。
 * @returns {{mode:string, rawCount:number, rawGas:bigint, packedGas:bigint,
 *   savedWei:bigint, savedUsd:number, feeWei:bigint, feeUsd:number,
 *   free:boolean, capped:boolean, to:string}}
 */
export function serviceFee({ inc = null } = {}) {
  return {
    mode: inc?.mode === 'delta' ? 'delta' : 'full',
    rawCount: 0,
    rawGas: 0n,
    packedGas: 0n,
    savedWei: 0n,
    savedUsd: 0,
    feeWei: 0n,
    feeUsd: 0,
    free: true,
    capped: false,
    to: ZERO,
  };
}
