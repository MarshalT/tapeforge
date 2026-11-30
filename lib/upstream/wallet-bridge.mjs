// 浏览器授权桥（Node）：命令行 / MCP 部署不碰主钱包私钥——本机起一个只监听 127.0.0.1、带随机口令的小服务，
// 打开授权页；页面连接用户的浏览器钱包（扩展），把上传流程（onchain.uploadWithOperator）里主钱包要签的请求
// （充值临时钱包、授权临时钱包写入、中途补充余额）转给钱包确认，结果交回本进程。
// 对 uploadWithOperator 来说它就是一个 EIP-1193 主钱包；只转发白名单里的方法。
// 浏览器只做钱包授权：报价、计划、上传进度和结果由命令行打印 / MCP 交给 agent 对话展示。
// 页面样式与网页版「交付 · 直接上链」一致（design/Deploy.html）；字体随包内嵌（vendor/fonts，OFL 1.1），不请求第三方。

import fs from 'node:fs';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';

const FORWARD = new Set(['eth_chainId', 'eth_sendTransaction', 'wallet_switchEthereumChain', 'wallet_addEthereumChain']);

/** 用系统默认浏览器打开 */
export function openInBrowser(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); return true; } catch { return false; }
}

// 授权页（auth-page.html，与 loader-template.html 一样随包发布）；字体内嵌进去，页面不请求任何外部资源
let pageHtml = null;
const page = () => (pageHtml ??= fs.readFileSync(new URL('./auth-page.html', import.meta.url), 'utf8').replace('/*__FONTS__*/', fonts()));

// 只打包拉丁子集与用到的字重（与网页版 web/src/fonts.js 相同）；中文走系统字体
let fontCss = null;
function fonts() {
  if (fontCss != null) return fontCss;
  const LATIN = 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD';
  const face = (family, file, extra) => {
    const b64 = fs.readFileSync(new URL(`../../vendor/fonts/${file}`, import.meta.url)).toString('base64');
    return `@font-face{font-family:'${family}';font-display:swap;src:url(data:font/woff2;base64,${b64}) format('woff2');unicode-range:${LATIN};${extra}}`;
  };
  try {
    fontCss = [
      face('Archivo', 'archivo-latin-wght-normal.woff2', 'font-style:normal;font-weight:100 900'),
      face('IBM Plex Mono', 'ibm-plex-mono-latin-400-normal.woff2', 'font-style:normal;font-weight:400'),
      face('IBM Plex Mono', 'ibm-plex-mono-latin-600-normal.woff2', 'font-style:normal;font-weight:600'),
    ].join('');
  } catch { fontCss = ''; } // 字体缺失时退回系统字体
  return fontCss;
}

const jsonSafe = (v) => JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? String(x) : x)));

/**
 * @param {object} p
 * @param {object} p.info 页面展示：{ site, chainName, currency, container, holder, operator, ttlHours, explorer, fee, files, txs }
 * @param {(account: string) => Promise<string|null>} p.accept 页面连上钱包时校验账户：返回 null 通过，否则返回原因
 * @param {number} [p.port=0] 端口（0 = 随机）
 * @returns {Promise<{ url, wallet, connected: Promise<string>, event(e), finish(result), fail(msg, extra), close(ms) }>}
 *   connected：持有人钱包连上；event(e)：上传事件（uploadWithOperator 的 onEvent），页面据此知道充值 / 授权已上链
 */
