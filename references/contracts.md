# 合约编译与部署

项目合约和 TapePack 网站托管是两套东西：

- **网站**：属于 circuit NFT 的 ERC-6551 容器，所有权跟 NFT 走；用 `board / bind / deploy`。
- **项目合约**：项目自己的 Solidity 合约，例如代币、积分、NFT、业务逻辑；用 `contract compile / contract deploy` 编译部署。

本 Skill 的 CLI 现在支持项目合约的编译、部署和调用，且同时兼容：

- 普通私钥钱包：标准 `CREATE`；
- 普通私钥钱包：可选 `--create2`；
- Agent 钱包：默认走 `CREATE2`（Arachnid 确定性部署代理）；
- **owner 归属二选一（推荐）**：`--owner wallet`（签名钱包）或 `--owner container`（站点容器），也可 `--owner 0x…`。

## 选 owner：先问用户，再用 --owner

`--owner` 会把地址注入构造函数的**第 1 个参数**，所以：

- 合约构造函数第一个参数必须是 `address`（否则 CLI 直接报错）；
- `--constructor-args` 从此只给 owner 之后的参数；
- 构造函数第一个参数是 `address` 时 `--owner` **必填**：缺失直接报错，dry-run 也过不了；旧版"不注入"的行为已废弃。

| 写法 | owner | 管理调用 |
|---|---|---|
| `--owner wallet` | 签名钱包（`--agent` 的 Agent 钱包 / `--key` 的 EOA） | 钱包直接调 |
| `--owner container` | 站点容器（由 `--site` 或 `--container` 解析） | 必须经容器 `execute`，`contract call --container/--site` |
| `--owner 0x…` | 指定地址（多签/时间锁） | 由该地址控制方调 |

```bash
# 只读预览：owner 地址 + 预测地址
tapeforge contract deploy --artifact ./p/.tapepack/contracts/MyToken.json \
  --agent --owner wallet --constructor-args '["1000"]' --dry-run
tapeforge contract deploy --artifact ./p/.tapepack/contracts/MyToken.json \
  --agent --owner container --site 27.2.2 --constructor-args '["1000"]' --dry-run
```

容器模式下 owner 是合约地址，部署钱包不是 owner；没有 `contract call` 就调不动 `onlyOwner`。

## 编译

### 三种编译来源

| 方式 | 适用 | 命令 |
|---|---|---|
| 内置 solc | 简单项目、没有框架 | `--framework solc`（默认 auto 时自动回退） |
| Hardhat | 项目已有 Hardhat | `--framework hardhat`，执行 `npx hardhat compile` |
| Foundry | 项目已有 Foundry | `--framework foundry`，执行 `forge build` |

`--framework auto` 的判断顺序：

1. 项目根有 `foundry.toml` → Foundry；
2. 有 `hardhat.config.js/.ts/.cjs` → Hardhat；
3. 都没有 → 内置 solc。

### 安装编译环境

CLI 自身：

技能根目录就是 CLI 目录，已内置 `cli.mjs` / `lib/` 和 package 清单，默认不需要安装；首次运行会补核心依赖。只有更新依赖时才在 `tapeforge/` 执行：

```bash
npm install
```

`package.json` 已包含 `solc@0.8.39`，内置编译可直接使用。

Hardhat 项目：

```bash
cd my-project
npm init -y
npm install --save-dev hardhat
npx hardhat init
```

Foundry 项目：

```bash
curl -L https://foundry.paradigm.xyz | bash
foundryup
cd my-project
forge init
```

如果机器上没有 `forge`，`--framework auto` 不会误判为 Foundry；只有存在 `foundry.toml` 且显式 `--framework foundry` 时才会调用 `forge build`。

### 编译命令

```bash
tapeforge contract compile ./my-project --contract MyToken
```

可选参数：

- `--framework auto|solc|hardhat|foundry`：默认 `auto`；
- `--sol contracts/MyToken.sol`：内置 solc 只编译指定文件；不传则编译 `contracts/` 或 `src/` 下全部 `.sol`；
- `--out <文件>`：artifact 输出路径；默认 `<项目>/.tapepack/contracts/<合约名>.json`；
- `--json`：stdout 输出编译摘要。

输出 artifact 是统一格式：

