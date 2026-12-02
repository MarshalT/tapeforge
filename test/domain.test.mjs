import test from 'node:test';
import assert from 'node:assert/strict';
import { id } from 'ethers';
import {
  DOMAIN_IFACE,
  BOUND_TOPIC,
  dnsRecords,
  domainHash,
  isSiteName,
  normalizeDomain,
} from '../lib/domain.mjs';

test('normalizeDomain 规范化输入并拒绝非法域名', () => {
  assert.equal(normalizeDomain('HTTPS://App.Example.com/path?q=1'), 'app.example.com');
  assert.equal(normalizeDomain('app.example.com.'), 'app.example.com');
  assert.equal(normalizeDomain('  My-App.Example.COM '), 'my-app.example.com');
  assert.throws(() => normalizeDomain('275.2.265.tape'), /链上站点名/);
  assert.throws(() => normalizeDomain('example'), /至少要两段/);
  assert.throws(() => normalizeDomain('app.example.com:443'), /端口/);
  assert.throws(() => normalizeDomain('app..example.com'), /非法字符/);
  assert.throws(() => normalizeDomain('app.exa_mple.com'), /非法字符/);
  assert.throws(() => normalizeDomain(''), /不能为空/);
});

test('isSiteName 只认 275.2.265 这类链上站点名', () => {
  assert.equal(isSiteName('275.2.265'), true);
  assert.equal(isSiteName('1.2'), true);
  assert.equal(isSiteName('app.example.com'), false);
  assert.equal(isSiteName('test.example.com'), false);
});

test('domainHash 与合约 bytes32 参数一致', () => {
  assert.equal(domainHash('App.Example.com'), id('app.example.com'));
  assert.notEqual(domainHash('a.example.com'), domainHash('b.example.com'));
});

test('dnsRecords 给出 TXT 与 CNAME 两条记录', () => {
  const rows = dnsRecords('App.Example.com', '0x78a9F3940487212dA37F50C9dF118d1006ea97d6');
  assert.deepEqual(rows[0], {
    type: 'TXT',
    host: '_tapeout.app.example.com',
    value: '0x78a9F3940487212dA37F50C9dF118d1006ea97d6',
  });
  assert.deepEqual(rows[1], {
    type: 'CNAME',
    host: 'app.example.com',
    value: 'xlayer-origin.hashport.org',
  });
});

test('Bound 事件可以解码出域名、容器和到期时间', () => {
  const container = '0x78a9F3940487212dA37F50C9dF118d1006ea97d6';
  const encoded = DOMAIN_IFACE.encodeEventLog(DOMAIN_IFACE.getEvent('Bound'), [
    domainHash('app.example.com'),
    'app.example.com',
    container,
    1_823_156_420,
    0,
  ]);
  assert.equal(encoded.topics[0], BOUND_TOPIC);
  const parsed = DOMAIN_IFACE.parseLog({ topics: encoded.topics, data: encoded.data });
  assert.equal(parsed.args.domain, 'app.example.com');
  assert.equal(parsed.args.container, container);
  assert.equal(Number(parsed.args.paidUntil), 1_823_156_420);
  // 日志扫描里用 topic2 过滤容器地址。
  assert.equal(encoded.topics[2], '0x' + '0'.repeat(24) + container.slice(2).toLowerCase());
});

