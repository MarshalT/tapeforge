// 生成自包含的部署页（deploy.html）v2 —— 运行时参数版。
//
//   tapepack deploy-page <outDir> [--container 0x...（默认值）] [--chain xlayer] [--site 名字]
//
// 页面内嵌产物文件（base64），容器地址 / 链在页面上填写，calldata 现场编码：
//   - SHA-256 用浏览器原生 crypto.subtle
//   - ABI 编码（putFile/appendChunk/setFallback）页内实现，与内核 buildDeployPlan 逐字节一致
//   - 断点续传按 容器+链+文件sha 记 localStorage
// 仍然不接触私钥：签名全在用户钱包。

import { outputsFromDir } from './pack.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { chainByKey } from './chains.mjs';
import { CHUNK_MAX } from './estimate.mjs';
import { SELECTORS } from './deploy-plan.mjs';

const PAGE = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>TapePack 部署</title>
<style>
body{font:15px/1.7 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;max-width:880px;margin:32px auto;padding:0 16px;color:#111}
.mono{font-family:ui-monospace,Menlo,monospace;font-size:13px;word-break:break-all}
table{border-collapse:collapse;width:100%;margin:12px 0}td{border-bottom:1px solid #eee;padding:6px 4px;vertical-align:top}
input,select{font:15px ui-monospace,Menlo,monospace;padding:8px;width:420px;max-width:100%}
button{font-size:15px;padding:9px 18px;margin:6px 10px 6px 0}
#log{white-space:pre-wrap;background:#f6f6f6;padding:12px;border-radius:8px;min-height:3em;max-height:320px;overflow:auto}
.ok{color:#0a7a2f}.bad{color:#b3261e}.dim{color:#777}
.note{background:#eef4ff;border-left:4px solid #3b6fd6;padding:10px 14px;margin:14px 0}
h2{font-size:17px;margin-top:26px}
.st-done{color:#0a7a2f}.st-fail{color:#b3261e}.st-wait{color:#333}
</style></head><body>
<h1>TapePack 上链部署</h1>
<div class="note">本页由 TapePack 生成：<b>站点文件已内嵌</b>，容器地址与链在下方填写。所有交易由浏览器钱包签名，本页不接触私钥。每笔完成进度记入 localStorage，中断可续。</div>

<h2>参数</h2>
<table>
<tr><td>容器地址</td><td><input id="container" placeholder="0x…（持有该容器的钱包稍后签名）"></td></tr>
<tr><td>链</td><td><select id="chain"></select></td></tr>
<tr><td>站点名（可选）</td><td><input id="siteName" placeholder="如 1.2.344（仅展示用）"></td></tr>
</table>
<button id="plan">1. 计算调用清单</button>
<select id="wallet" title="检测到的钱包"><option value="">（检测钱包中…）</option></select>
<button id="connect" disabled>2. 连接钱包并切链</button>
<button id="run" disabled>3. 全部部署（逐笔签名）</button>
<button id="verify" disabled>4. 读链复核</button>
<div id="meta" class="mono dim"></div>
<div id="log" class="mono"></div>
<h2>交易清单</h2>
<table id="rows"></table>
<script>
const FILES = __FILES__;          // [[name, base64], ...]
const CHAINS = __CHAINS__;        // { key: {chainIdHex,name,currency,rpc,explorer,registry} }
const CHUNK = __CHUNK__;
const FEE = __FEE__;              // 服务费 { chainKey, to, value, usd } 或 null
const $ = (id) => document.getElementById(id);
const log = (m, c) => { const d = document.createElement('div'); if (c) d.className = c; d.textContent = m; $('log').append(d); $('log').scrollTop = 1e9; };

const selBox = $('chain');
for (const [k, c] of Object.entries(CHAINS)) { const o = document.createElement('option'); o.value = k; o.textContent = c.name + '（付 ' + c.currency + '）'; selBox.append(o); }

// —— 基础编码 ——
const w = (n) => BigInt(n).toString(16).padStart(64, '0');
const padR = (h) => h.padEnd(Math.ceil(h.length / 64) * 64, '0');
const bytesToHex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
async function sha256Hex(u8) { return '0x' + bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', u8))); }
const b64ToU8 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

function encStr(s) { const h = bytesToHex(new TextEncoder().encode(s)); return w(h.length / 2) + padR(h); }
function encBytes(h) { return w(h.length / 2) + padR(h); }
const SEL = __SEL__;

async function buildCalls(container, files) {
  const calls = [];
  for (const [name, b64] of files) {
    const u8 = b64ToU8(b64);
    const dataHex = bytesToHex(u8);
    const sha = await sha256Hex(u8);
    const ct = name.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream';
    const chunks = Math.max(1, Math.ceil(u8.length / CHUNK));
    // putFile(address,string,string,bytes32,bytes)：头 5 字，后 3 个动态参的偏移从头部末尾起算
    const H = 5 * 32;
    const pHex = bytesToHex(new TextEncoder().encode(name));
    const ctHex = bytesToHex(new TextEncoder().encode(ct));
    const firstHex = dataHex.slice(0, CHUNK * 2);
    // 注意：偏移以字节计，padR 返回的是十六进制字符（÷2 才是字节）
    const offP = H, offCt = H + 32 + padR(pHex).length / 2, offD = offCt + 32 + padR(ctHex).length / 2;
    calls.push({ op: 'putFile', path: name, sha256: sha,
      data: SEL.putFile + w(BigInt(container)) + w(offP) + w(offCt) + sha.slice(2).padStart(64, '0') + w(offD) + encStr(name) + encStr(ct) + encBytes(firstHex) });
    for (let i = 1; i < chunks; i++) {
      const seg = dataHex.slice(i * CHUNK * 2, Math.min((i + 1) * CHUNK * 2, dataHex.length));
      // appendChunk(address,string,uint256,bytes)
      const Hp = 4 * 32;
      const offQ = Hp, offS = Hp + 32 + padR(pHex).length / 2;
      calls.push({ op: 'appendChunk', path: name, expectIndex: i,
        data: SEL.appendChunk + w(BigInt(container)) + w(offQ) + w(i) + w(offS) + encStr(name) + encBytes(seg) });
    }
  }
  calls.push({ op: 'setFallback', path: 'index.html',
    data: SEL.setFallback + w(BigInt(container)) + w(2 * 32) + encStr('index.html') });
  return calls;
}

let CALLS = [], CHAIN = null, account = null, done = new Set();

function render() {
  const rows = $('rows'); rows.textContent = '';
  CALLS.forEach((c, i) => {
    const tr = document.createElement('tr');
    const st = done.has(i) ? '<span class="st-done">已完成</span>' : '<span class="st-wait">待发</span>';
    tr.innerHTML = '<td class="dim">' + (i + 1) + '</td><td class="mono">' + c.op + (c.expectIndex != null ? ' #' + c.expectIndex : '') + '</td><td class="mono">' + c.path + '</td><td>' + st + '</td>';
    rows.append(tr);
  });
}

$('plan').onclick = async () => {
  const container = $('container').value.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(container)) { log('容器地址格式不对。', 'bad'); return; }
  CHAIN = CHAINS[$('chain').value];
  CALLS = await buildCalls(container.toLowerCase(), FILES);
  // 服务费（生成时按 --src 报价，与网页版同一标准）：全部文件写完后最后一笔转给收款地址
  if (FEE && FEE.chainKey === $('chain').value) CALLS.push({ op: 'serviceFee', path: '$' + FEE.usd.toFixed(2) + ' → ' + FEE.to, fee: true });
  else if (FEE) log('服务费按 ' + CHAINS[FEE.chainKey].name + ' 报价；换链部署请重新生成本页（tapepack deploy-page --chain … --src …）。', 'bad');
  done = new Set(JSON.parse(localStorage.getItem('tpk:' + container.toLowerCase() + ':' + CHAIN.chainIdHex) || '[]'));
  window.__tpkCalls = CALLS; // 供自动化核对
  const bytes = FILES.reduce((s, [, b]) => s + atob(b).length, 0);
  $('meta').textContent = CALLS.length + ' 笔 · ' + FILES.length + ' 文件 · ' + bytes + ' 字节 · ' + CHAIN.name;
  render();
  log('调用清单就绪。');
  $('connect').disabled = false;
};

// —— 钱包发现：EIP-6963（多钱包并存时各自声明）+ 旧式注入（window.ethereum / window.okxwallet）——
// 注意：钱包扩展默认不注入 file:// 页面，需经 http://localhost 打开（tapepack serve-deploy）
const WALLETS = [];
function addWallet(name, provider) {
  if (!provider || WALLETS.some((x) => x.provider === provider)) return;
  WALLETS.push({ name, provider });
  const sel = $('wallet');
  sel.innerHTML = WALLETS.map((x, i) => '<option value="' + i + '">' + x.name.replace(/[<&"]/g, '') + '</option>').join('');
}
window.addEventListener('eip6963:announceProvider', (e) => addWallet(e.detail.info.name, e.detail.provider));
window.dispatchEvent(new Event('eip6963:requestProvider'));
function legacyWallets() {
  if (window.okxwallet) addWallet('OKX Wallet', window.okxwallet);
  if (window.ethereum) addWallet(window.ethereum.isOkxWallet ? 'OKX Wallet' : window.ethereum.isMetaMask ? 'MetaMask' : '浏览器钱包', window.ethereum);
}
setTimeout(() => {
  legacyWallets();
  if (!WALLETS.length) {
    $('wallet').innerHTML = '<option value="">未检测到钱包</option>';
    if (location.protocol === 'file:') log('提示：页面以 file:// 打开，钱包扩展默认不注入本地文件。请运行 tapepack serve-deploy 后用 http://localhost 打开。', 'warn');
  }
}, 600);
let provider = null;
const rpc = (m, p) => provider.request({ method: m, params: p });

$('connect').onclick = async () => {
  legacyWallets();
  provider = (WALLETS[Number($('wallet').value)] || WALLETS[0] || {}).provider || null;
  if (!provider) {
    log(location.protocol === 'file:'
      ? '未检测到浏览器钱包：页面以 file:// 打开，钱包扩展默认不注入本地文件。请运行 tapepack serve-deploy 后用 http://localhost 打开（或在扩展设置里允许访问文件网址）。'
      : '未检测到浏览器钱包：确认扩展已启用、已解锁，并刷新本页。', 'bad');
    return;
  }
  try {
    [account] = await rpc('eth_requestAccounts', []);
    log('已连接 ' + account);
    const want = CHAIN.chainIdHex;
    if ((await rpc('eth_chainId', [])) !== want) {
      try { await rpc('wallet_switchEthereumChain', [{ chainId: want }]); }
      catch (e) {
        if (e.code === 4902 || /Unrecognized|not been added/i.test(String(e && e.message))) {
          await rpc('wallet_addEthereumChain', [{ chainId: want, chainName: CHAIN.name, nativeCurrency: { name: CHAIN.currency, symbol: CHAIN.currency, decimals: 18 }, rpcUrls: [CHAIN.rpc], blockExplorerUrls: [CHAIN.explorer] }]);
        } else throw e;
      }
    }
    if ((await rpc('eth_chainId', [])) !== want) { log('钱包不在 ' + CHAIN.name + '，停止。', 'bad'); return; }
    log('已切到 ' + CHAIN.name + '。');
    $('run').disabled = false;
  } catch (e) { log('连接失败：' + (e && e.message || e), 'bad'); }
};

async function waitTx(hash) {
  for (let i = 0; i < 200; i++) {
    const r = await rpc('eth_getTransactionReceipt', [hash]);
    if (r) return r.status === '0x1';
    await new Promise((s) => setTimeout(s, 3000));
  }
  return false;
}

$('run').onclick = async () => {
  if (!account) { log('先连接钱包。', 'bad'); return; }
  $('run').disabled = true;
  const KEY = 'tpk:' + $('container').value.trim().toLowerCase() + ':' + CHAIN.chainIdHex;
  try {
    for (let i = 0; i < CALLS.length; i++) {
      if (done.has(i)) continue;
      const c = CALLS[i];
      log('发送 ' + (i + 1) + '/' + CALLS.length + '：' + c.op + ' ' + c.path);
      // 交易发往本链 SiteRegistry（不是容器地址），容器作为第一个参数编码在 calldata 里；服务费是转给收款地址的一笔
      const tx = c.fee ? { from: account, to: FEE.to, value: FEE.value } : { from: account, to: CHAIN.registry, data: c.data };
      const gas = await rpc('eth_estimateGas', [tx]);
      const hash = await rpc('eth_sendTransaction', [{ ...tx, chainId: CHAIN.chainIdHex, gas: '0x' + Math.ceil(parseInt(gas, 16) * 1.3).toString(16) }]);
      log('  tx ' + hash, 'dim');
      if (!(await waitTx(hash))) { log('  失败（回滚）。已完成的笔已保存，可重试。', 'bad'); break; }
      done.add(i);
      localStorage.setItem(KEY, JSON.stringify([...done]));
      render();
    }
    if (done.size === CALLS.length) { log('全部完成。', 'ok'); $('verify').disabled = false; }
    else $('run').disabled = false;
  } catch (e) { log('中断：' + (e && e.message || e), 'bad'); $('run').disabled = false; }
};

// —— 读链复核（优先钱包节点，失败直连公共 RPC）——
$('verify').onclick = async () => {
  const container = $('container').value.trim().toLowerCase();
  let allOk = true;
  for (const [name] of FILES) {
    const h = bytesToHex(new TextEncoder().encode(name));
    const data = '0x6c609107' + container.slice(2).padStart(64, '0') + w(0x40) + w(h.length / 2) + padR(h);
    let hex = null;
    try { hex = await rpc('eth_call', [{ to: CHAIN.registry, data }, 'latest']); } catch (e) {}
    if (!hex) { try { const j = await (await fetch(CHAIN.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: CHAIN.registry, data }, 'latest'] }) })).json(); hex = j.result; } catch (e) {} }
    const got = hex ? '0x' + hex.slice(2 + 128, 2 + 192) : null;
    const want = CALLS.find((c) => c.op === 'putFile' && c.path === name)?.sha256;
    const ok = got && want && got.toLowerCase() === want.toLowerCase();
    log((ok ? '校验通过 ' : '校验不一致 ') + name, ok ? 'ok' : 'bad');
    if (!ok) allOk = false;
  }
  log(allOk ? '读链复核全部通过，站点已上链。' : '复核有异常，可用 tapepack inspect 复查。', allOk ? 'ok' : 'warn');
};
</script>
</body></html>`;

/** @param {{ fee?: { chainKey: string, to: string, wei: bigint, usd: number } | null }} [opts] fee：服务费报价（deploy-run.quoteFee），附在最后一笔 */
export function generateDeployPage(outDir, { container = '', chainKey = 'xlayer', siteName = '', fee = null } = {}) {
  const files = outputsFromDir(outDir).filter((o) => !o.keep) // 以清单为准（不含 deploy.html 等工具文件）；增量保留卷链上已有、不上传
    .sort((x, y) => x.path.localeCompare(y.path))
    .map((o) => [o.path, Buffer.from(o.bytes).toString('base64')]);
  if (!files.length) throw new Error(`no outputs in ${outDir}`);

  const chains = {};
  for (const k of ['xlayer', 'bnb', 'base']) {
    const c = chainByKey(k);
    chains[k] = { chainIdHex: '0x' + c.chainId.toString(16), name: c.name, currency: c.currency, rpc: c.rpcs[0], explorer: c.explorer, registry: c.registry };
  }
  let html = PAGE
    .replace('__FILES__', JSON.stringify(files))
    .replace('__CHAINS__', JSON.stringify(chains))
    .replace('__CHUNK__', String(CHUNK_MAX))
    .replace('__FEE__', JSON.stringify(fee ? { chainKey: fee.chainKey, to: fee.to, value: '0x' + BigInt(fee.wei).toString(16), usd: fee.usd } : null))
    .replace('__SEL__', JSON.stringify({ putFile: SELECTORS.putFile, appendChunk: SELECTORS.appendChunk, setFallback: SELECTORS.setFallback }));
  html = html.replace(/<title>TapePack 部署<\/title>/, `<title>TapePack 部署${siteName ? ' · ' + siteName : ''}</title>`);
  html = html.replace('placeholder="0x…（持有该容器的钱包稍后签名）"', `placeholder="0x…（持有该容器的钱包稍后签名）" value="${container}"`);
  if (siteName) html = html.replace('placeholder="如 1.2.344（仅展示用）"', `value="${siteName}"`);

  const out = path.join(outDir, 'deploy.html');
  fs.writeFileSync(out, html);
  const nChunks = files.reduce((s, [, b64]) => s + Math.max(1, Math.ceil(atob(b64).length / CHUNK_MAX)), 0);
  return { out, files: files.length, calls: nChunks + 1 + (fee ? 1 : 0), serviceFee: fee ? { to: fee.to, wei: String(fee.wei), usd: fee.usd } : null }; // +1 setFallback（+1 服务费）
}
