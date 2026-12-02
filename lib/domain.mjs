// 自有域名绑定（X Layer DomainBinding）：链上登记 + DNS TXT/CNAME 校验 + 网关接入。
// 与 bind 命令共用同一个合约，但这里只处理「自定义域名」，不处理 275.2.265 这类链上站点名。

import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { Interface, keccak256, toUtf8Bytes, Contract, JsonRpcProvider } from 'ethers';
import { CHAIN, rpcAt, shortAddress } from './chain.mjs';

export const DOMAIN_CNAME = 'xlayer-origin.hashport.org';
export const DOMAIN_TXT_PREFIX = '_tapeout.';
export const BINDING_FROM_BLOCK = CHAIN.bindingBlock ?? 70_995_259;

export const DOMAIN_ABI = [
  'function bind(string domain, address container, uint256 months) payable',
  'function unbind(string domain, address container)',
  'function isLive(string domain, address container) view returns (bool)',
  'function isPaid(string domain) view returns (bool)',
  'function isContainerLive(address container) view returns (bool)',
  'function monthlyFee() view returns (uint256)',
  'function paidUntil(bytes32 domainHash, address container) view returns (uint40)',
  'function containerPaidUntil(address container) view returns (uint40)',
  'event Bound(bytes32 indexed domainHash, string domain, address indexed container, uint40 paidUntil, uint256 paid)',
];

export const DOMAIN_IFACE = new Interface(DOMAIN_ABI);
export const BOUND_TOPIC = DOMAIN_IFACE.getEvent('Bound').topicHash;

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** 把用户输入规范成小写域名；拒绝 scheme、路径、端口和 .tape 后缀。 */
export function normalizeDomain(input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('域名不能为空');
  let d = input.trim().toLowerCase();
  d = d.replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '');
  if (d.includes(':')) throw new Error(`域名不能带端口：${input}`);
  if (d.endsWith('.tape')) throw new Error('这是链上站点名，不是自有域名；绑定自有域名不要带 .tape');
  const labels = d.split('.');
  if (labels.length < 2) throw new Error(`域名至少要两段，例如 app.example.com：${input}`);
  if (d.length > 253) throw new Error('域名超过 253 个字符');
  for (const l of labels) {
    if (!LABEL.test(l)) throw new Error(`域名里有非法字符：${l}`);
  }
  return d;
}

/** 链上站点名（如 275.2.265）用来区分「名字」和「自有域名」。 */
export function isSiteName(name) {
  return /^\d+(\.\d+){1,3}$/.test(String(name || ''));
}

export function domainHash(domain) {
  return keccak256(toUtf8Bytes(normalizeDomain(domain)));
}

/** 前端/控制台要展示的两条 DNS 记录。 */
export function dnsRecords(domain, container) {
  const d = normalizeDomain(domain);
  return [
    { type: 'TXT', host: `${DOMAIN_TXT_PREFIX}${d}`, value: container },
    { type: 'CNAME', host: d, value: DOMAIN_CNAME },
  ];
}

export function bindingContract(rpcUrl) {
  const provider = new JsonRpcProvider(rpcUrl, CHAIN.id, { staticNetwork: true });
  return { provider, contract: new Contract(CHAIN.binding, DOMAIN_ABI, provider) };
}

/** 链上只读状态：域名是否有效、容器是否有效、月费与到期时间。 */
export async function readDomainState(rpcUrl, domain, container) {
  const d = normalizeDomain(domain);
  const { contract } = bindingContract(rpcUrl);
  const [monthlyFee, containerLive, containerPaidUntil, live, paid] = await Promise.all([
    contract.monthlyFee(),
    contract.isContainerLive(container),
    contract.containerPaidUntil(container),
    contract.isLive(d, container),
    contract.paidUntil(domainHash(d), container),
  ]);
  return {
    domain: d,
    container,
    monthlyFeeWei: String(monthlyFee),
    containerLive: Boolean(containerLive),
    containerPaidUntil: Number(containerPaidUntil),
    live: Boolean(live),
    paidUntil: Number(paid),
    bindingAddress: CHAIN.binding,
    cname: DOMAIN_CNAME,
  };
}