```json
{
  "format": "tapepack-contract-v1",
  "contractName": "MyToken",
  "sourceName": "contracts/MyToken.sol",
  "abi": [...],
  "bytecode": "0x...",
  "deployedBytecode": "0x...",
  "compiler": "solc 0.8.39...",
  "projectDir": "/abs/path",
  "createdAt": "..."
}
```

内置 solc 固定 `0.8.39`，`evmVersion=paris`，optimizer 开启（runs=200）。如果项目 `pragma` 不是 `^0.8.x` 能覆盖的版本，请改用 Hardhat/Foundry 配对应编译器。

## 部署

### 普通钱包：标准 CREATE

```bash
tapeforge contract deploy \
  --artifact .tapepack/contracts/MyToken.json \
  --key env:TAPEPACK_PRIVATE_KEY \
  --constructor-args '["0x..."]' \
  --value 0 \
  --yes
```

- 新合约的 `msg.sender` = 部署钱包；
- 如果合约是 `Ownable(msg.sender)`，owner 就是部署钱包；
- 需要钱包有 OKB 付 gas 和构造函数 `value`；
- `--yes` 是付费确认；没有 `--yes` 时普通终端会交互确认。

### 普通钱包：CREATE2

```bash
tapeforge contract deploy \
  --artifact .tapepack/contracts/MyToken.json \
  --key env:TAPEPACK_PRIVATE_KEY \
  --create2 \
  --salt my-token-v1 \
  --constructor-args '["0x..."]' \
  --yes
```

- 发交易到 Arachnid 工厂 `0x4e59b44847b379578588920cA78FbF26c0B4956C`；
- 新合约的 `msg.sender` = 工厂，不是部署钱包；
- 地址可预测：`keccak256(0xff ++ factory ++ salt ++ keccak256(initCode))[12:]`；
- `--salt` 不传时默认 `keccak256("tapepack:<合约名>")`；同一个合约名重复部署会撞地址，正式项目请显式传唯一 salt；
- CREATE2 地址由 `initCode` 决定。不同机器/不同框架重新编译，可能因源码换行、BOM、metadata、optimizer 参数不同而得到不同 bytecode，从而得到不同地址。要固定地址，请使用**同一份 artifact**，不要换机器重编译；或用相同编译器、优化参数和源码字节。

### Agent 钱包：默认 CREATE2

```bash
tapeforge contract deploy \
  --artifact .tapepack/contracts/MyToken.json \
  --agent \
  --salt my-token-v1 \
  --constructor-args '["0x..."]' \
  --yes
```

- `--agent` 自动走 CREATE2，不直接发 `CREATE`；
- Agent 钱包地址：`onchainos wallet addresses --chain xlayer`；
- 交易由 OnchainOS Agent 钱包发送，Gas Station 代付 gas；
- 构造函数 `value` 仍从 Agent 钱包余额扣，不是 Gas Station 代付；
- 先 `--dry-run` 看 `predictedAddress`、`initCodeChars`、`gasEstimate`，再决定是否发。

## CREATE2 的 owner 坑（必须看）

`CREATE2` 是工厂执行的，新合约构造函数里的 `msg.sender` 是**工厂地址**，不是 Agent 钱包/普通钱包。

如果合约这样写：

```solidity
contract MyToken is Ownable {
    constructor() Ownable(msg.sender) {}
}
```

那么通过 CREATE2 部署后：

- `owner()` = 工厂 `0x4e59...`；
- Agent 钱包不是 owner；
- 后续 `onlyOwner` 方法 Agent 钱包调不了。

推荐写法：构造函数显式接收 owner，部署时用 `--owner` 注入。

```solidity
contract MyToken is Ownable {
    constructor(address initialOwner) Ownable(initialOwner) {}
}
```

```bash
tapeforge contract deploy \
  --artifact .tapepack/contracts/MyToken.json \
  --agent --owner wallet --salt my-token-v1 \
  --yes
```

这样 owner 与 `msg.sender` 彻底解耦：不管走 CREATE 还是 CREATE2 工厂，owner 都是传入的钱包地址。CLI 部署完成后会读 `owner()`，与期望 owner 不一致就打印警告。

### 如果合约已经写成 `Ownable(msg.sender)` 怎么办

四个可选方案：

