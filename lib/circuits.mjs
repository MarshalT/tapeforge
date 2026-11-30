// 扫描地址在指定链上持有的全部电路 NFT。
// 电路 NFT 分散在 factory 的每个 CPU 合约里；CPU 没有 ERC721Enumerable，
// 因此先读 balanceOf 找到有持仓的 CPU，再用 nextId + ownerOf 列出 tokenId。

import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { Contract, Interface, JsonRpcProvider, getAddress } from 'ethers';
import { CHAIN, chooseRpc } from './chain.mjs';

const ZERO = '0x0000000000000000000000000000000000000000';
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MAX_ENUMERATE_IDS = 100_000;
const CACHE_VERSION = 1;
const DEFAULT_CACHE_FILE = path.join(homedir(), '.tapepack', 'cpu-cache.json');

const factoryI = new Interface([
  'function cpuCount() view returns (uint256)',
  'function cpuAt(uint256) view returns (address)',
]);

const cpuI = new Interface([
  'function balanceOf(address owner) view returns (uint256)',
  'function nextId() view returns (uint256)',
  'function ownerOf(uint256 tokenId) view returns (address)',
]);

const openerI = new Interface([
  'function accountOf(address circuits, uint256 tokenId) view returns (address)',
  'function isOpened(address circuits, uint256 tokenId) view returns (bool)',
]);

const registryI = new Interface([
  'function pathCount(address container) view returns (uint256)',
  'function fallbackPath(address container) view returns (string)',
  'function canEdit(address container, address who) view returns (bool)',
]);

const bindingI = new Interface([
  'function isLive(string name, address container) view returns (bool)',
  'function isContainerLive(address container) view returns (bool)',
]);

const multicallI = new Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
]);

export function normalizeChain(raw = 'xlayer') {
  const value = String(raw ?? 'xlayer').trim().toLowerCase();
  const key = value === 'x-layer' || value === '196' ? 'xlayer' : value;
  if (key !== 'xlayer') throw new Error(`当前只支持 X Layer（--chain xlayer），收到 ${raw}`);
  return { key: 'xlayer', ...CHAIN };
}

async function multicallRead(provider, calls, chunkSize = 150) {
  if (!calls.length) return [];
  const multicall = new Contract(MULTICALL3, multicallI, provider);
  const out = [];
  for (let start = 0; start < calls.length; start += chunkSize) {
    const chunk = calls.slice(start, start + chunkSize);
    let result = null;
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        result = await multicall.aggregate3.staticCall(chunk);
        break;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }
    if (!result) throw lastError || new Error('Multicall3 读取失败');
    out.push(...result);
  }
  return out;
}

function decodeCall(iface, fn, result) {
  if (!result?.success || !result.returnData || result.returnData === '0x') return null;
  try {
    return iface.decodeFunctionResult(fn, result.returnData)[0];
  } catch {
    return null;
  }
}

function cacheKey(config) {
  return `${config.id}:${config.factory.toLowerCase()}`;
}

function readCpuCache(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed?.version === CACHE_VERSION && parsed.entries && typeof parsed.entries === 'object') return parsed;
  } catch {}
  return { version: CACHE_VERSION, entries: {} };
}

function writeCpuCache(file, cache) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(cache, null, 2) + '\n');
  try {
    fs.renameSync(temporary, file);
  } catch {
    fs.copyFileSync(temporary, file);
    fs.unlinkSync(temporary);
  }
}

function isValidAddress(value) {
  try {
    getAddress(value);
    return true;
  } catch {
    return false;
  }
}

function usableEntry(entry, config, cpuCount, currentBlock) {
  return Boolean(
    entry
    && entry.chainId === config.id
    && String(entry.factory || '').toLowerCase() === config.factory.toLowerCase()
    && Number.isInteger(entry.cpuCount)
    && entry.cpuCount === cpuCount
    && Array.isArray(entry.cpus)
    && entry.cpus.length === cpuCount
    && entry.cpus.every(isValidAddress)
    && Number.isInteger(entry.blockNumber)
    && entry.blockNumber <= currentBlock,
  );
}

function appendableEntry(entry, config, cpuCount, currentBlock) {
  return Boolean(
    entry
    && entry.chainId === config.id
    && String(entry.factory || '').toLowerCase() === config.factory.toLowerCase()
    && Number.isInteger(entry.cpuCount)
    && entry.cpuCount < cpuCount
    && Array.isArray(entry.cpus)
    && entry.cpus.length === entry.cpuCount
    && entry.cpus.every(isValidAddress)
    && Number.isInteger(entry.blockNumber)
    && entry.blockNumber <= currentBlock,
  );
}