async function getLogsRange(url, filter, from, to, attempts = 4) {
  for (let i = 0; i < attempts; i++) {
    try {
      return await rpcAt(url, 'eth_getLogs', [{
        ...filter,
        fromBlock: '0x' + from.toString(16),
        toBlock: '0x' + to.toString(16),
      }], 30_000);
    } catch (error) {
      const msg = String(error.message || error);
      if (i === attempts - 1 || !/429|rate|timeout|fetch failed|ECONN|socket/i.test(msg)) throw error;
      await new Promise((r) => setTimeout(r, 400 * 2 ** i + Math.random() * 300));
    }
  }
  throw new Error('unreachable');
}

/** 按 1000 块切片并发扫日志；单块被节点拒绝时自动二分。 */
async function getLogsParallel(url, filter, fromBlock, toBlock, { concurrency = 4, onProgress } = {}) {
  const span = 1_000;
  const tasks = [];
  for (let from = fromBlock; from <= toBlock; from += span) {
    tasks.push([from, Math.min(from + span - 1, toBlock)]);
  }
  const rows = [];
  let done = 0;
  let cursor = 0;
  async function fetchRange(from, to) {
    try {
      return await getLogsRange(url, filter, from, to);
    } catch (error) {
      const msg = String(error.message || error);
      if (to > from && /range|too many|limit|exceed|1000/i.test(msg) && !/429|rate/i.test(msg)) {
        const mid = Math.floor((from + to) / 2);
        return [...await fetchRange(from, mid), ...await fetchRange(mid + 1, to)];
      }
      throw error;
    }
  }
  async function worker() {
    while (cursor < tasks.length) {
      const [from, to] = tasks[cursor++];
      const logs = await fetchRange(from, to);
      rows.push(...logs);
      done += 1;
      if (onProgress && (done % 25 === 0 || done === tasks.length)) onProgress(done, tasks.length, rows.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  return rows;
}

const CACHE_DIR = path.join(homedir(), '.tapepack');
function cacheFile(chainId = CHAIN.id, container = "") {
  return path.join(CACHE_DIR, `domain-bindings-${chainId}-${container.toLowerCase()}.json`);
}

/**
 * 扫 Bound 日志，列出某个容器绑定的自有域名（自动过滤 275.2.265 这类站点名）。
 * 默认扫最近 100 万块；--full 传 fromBlock=bindingBlock。结果缓存在
 * ~/.tapepack/domain-bindings-196.json，之后只扫新增区块。
 */
export async function scanDomainBindings({ rpcUrl, logRpc, container, fromBlock, recentBlocks = 1_000_000, noCache = false, onProgress } = {}) {
  if (!container) throw new Error('scanDomainBindings 需要 container');
  const key = String(container).toLowerCase();
  const latest = Number(BigInt(await rpcAt(rpcUrl, 'eth_blockNumber', [], 12_000)));
  const wantFrom = Math.max(BINDING_FROM_BLOCK, fromBlock ?? Math.max(BINDING_FROM_BLOCK, latest - recentBlocks));
  const file = cacheFile(CHAIN.id, key);
  let cache = { chainId: CHAIN.id, fromBlock: wantFrom, toBlock: wantFrom - 1, rows: [] };
  if (!noCache && fs.existsSync(file)) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && raw.chainId === CHAIN.id && Number.isInteger(raw.toBlock)) cache = raw;
    } catch { /* 损坏就重扫 */ }
  }
  const coveredFrom = cache.fromBlock ?? wantFrom;
  const start = coveredFrom > wantFrom ? wantFrom : Math.max(wantFrom, cache.toBlock + 1);
  const cacheFrom = Math.min(coveredFrom, wantFrom);
  if (start <= latest) {
    const filter = { address: CHAIN.binding, topics: [BOUND_TOPIC, null, '0x' + '0'.repeat(24) + key.slice(2)] };
    const logs = await getLogsParallel(logRpc || rpcUrl, filter, start, latest, { onProgress });
    const seen = new Map(cache.rows.map((r) => [`${r.container}|${r.domain}`, r]));
    for (const l of logs) {
      try {
        const ev = DOMAIN_IFACE.parseLog({ topics: l.topics, data: l.data });
        const row = {
          domain: ev.args.domain,
          container: ev.args.container.toLowerCase(),
          paidUntil: Number(ev.args.paidUntil),
          blockNumber: Number(l.blockNumber),
          txHash: l.transactionHash,
        };
        seen.set(`${row.container}|${row.domain}`, row);
      } catch { /* 不是 Bound，忽略 */ }
    }
    cache = { chainId: CHAIN.id, fromBlock: cacheFrom, toBlock: latest, rows: [...seen.values()] };
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cache));
  }
  const now = Math.floor(Date.now() / 1000);
  return cache.rows
    .filter((r) => r.container === key && !isSiteName(r.domain))
    .map((r) => ({ ...r, live: r.paidUntil > now, short: shortAddress(r.container) }))
    .sort((a, b) => a.domain.localeCompare(b.domain));
}