1. **改合约**：构造函数接收 `initialOwner`，重新部署（推荐）；
2. **用 `--owner` 配显式 owner 参数**：需要合约构造函数本身支持该参数，否则无从注入；
3. **改用普通钱包标准 CREATE**：`--key` 不带 `--create2`，owner 就是部署钱包；
4. **部署后转移**：现任 owner 调 `transferOwnership(...)`；CLI 暂无 `transfer-owner` 子命令，需自行发交易。

### owner 设为容器，让权限跟 circuit NFT

用 `--owner container` 一次性完成，不需要手工拼构造参数：

```bash
tapeforge contract deploy \
  --artifact .tapepack/contracts/MyToken.json \
  --agent --owner container --site 27.2.2 \
  --constructor-args '["1000"]' \
  --dry-run
```

之后只有容器能调用 `onlyOwner`；控制路径是容器 owner 调容器
`execute(address to,uint256 value,bytes data,uint8 operation)`，容器再以 `msg.sender = 容器` 调目标合约。CLI 已支持：

```bash
# 只读查看
tapeforge contract call --abi ./p/.tapepack/contracts/MyToken.json \
  --address 0x<合约> --fn "owner()" --read
# 经容器调用（先读 EXEC_FEE，再包 execute）
tapeforge contract call --abi ./p/.tapepack/contracts/MyToken.json \
  --address 0x<合约> --fn "setCap(uint256)" --args '[2000]' \
  --agent --container 0x<容器> --dry-run
```

本机实测 X Layer 站点容器 `EXEC_FEE()` = `1300000000000000` wei，即 **0.0013 OKB/次**（约 $0.11 / ¥0.73）。容器 owner 不是当前钱包时 `execute` 会 revert，可先用 `--read owner()` 核对。若容器不支持 `execute`，不要把 owner 设为容器，否则权限会被锁死。


## 大合约 / 命令行长度

Agent 钱包通过：

```text
onchainos wallet contract-call --to <factory> --input-data <hex>
```

传 calldata，受操作系统命令行长度限制：

- Windows 单条命令行约 32K 字符；
- macOS 约 1MB；
- CLI 对 Windows Agent CREATE2 设了 26K 字符安全阈值，超过会报错并提示改用普通钱包。

普通钱包 `--key` 直接走 RPC 发交易，不受命令行长度限制。

如果合约 bytecode 很大：

- 优先用普通钱包部署；
- 或拆分合约/库（Solidity `library`、外部依赖）；
- 或使用支持文件输入/分片存储的部署服务（当前 CLI 未实现）。

## 典型从零流程（带合约的网站）

```bash
# 1) 编译
tapeforge contract compile ./my-project --contract MyToken

# 2) 只读演练（owner 跟签名钱包）
tapeforge contract deploy \
  --artifact ./my-project/.tapepack/contracts/MyToken.json \
  --agent --owner wallet --salt my-token-v1 \
  --dry-run

# 3) 确认费用后真实部署（付费操作）
tapeforge contract deploy \
  --artifact ./my-project/.tapepack/contracts/MyToken.json \
  --agent --owner wallet --salt my-token-v1 \
  --yes

# 3.5) 需要时读取合约状态
tapeforge contract call --artifact ./my-project/.tapepack/contracts/MyToken.json \
  --address 0x<合约> --fn "owner()" --read

# 4) 把合约地址写进前端配置
#    index.html / app.js 里填 MyToken 地址和 chainId 196

# 5) 发布静态站到 TapePack 容器
tapeforge deploy ./my-project/site --site 27.2.2 --agent --yes
```

## 付费确认

`mint / tapeout / open / bind / 合约部署` 都是付费链上操作。按用户长期要求：

- 部署项目合约前，先问用户 owner 跟部署钱包还是跟容器：
  - 跟部署钱包：`--owner wallet`；Agent 钱包 gas 由 Gas Station 代付，用户不付 gas；
  - 跟容器：`--owner container`；权限跟 circuit NFT，管理经容器 `execute`，`0.0013 OKB`/次（实测）；
  - 或 `--owner 0x…` 指定多签/时间锁地址。
- 先跑 `--dry-run`，列出 owner 地址、预测地址、费用/步骤；
- 等用户明确确认；
- 再加 `--yes` 执行；
- 不要自动连续 mint 或自动部署。
