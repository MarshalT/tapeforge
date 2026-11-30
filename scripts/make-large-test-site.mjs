#!/usr/bin/env node
// 生成用于分片发布测试的确定性站点：同一 size 在 Mac/Windows 产生完全相同的字节。
// 用法：node make-large-test-site.mjs <输出目录> [字节数]

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const outDir = process.argv[2];
const size = Number(process.argv[3] || 300_000);
if (!outDir) {
  console.error('用法：node make-large-test-site.mjs <输出目录> [字节数]');
  process.exit(1);
}
if (!Number.isInteger(size) || size < 1000 || size > 2_000_000_000) {
  console.error('字节数必须是 1000 以上的整数');
  process.exit(1);
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, 'assets'), { recursive: true });

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>大文件分片测试</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#07130f;color:#eefcf6;font-family:system-ui,-apple-system,"PingFang SC",sans-serif}
  main{width:min(680px,calc(100% - 40px));padding:40px;border:1px solid #2b5a47;border-radius:24px;background:#0d241c}
  h1{margin:0 0 12px;font-size:42px;letter-spacing:-.04em}
  p{margin:0 0 20px;color:#9ab6aa;line-height:1.7}
  a{display:inline-block;padding:12px 18px;border-radius:12px;background:#61e6a8;color:#04120d;text-decoration:none;font-weight:800}
</style>
</head>
<body>
<main>
  <h1>大文件分片测试</h1>
  <p>这个页面包含一个 <b>${size.toLocaleString('en-US')} 字节</b> 的确定性二进制文件，用来验证 TapePack 的 putFile / appendChunk 分片发布。</p>
  <a href="assets/blob.bin" download>下载测试文件</a>
</main>
</body>
</html>
`;
fs.writeFileSync(path.join(outDir, 'index.html'), html);

const data = Buffer.alloc(size);
let offset = 0;
for (let i = 0; offset < size; i++) {
  const block = crypto.createHash('sha256').update(`tapepack-large-test:${size}:${i}`).digest();
  block.copy(data, offset, 0, Math.min(block.length, size - offset));
  offset += block.length;
}
fs.writeFileSync(path.join(outDir, 'assets', 'blob.bin'), data);

const hash = crypto.createHash('sha256').update(data).digest('hex');
console.log(JSON.stringify({ outDir: path.resolve(outDir), size, sha256: hash }, null, 2));