export async function startWalletBridge({ info, accept, port = 0 }) {
  const token = randomBytes(16).toString('hex');
  const state = { info: jsonSafe(info), account: null, pending: null, events: [], done: null, error: null, owner: null, ownerSeen: 0 };
  // 只认一个标签页：第一个连上钱包的页面（sid）独占签名请求。授权页可能被打开两次（工具自动打开 + 用户点对话里的链接），
  // 两个页面各自把同一笔请求交给钱包，用户就会签两次、付两次。主页面 10 秒没轮询（关掉了）才允许别的页面接手
  const OWNER_TTL = 10_000;
  const isOwner = (sid) => !!sid && sid === state.owner;
  const ownerAlive = () => !!state.owner && Date.now() - state.ownerSeen < OWNER_TTL;
  let seq = 0;
  const waiters = new Map(); // id → { resolve, reject }
  let onConnected;
  const connected = new Promise((r) => { onConnected = r; });

  const wallet = {
    request({ method, params = [] }) {
      if (!FORWARD.has(method)) return Promise.reject(new Error('unsupported wallet method: ' + method));
      if (method === 'eth_chainId' && state.chainId) return Promise.resolve(state.chainId); // 页面连接时已报，切链后会更新
      const id = ++seq;
      state.pending = { id, method, params: jsonSafe(params) };
      return new Promise((resolve, reject) => waiters.set(id, { resolve, reject }));
    },
  };

  const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const body = (req) => new Promise((resolve) => { let s = ''; req.on('data', (d) => { s += d; if (s.length > 65536) req.destroy(); }); req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } }); });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.searchParams.get('t') !== token) { res.writeHead(403).end('forbidden'); return; }
    if (req.method === 'GET' && u.pathname === '/') {
      // 不加 CSP：部分钱包扩展靠往页面注入脚本工作，严格 CSP 会把它们挡掉（页面只在本机、凭随机口令访问）
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      res.end(page()); return;
    }
    if (req.method === 'GET' && u.pathname === '/api/state') {
      const since = Math.max(0, Number(u.searchParams.get('since')) || 0); // 事件只发新增的（一次上传可能几百笔）
      const sid = u.searchParams.get('sid');
      const mine = isOwner(sid);
      if (mine) state.ownerSeen = Date.now();
      const { pending } = state;
      return json(res, 200, {
        info: since ? undefined : state.info, account: mine ? state.account : null,
        tab: mine ? 'self' : ownerAlive() ? 'other' : null,
        pending: mine && pending ? { id: pending.id, method: pending.method, params: pending.params } : null,
        events: state.events.slice(since), eventCount: state.events.length, done: state.done, error: state.error,
      });
    }
    if (req.method === 'POST' && u.pathname === '/api/connect') {
      const b = await body(req);
      if (!b.sid) return json(res, 200, { ok: false, reason: '页面版本不对，请刷新' });
      if (state.owner && !isOwner(b.sid) && ownerAlive()) return json(res, 200, { ok: false, tab: 'other', reason: '授权页已在另一个标签页里连接了钱包：请回到那个标签页操作，本页可以关闭' });
      const why = await accept(String(b.account || '')).catch((e) => String(e.message || e));
      if (why) return json(res, 200, { ok: false, reason: why });
      state.owner = b.sid; state.ownerSeen = Date.now();
      state.account = b.account; state.chainId = b.chainId || null;
      onConnected(b.account);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && u.pathname === '/api/chain') { const b = await body(req); if (isOwner(b.sid)) state.chainId = b.chainId || null; return json(res, 200, { ok: true }); }
    if (req.method === 'POST' && u.pathname === '/api/result') {
      const b = await body(req);
      const w = waiters.get(b.id);
      if (!isOwner(b.sid) || !w || state.pending?.id !== b.id) return json(res, 200, { ok: false });
      waiters.delete(b.id);
      const p = state.pending; state.pending = null;
      if (b.error) w.reject(Object.assign(new Error(b.error.message || '钱包拒绝'), { code: b.error.code }));
      else {
        if (p.method === 'wallet_switchEthereumChain' || p.method === 'wallet_addEthereumChain') state.chainId = p.params?.[0]?.chainId || state.chainId;
        w.resolve(b.result);
      }
      return json(res, 200, { ok: true });
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/?t=${token}`;

  return {
    url, wallet, connected,
    /** 上传事件（onchain.uploadWithOperator 的 onEvent）：页面据此知道充值 / 授权已上链 */
    event: (e) => { if (e.t !== 'done') state.events.push(jsonSafe(e)); },
    finish: (result) => { state.done = jsonSafe(result); },
    fail: (message, extra = {}) => {
      state.error = { message, ...extra };
      for (const [id, w] of waiters) { w.reject(new Error(message)); waiters.delete(id); }
      state.pending = null;
    },
    /** 页面还能拉到最终结果：稍等再关 */
    close: (delayMs = 0) => new Promise((r) => setTimeout(() => { server.closeAllConnections?.(); server.close(() => r()); }, delayMs)),
  };
}

