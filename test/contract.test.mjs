import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileContract } from '../lib/contract.mjs';

test('compileContract：内置 solc 产出统一 artifact', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapepack-contract-'));
  fs.mkdirSync(path.join(dir, 'contracts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'contracts', 'Counter.sol'), `
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
contract Counter {
  address public owner;
  uint256 public count;
  constructor(address initialOwner) { owner = initialOwner; }
  function inc() external { require(msg.sender == owner, "not owner"); count += 1; }
}
`);
  const result = await compileContract({ projectDir: dir, contractName: 'Counter', framework: 'solc' });
  assert.equal(result.artifact.contractName, 'Counter');
  assert.ok(result.artifact.bytecode.startsWith('0x'));
  assert.ok(result.artifact.bytecode.length > 100);
  assert.ok(fs.existsSync(result.artifactPath));
  const saved = JSON.parse(fs.readFileSync(result.artifactPath, 'utf8'));
  assert.equal(saved.format, 'tapepack-contract-v1');
  assert.ok(saved.abi.some((item) => item.type === 'constructor'));
});
