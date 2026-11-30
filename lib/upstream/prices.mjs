// 原生币实时美元价（BNB / OKB / ETH），浏览器 / Node 共用。服务费的封顶 $2 与免费门槛 $0.10 按它折算。
// 优先读链上 Chainlink 预言机：走部署本来就连的链节点，不依赖第三方网站，国内不开代理也能读到
// （以前只有 CoinGecko / OKX / Binance，国内直连全都不通 → 取不到价 → 服务费全免）。
// 预言机读不到或数据过旧的链，再按 CoinGecko → OKX → Binance 补；全部取不到时该链没有价格——调用方据此不收服务费
// （chains.mjs 的快照价可能偏差数倍）。

import { chainContext } from './onchain.mjs';

export const PRICE_IDS = { bnb: 'binancecoin', xlayer: 'okb', base: 'ethereum' };
const SYMBOLS = { bnb: 'BNB', xlayer: 'OKB', base: 'ETH' };

/**
 * Chainlink 价格源（地址来自 Chainlink Reference Data Directory，2026-10-23 上链实测，与交易所行情差 0.04%～0.13%）。
 * maxAge：数据最旧可接受多少秒——各源按心跳或偏离阈值更新（BNB 约 27 秒 / 0.1%，Base 20 分钟 / 0.15%，
 * X Layer 24 小时 / 0.5%），超过心跳一截就当它停了。Base 有两个地址都在更新，第一个读不到用第二个。
 */
export const ORACLES = {
  bnb: { feeds: ['0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE'], decimals: 8, maxAge: 3600 },
  base: { feeds: ['0x50015f8b17fb2C290Dde41fDc246ed0dcEE93a8b', '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70'], decimals: 8, maxAge: 7200 },
  xlayer: { feeds: ['0x4Ff345b18a2bF894F8627F41501FBf30d5C5e7BE'], decimals: 8, maxAge: 26 * 3600 },
};

/**
 * 读一条链的预言机价格。
 * @param {string} key bnb / xlayer / base
 * @param {{ ctx?: object, now?: number }} [opts] ctx：链上下文（缺省用 TapeKit 节点表）；now：当前秒（测试用）
 * @returns {Promise<{ price: number, updatedAt: number, feed: string } | null>} 读不到、价格不对或数据过旧时 null
 */
export async function oraclePrice(key, { ctx, now = Date.now() / 1000 } = {}) {
  const o = ORACLES[key];
  if (!o) return null;
  ctx = ctx || chainContext(key);
  for (const feed of o.feeds) {
    try {
      const r = await ctx.rpc.call('eth_call', [{ to: feed, data: '0xfeaf968c' }, 'latest']); // latestRoundData()
      const word = (i) => BigInt('0x' + r.slice(2 + 64 * i, 2 + 64 * (i + 1)));
      const answer = word(1), updatedAt = Number(word(3));
      // int256：最高位为 1 是负数，价格不可能为负
      if (answer <= 0n || answer >> 255n) continue;
      if (!(updatedAt > now - o.maxAge && updatedAt < now + 600)) continue;
      return { price: Number(answer) / 10 ** o.decimals, updatedAt, feed };
    } catch { /* 换下一个地址 */ }
  }
  return null;
}

const SOURCES = [
  ['coingecko', async (get) => {
    const j = await get('https://api.coingecko.com/api/v3/simple/price?vs_currencies=usd&ids=' + Object.values(PRICE_IDS).join(','));
    return Object.fromEntries(Object.entries(PRICE_IDS).map(([k, id]) => [k, j?.[id]?.usd]));
  }],
  ['okx', async (get) => {
    const rows = await Promise.all(Object.entries(SYMBOLS).map(([k, s]) =>
      get(`https://www.okx.com/api/v5/market/ticker?instId=${s}-USDT`).then((j) => [k, j?.data?.[0]?.last], () => [k, null])));
    return Object.fromEntries(rows);
  }],
  ['binance', async (get) => {
    const want = Object.entries(SYMBOLS).filter(([k]) => k !== 'xlayer'); // Binance 没有 OKB
    const j = await get('https://api.binance.com/api/v3/ticker/price?symbols=' + encodeURIComponent(JSON.stringify(want.map(([, s]) => s + 'USDT'))));
    const by = new Map((Array.isArray(j) ? j : []).map((r) => [r.symbol, r.price]));
    return Object.fromEntries(want.map(([k, s]) => [k, by.get(s + 'USDT')]));
  }],
];

/**
 * 取价：先读各链预言机（并行），缺的链再并行请求交易所行情、按 CoinGecko → OKX → Binance 优先级补。
 * @param {object} [opts]
 * @param {string[]} [opts.chains] 只要这些链（缺省三条）
 * @param {(key: string) => object} [opts.ctxFor] 各链的链上下文（Node 部署时传自备节点；缺省 TapeKit 节点表）
 * @param {boolean} [opts.oracle=true] false 时只用交易所行情
 * @returns {Promise<{ prices: Record<string, number>, sources: Record<string, string> }>} sources：oracle / coingecko / okx / binance
 */
export async function fetchPriceQuotes({ chains = Object.keys(SYMBOLS), ctxFor, oracle = true, fetchImpl = (...a) => fetch(...a), timeoutMs = 15000 } = {}) {
  const prices = {}, sources = {};
  if (oracle) {
    const got = await Promise.all(chains.map((k) => oraclePrice(k, { ctx: ctxFor?.(k) }).catch(() => null)));
    chains.forEach((k, i) => { if (got[i]) { prices[k] = got[i].price; sources[k] = 'oracle'; } });
  }
  const missing = chains.filter((k) => !prices[k]);
  if (missing.length) {
    const get = (url) => fetchImpl(url, { signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined }).then((r) => {
      if (!r.ok) throw new Error('http ' + r.status);
      return r.json();
    });
    const results = await Promise.all(SOURCES.map(([, src]) => src(get).catch(() => ({}))));
    results.forEach((got, i) => {
      for (const k of missing) { const n = Number(got[k]); if (!prices[k] && n > 0) { prices[k] = n; sources[k] = SOURCES[i][0]; } }
    });
  }
  return { prices, sources };
}

/** @returns {Promise<Record<string, number> | null>} 链 key → 美元价；全部取不到时 null（来源见 fetchPriceQuotes） */
export async function fetchLivePrices(opts = {}) {
  const { prices } = await fetchPriceQuotes(opts);
  return Object.keys(prices).length ? prices : null;
}