function unquoteTxt(data) {
  // DoH 返回的 TXT 可能被拆成多段，用引号包着；拼起来即可。
  return String(data || '').replace(/"\s+"/g, '').replace(/^"|"$/g, '');
}

async function doh(name, type, fetchImpl = fetch) {
  const res = await fetchImpl(`https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${type}`, {
    headers: { accept: 'application/dns-json' },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`DNS 查询失败：HTTP ${res.status}`);
  return await res.json();
}

/**
 * 校验 DNS：TXT _tapeout.<domain> 里要有容器地址，CNAME 要指向网关；
 * 有公网访问时再检查响应头 x-tapeout-container。
 */
export async function checkDomainDns(domain, container, { fetchImpl = fetch, timeoutMs = 8_000 } = {}) {
  const d = normalizeDomain(domain);
  const c = String(container).toLowerCase();
  const out = {
    domain: d,
    container: c,
    txtHost: `${DOMAIN_TXT_PREFIX}${d}`,
    cnameTarget: DOMAIN_CNAME,
    txtOk: false,
    txtFound: [],
    txtError: null,
    cnameOk: null,
    cnameFound: [],
    headerOk: null,
    headerValue: null,
    checkedAt: new Date().toISOString(),
  };
  try {
    const txt = await doh(out.txtHost, 'TXT', fetchImpl);
    const answers = (txt.Answer || []).filter((a) => a.type === 16).map((a) => unquoteTxt(a.data));
    out.txtFound = answers;
    out.txtOk = answers.some((v) => v.toLowerCase().includes(c));
    if (answers.length === 0) out.txtError = 'TXT 记录还没生效';
  } catch (error) {
    out.txtError = error.message;
  }
  try {
    const cname = await doh(d, 'CNAME', fetchImpl);
    const answers = (cname.Answer || []).filter((a) => a.type === 5).map((a) => String(a.data || '').replace(/\.$/, '').toLowerCase());
    out.cnameFound = answers;
    out.cnameOk = answers.length ? answers.includes(DOMAIN_CNAME) : null;
  } catch { /* CNAME 查询失败不致命，可能被 CNAME 展平 */ }
  try {
    const res = await fetchImpl(`https://${d}/`, {
      method: 'HEAD',
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    out.headerValue = (res.headers.get('x-tapeout-container') || '').toLowerCase() || null;
    out.headerOk = out.headerValue === c;
  } catch { /* 域名还没上线时这里必然失败 */ }
  return out;
}

/** 给 CLI 用的一行摘要。 */
export function formatDomainRow(r) {
  const until = r.paidUntil ? new Date(r.paidUntil * 1000).toISOString().slice(0, 10) : '-';
  return `${r.domain.padEnd(36)} ${r.short} ${r.live ? 'live' : 'expired'} ${until}`;
}