async function readCpuRange(provider, config, from, to) {
  if (from >= to) return [];
  const indexes = Array.from({ length: to - from }, (_, i) => from + i);
  const results = await multicallRead(provider, indexes.map((index) => ({
    target: config.factory,
    allowFailure: true,
    callData: factoryI.encodeFunctionData('cpuAt', [index]),
  })));
  return indexes.map((index, i) => {
    const cpu = decodeCall(factoryI, 'cpuAt', results[i]);
    if (!cpu || String(cpu).toLowerCase() === ZERO) throw new Error(`读取 CPU #${index} 地址失败`);
    return String(cpu);
  });
}

async function loadCpuList({ provider, config, currentBlock, cpuCount, noCache, cachePath }) {
  const cache = readCpuCache(cachePath);
  const key = cacheKey(config);
  const entry = cache.entries[key];
  let cpus;
  let mode;

  if (!noCache && usableEntry(entry, config, cpuCount, currentBlock)) {
    cpus = entry.cpus.slice();
    mode = 'hit';
  } else if (!noCache && appendableEntry(entry, config, cpuCount, currentBlock)) {
    const added = await readCpuRange(provider, config, entry.cpuCount, cpuCount);
    cpus = [...entry.cpus, ...added];
    mode = 'incremental';
  } else {
    cpus = await readCpuRange(provider, config, 0, cpuCount);
    mode = 'rebuild';
  }

  cache.entries[key] = {
    chainId: config.id,
    factory: config.factory,
    blockNumber: currentBlock,
    cpuCount,
    cpus,
    updatedAt: new Date().toISOString(),
  };
  writeCpuCache(cachePath, cache);

  return {
    cpus: cpus.map((cpu, index) => ({ index, cpu })),
    mode,
    path: cachePath,
    blockNumber: currentBlock,
  };
}

function siteName(tokenId, cpuIndex) {
  return `${tokenId}.${CHAIN.area}.${cpuIndex}`;
}

function gatewayFor(tokenId, cpuIndex) {
  return `https://${tokenId}-${CHAIN.area}-${cpuIndex}.tapekit.org/`;
}

/**
 * 扫描一个地址在某条链上持有的全部电路 NFT。
 * @param {{chain?: string, address: string, rpcUrl?: string}} options
 */
