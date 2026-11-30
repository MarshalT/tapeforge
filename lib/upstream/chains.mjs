// DeWEB 支持的三条链（与 TapeKit 内核 kernel/src/config.js 对齐，2026-09 部署核对）。
// 地址事实：
//   - BNB 与两条 L2 的合约是同一份源码，但 BNB 部署更早（2026-09-13），地址不同；
//     X Layer / Base 2026-09-19 由同一部署者按同一顺序部署 → 两条 L2 上地址完全相同。
//   - L2（OP 系）有 GasPriceOracle 预部署合约，可查任意 calldata 的 L1 数据费。
// 币价：本机/服务端默认拿不到行情 API，nativeUsd 仅是兜底快照，可用 --native-usd / 环境变量
// TAPEPACK_{BNB,XLAYER,BASE}_USD 覆盖；Web 端在用户浏览器里再接 CoinGecko。

export const L1_FEE_ORACLE = '0x420000000000000000000000000000000000000F'; // OP 系预部署，getL1Fee(bytes)

export const CHAINS = Object.freeze([
  Object.freeze({
    key: 'bnb', chainId: 56, area: null,
    name: 'BNB Smart Chain', currency: 'BNB', nativeUsd: 600, // 兜底快照，勿当实时价
    explorer: 'https://bscscan.com',
    registry: '0xd006ffdd5ae313b17729621a00999cd3c71ce5e6',
    binding: '0x861ee183de2bbe4a6ecf9d15812c123b566a3db7',
    rpcs: Object.freeze(['https://bsc-dataseed.bnbchain.org', 'https://bsc-rpc.publicnode.com']),
    isL2: false,
  }),
  Object.freeze({
    key: 'xlayer', chainId: 196, area: 2,
    name: 'X Layer', currency: 'OKB', nativeUsd: 20,
    explorer: 'https://www.oklink.com/xlayer',
    registry: '0xd6efb7adcc9c83dc4924ad56f6a8e4e969b9adb6',
    binding: '0x68809fd2fb343aa57d0aeb7f33defe477c9666f9',
    rpcs: Object.freeze(['https://rpc.xlayer.tech', 'https://xlayerrpc.okx.com']),
    isL2: true,
  }),
  Object.freeze({
    key: 'base', chainId: 8453, area: 3,
    name: 'Base', currency: 'ETH', nativeUsd: 3500,
    explorer: 'https://basescan.org',
    registry: '0xd6efb7adcc9c83dc4924ad56f6a8e4e969b9adb6',
    binding: '0x68809fd2fb343aa57d0aeb7f33defe477c9666f9',
    rpcs: Object.freeze(['https://mainnet.base.org', 'https://base-rpc.publicnode.com']),
    isL2: true,
  }),
]);

export const chainByKey = (k) => CHAINS.find((c) => c.key === String(k).toLowerCase()) || null;
export const chainById = (id) => CHAINS.find((c) => c.chainId === Number(id)) || null;

/** 用户覆盖币价：参数 > 环境变量 > 链表兜底快照（浏览器无 process，跳过环境变量） */
export function nativeUsdOf(chain, overrides = {}) {
  if (overrides[chain.key] != null) return Number(overrides[chain.key]);
  if (typeof process !== 'undefined' && process.env) {
    const envKey = `TAPEPACK_${chain.key.toUpperCase()}_USD`;
    if (process.env[envKey]) return Number(process.env[envKey]);
  }
  return chain.nativeUsd;
}