export async function scanOwnedCircuits({
  chain = 'xlayer',
  address,
  rpcUrl,
  noCache = false,
  cachePath = DEFAULT_CACHE_FILE,
} = {}) {
  const config = normalizeChain(chain);
  if (!address) throw new Error('缺少要扫描的钱包地址');
  let wallet;
  try {
    wallet = getAddress(address);
  } catch {
    throw new Error(`钱包地址格式不对：${address}`);
  }

  const rpc = await chooseRpc(rpcUrl ? [rpcUrl] : config.rpcs);
  const provider = new JsonRpcProvider(rpc, config.id, { staticNetwork: true, batchMaxCount: 1 });
  const factory = new Contract(config.factory, factoryI, provider);
  const currentBlock = await provider.getBlockNumber();
  const cpuCount = Number(await factory.cpuCount());
  const cpuCache = await loadCpuList({
    provider,
    config,
    currentBlock,
    cpuCount,
    noCache,
    cachePath,
  });
  const cpus = cpuCache.cpus;

  const balances = await multicallRead(provider, cpus.flatMap((row) => [
    {
      target: row.cpu,
      allowFailure: true,
      callData: cpuI.encodeFunctionData('balanceOf', [wallet]),
    },
    {
      target: row.cpu,
      allowFailure: true,
      callData: cpuI.encodeFunctionData('nextId', []),
    },
  ]));

  const rows = cpus.map((row, i) => ({
    ...row,
    balance: Number(decodeCall(cpuI, 'balanceOf', balances[2 * i]) || 0n),
    nextId: decodeCall(cpuI, 'nextId', balances[2 * i + 1]),
  }));

  const boards = [];
  const warnings = [];
  for (const row of rows) {
    if (!row.balance) continue;
    if (row.nextId == null) {
      warnings.push(`CPU #${row.index} 有 ${row.balance} 块电路，但读不到 nextId，无法列出 tokenId`);
      continue;
    }

    const maxId = Number(row.nextId);
    if (!Number.isSafeInteger(maxId) || maxId < 1) {
      warnings.push(`CPU #${row.index} 的 nextId 异常（${String(row.nextId)}），无法列出 tokenId`);
      continue;
    }
    if (maxId > MAX_ENUMERATE_IDS) {
      warnings.push(`CPU #${row.index} 的 nextId=${maxId}，超过单次枚举上限 ${MAX_ENUMERATE_IDS}，只统计数量`);
      continue;
    }

    const ids = Array.from({ length: maxId }, (_, i) => i + 1);
    const owners = await multicallRead(provider, ids.map((tokenId) => ({
      target: row.cpu,
      allowFailure: true,
      callData: cpuI.encodeFunctionData('ownerOf', [tokenId]),
    })));

    const ownedIds = ids.filter((tokenId, j) => {
      const owner = decodeCall(cpuI, 'ownerOf', owners[j]);
      return owner && String(owner).toLowerCase() === wallet.toLowerCase();
    });

    if (ownedIds.length < row.balance) {
      warnings.push(`CPU #${row.index} balanceOf=${row.balance}，但只枚举到 ${ownedIds.length} 个 tokenId`);
    }

    for (const tokenId of ownedIds) {
      const name = siteName(tokenId, row.index);
      boards.push({
        cpuIndex: row.index,
        cpu: row.cpu,
        tokenId,
        site: name,
        gateway: gatewayFor(tokenId, row.index),
      });
    }
  }

  if (boards.length) {
    const details = await multicallRead(provider, boards.flatMap((board) => [
      {
        target: config.opener,
        allowFailure: true,
        callData: openerI.encodeFunctionData('accountOf', [board.cpu, board.tokenId]),
      },
      {
        target: config.opener,
        allowFailure: true,
        callData: openerI.encodeFunctionData('isOpened', [board.cpu, board.tokenId]),
      },
    ]));

    boards.forEach((board, i) => {
      board.container = String(decodeCall(openerI, 'accountOf', details[2 * i]) || ZERO);
      board.opened = Boolean(decodeCall(openerI, 'isOpened', details[2 * i + 1]));
    });
  }

  const openedBoards = boards.filter((board) => board.opened && board.container.toLowerCase() !== ZERO);
  if (openedBoards.length) {
    const openedDetails = await multicallRead(provider, openedBoards.flatMap((board) => [
      {
        target: config.registry,
        allowFailure: true,
        callData: registryI.encodeFunctionData('pathCount', [board.container]),
      },
      {
        target: config.registry,
        allowFailure: true,
        callData: registryI.encodeFunctionData('fallbackPath', [board.container]),
      },
      {
        target: config.registry,
        allowFailure: true,
        callData: registryI.encodeFunctionData('canEdit', [board.container, wallet]),
      },
      {
        target: config.binding,
        allowFailure: true,
        callData: bindingI.encodeFunctionData('isLive', [`${board.site}.tape`, board.container]),
      },
      {
        target: config.binding,
        allowFailure: true,
        callData: bindingI.encodeFunctionData('isContainerLive', [board.container]),
      },
    ]));

    openedBoards.forEach((board, i) => {
      const base = 5 * i;
      board.pathCount = Number(decodeCall(registryI, 'pathCount', openedDetails[base]) || 0n);
      board.fallback = String(decodeCall(registryI, 'fallbackPath', openedDetails[base + 1]) || '');
      board.canEdit = Boolean(decodeCall(registryI, 'canEdit', openedDetails[base + 2]));
      board.live = Boolean(decodeCall(bindingI, 'isLive', openedDetails[base + 3])
        || decodeCall(bindingI, 'isContainerLive', openedDetails[base + 4]));
    });
  }

  boards.sort((a, b) => (a.cpuIndex - b.cpuIndex) || (a.tokenId - b.tokenId));

  return {
    chain: config.key,
    chainId: config.id,
    rpc,
    address: wallet,
    cpuCount,
    processorsScanned: cpus.length,
    total: rows.reduce((sum, row) => sum + row.balance, 0),
    cpuCache: {
      mode: cpuCache.mode,
      path: cpuCache.path,
      blockNumber: cpuCache.blockNumber,
    },
    boards,
    warnings,
  };
}
