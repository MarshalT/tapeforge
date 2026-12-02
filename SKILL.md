---
name: tapeforge
description: "在 X Layer 上从零建站并发布静态网站：已有容器直接发布；没有电路板时一键 mint 晶体管、tapeout 流片、open ERC-6551 容器，再用内置 TapePack 压缩内核打包并发布。也覆盖链上只读盘点（inspect / diff / sites）、按量清理旧文件，以及项目 Solidity 合约的编译、按 owner 归属部署（钱包或容器）与调用。适用于静态站上链、TapeOut/TapeKit 建站、带合约的网站从零开发到部署、Agent 钱包或私钥发布、电路 NFT 所有权与容器权限排查。"
---

# TapeForge

> 命名约定：**TapeForge** 是本项目的 CLI 与建站/发布工具；**TapePack** 是它使用的压缩档案格式与内核（`@tapepack/core@0.2.4`），已内置，不需要单独安装。文档里的命令一律是 `tapeforge`。

把静态网站发布到 X Layer 的 TapeOut/TapeKit 容器，并把项目自己的 Solidity 合约编译、部署到 X Layer。覆盖三条路径：

1. **已有容器**：先建站，发布前预检，再 `plan` / `publish` / `deploy`。
2. **没有电路板**：先问用户购买/受让还是新建；用户确认新建后再 `board` mint → tapeout → open，最后发布。
3. **项目带合约**：`contract compile` 编译 → `contract deploy` 部署 → 前端填入合约地址 → 再走建站/发布预检。

网站所有权跟**电路 NFT**走，不跟钱包走；`board` 创建的是 circuit NFT + ERC-6551 容器，不是独立站点合约。项目自己的合约是另一套，所有权取决于部署方式和构造函数。

## 先决条件

- Node.js >= 20；技能包只带 CLI 代码，不携带 `node_modules`。首次运行 `scripts/tapeforge` 会自检并自动安装核心依赖 `ethers` 与 `esbuild`（打包压缩需要）；NPM 不可用或 Node 版本不够时只提示，不会静默改系统环境。
- 链：X Layer（chainId `196`，币种 OKB）。
- 签名二选一：
  - `--agent`：本机 OnchainOS Agent 钱包（Gas Station 代付，需 `onchainos wallet status --chain xlayer` 已登录）。
  - `--key env:变量名` 或 `--key file:/绝对路径`：本地私钥；不要把私钥写进对话或仓库。
- 建板需要 OKB 支付 mint / tapeout / open 费用；先用 `board --dry-run` 看报价。
- 带合约项目需要 Solidity 编译环境：
  - 运行 `scripts/tapeforge setup --with-contract` 安装可选 `solc@0.8.39`；
  - 或项目使用 Hardhat（`npx hardhat compile`）；
  - 或项目使用 Foundry（`forge build`，需先装 `forge`）。

## 决策树

```
收到建站请求
├─ 1. 先建站，不碰钱包
│    └─ 写/改站点 → 本地预览 → tapeforge pack ./site --out ./site-tpk
├─ 2. 发布前预检（任何 publish / deploy 之前必须执行）
│    ├─ tapeforge circuits --chain xlayer --agent --json
│    ├─ 钱包未登录 / 地址读不到
│    │    └─ 停，提示 onchainos wallet login 或改用 --key；不要继续发布
│    ├─ 钱包里没有电路板（total=0）
│    │    └─ 停，不自动 mint；问用户：购买/受让已有电路板，还是新建（mint 付费）
│    ├─ 有电路板，但目标站点不是当前钱包的
│    │    └─ 停，提示转移/购买，或改用当前钱包持有的站点
│    ├─ 目标站点未 open / 未 bind
│    │    ├─ 未 open → tapeforge board --token <id> --cpu <cpu地址>
│    │    └─ 未 bind → tapeforge bind --site <站点> --months 1
│    └─ 通过 → 进入发布
└─ 3. 发布
     └─ tapeforge publish ./site-tpk --site <站点> --agent --yes
        或 tapeforge deploy ./site --site <站点> --agent --yes

项目是否带 Solidity 合约？
├─ 不带 → 按上面的建站/发布流程
└─ 带 → 先 contract compile → contract deploy
          → 前端填入合约地址
          → 再走建站/发布预检
```

已有站点名（`275.2.265`）或网关 URL 都可以作为 `--site`；CLI 会解析出 `cpu/token/area`。

## 命令行入口

本 Skill 自带包装脚本：

```bash
# 在技能目录内（macOS/Linux）
./scripts/tapeforge --help

# Windows
.\\scripts\\tapeforge.ps1 --help
```

首次运行会先跑 `bootstrap.mjs --ensure`：检查 Node/npm，缺 `ethers` 或 `esbuild` 时自动 `npm install`，只装核心依赖，不装 `solc`。也可以显式自检：

```bash
./scripts/tapeforge doctor
./scripts/tapeforge doctor --json
./scripts/tapeforge setup                 # 缺 ethers / esbuild 时安装
./scripts/tapeforge setup --with-contract # 同时安装 solc（合约编译用）
```

`doctor` 会检查 Node、npm、ethers、esbuild、可选 solc、OnchainOS、RPC、CLI 目录和配置目录是否可写。Node 版本不够或没装 OnchainOS 时只给出安装提示，不会静默安装系统级程序。

默认使用技能根目录的 CLI（`cli.mjs`、`bootstrap.mjs`、`lib/`、`vendor/`），不需要设置外部路径。只有临时想改用另一份 CLI 时，才设置 `TAPEPACK_CLI=/path/to/another-cli`。

Windows 用 `scripts/tapeforge.ps1` 或 `scripts/tapeforge.cmd`；分片默认 8KB，避免命令行参数过长。

### 单文件二进制（可选分发）

技能包本身不带二进制。需要给用户一个不装 Node 依赖的单文件时，在仓库根目录内构建：

```bash
cd /path/to/tapeforge
node build-binary.mjs
# 或指定平台/输出
node build-binary.mjs --target node22-macos-arm64 --out ./dist/tapeforge
```

产物默认 `dist/tapeforge`（Windows 为 `dist/tapeforge.exe`），约 60–65 MB。`ethers` 已打进二进制，`doctor` 显示 `ethers bundled`；`solc` 不打入，合约编译请用项目自己的 Hardhat/Foundry；`onchainos` 仍是外部程序，`--key` 模式不依赖它。macOS 构建默认 ad-hoc 签名，正式对外分发仍需 Developer ID 签名和公证。

## 扫描当前钱包的电路

只读命令，不发交易：

```bash
# 扫描 Agent 钱包在 X Layer 上持有的全部电路 NFT
tapeforge circuits --chain xlayer --agent

# 也可以显式指定地址，或输出 JSON
tapeforge circuits --chain xlayer --address 0x... --json

# 强制忽略 CPU 列表缓存，重新扫全部 CPU
tapeforge circuits --chain xlayer --agent --no-cache
```

它会遍历 factory 当前的全部 CPU，用 `balanceOf` 汇总总数；对有持仓的 CPU，再用 `nextId` + `ownerOf` 列出 tokenId、站点名、CPU 地址、容器地址、是否开通、链上文件数和域名公开状态。电路 NFT 分散在各 CPU，不存在一次 `balanceOf` 就能查全的全局索引；`circuits` 做的是全 CPU 汇总。CPU 列表默认缓存在 `~/.tapepack/cpu-cache.json`：每次先读一次 `cpuCount`，数量没变直接复用，变大只追加新增 CPU，变小或缓存损坏才全量重建；`--no-cache` 强制全量刷新。电路所有权始终实时读取，不缓存。当前只支持 X Layer。

## 链上盘点与差异预演（全部只读）

这三个命令不发交易、不产生服务费，适合在发布前确认“链上到底有什么、这次会发什么”：

```bash
# 链上现状：文件、字节、分片数、SHA、更新时间、整站重写 gas
tapeforge inspect 275.2.265
tapeforge inspect 0x78a9F3940487212dA37F50C9dF118d1006ea97d6 --fresh --json

# 本地与链上差异：same / changed / added / removed，以及要发的 putFile/appendChunk/removeFile
tapeforge diff ./site --site 275.2.265
tapeforge diff ./site-tpk --site 275.2.265 --json

# 不记得站点名时按钱包反查（跨链，首次约 40 秒，之后走缓存）
tapeforge sites --agent --chain xlayer
tapeforge sites 0x8409B9B0AcB9d821B742b3145Fb05FB82dD9316b
```

- `inspect --fresh` 跳过缓存直读链上；不加则命中缓存更快。
- `diff` 的目录里有 `tapepack-pack.json` 就直接用，否则先打包到临时目录，不写源目录。
- 链上入口已是 `index.html` 时，`diff` 不会生成多余的 `setFallback`（上游 CLI 无条件生成这一笔）。
- `.well-known` 等点目录文件单独保留，不计入 `removed`。
- 链上残留但入口已不引用的旧文件会出现在 `removed` 里；清理见下一节“按量清理”。

## 按量清理旧文件

`plan` / `publish` / `deploy` 支持 `--cleanup`：把「链上存在、但本次产物不再引用」的文件计划成 `removeFile`。

```bash
# 先看会删什么（只读）
tapeforge publish ./site --site 275.2.265 --cleanup --dry-run
# 确认后再发
tapeforge publish ./site --site 275.2.265 --cleanup --agent --yes
```

- `--cleanup` 是整站口径：目录必须是完整站点产物，不能只放局部文件，否则会误删仍在用的卷。
- 增量模式（`--incremental`）下 `--cleanup` 会被自动忽略，避免删掉入口仍引用的旧卷。
- 删除是“撤销登记”不是“销毁”：registry 记录被清掉、网关不再提供该路径，但旧交易的 calldata 永久留在链上，用归档节点仍可取回；已花的写入费不退。



## 发布前预检（建站请求默认流程）

收到“帮我建站 / 发布站点”的请求时，顺序固定：

1. **先建站，不先查钱包**：写/改本地站点，先让用户能本地打开；只有准备上链发布时才检查钱包。
2. **发布前检查钱包登录和电路板**：执行 `tapeforge circuits --chain xlayer --agent --json`。这一步会同时读取 Agent 钱包地址并验证登录；如果失败，停止发布，提示先 `onchainos wallet login`，或改用 `--key`。
3. **按结果分支处理**：
   - `total = 0`：停止，不要自动 `board` 或 mint。向用户说明两条路：购买/受让已有电路板与容器，或新建电路板；如果用户选择新建，先跑 `tapeforge board --agent --dry-run` 给出费用和地址，等用户明确确认后再加 `--yes`。
   - 有电路板，但目标 `--site` 不在列表里，或 `plan` 显示 `owner` 不是当前钱包：停止，提示先转移/购买该电路板，或改用当前钱包持有的站点；不要强行发布。
   - 目标电路板存在但容器未 open：执行 `tapeforge board --token <id> --cpu <cpu地址>` 补 open。
   - 容器已 open 但域名未公开：执行 `tapeforge bind --site <站点> --months 1 --agent --yes`。
4. **只有预检通过才发布**：再执行 `publish` 或 `deploy`。用户只要求做页面、不要求上链时，不触发钱包检查，直接交付本地站点。

`total=0` 时可以直接这样问用户：

> 当前钱包里没有可用于发布的电路板。你可以购买/受让一块已有电路板和容器，或者新建一块（需要 OKB）。你想选哪种？如果新建，我先跑 dry-run 给你报价。

如果用户已经明确指定站点，建议在预检时同时跑：

```bash
tapeforge plan ./site-tpk --site <站点>
```

用它核对 `owner / opened / canEdit / pathCount`；`plan` 不通过就不要进入 `publish`。

## 从零写站点

1. 复制 `assets/starter-site` 到工作目录，先把 `index.html` 改成目标内容。
2. 优先单页 + 内联 CSS；必须引用的图片/JS 用相对路径，不要用 `/` 开头的绝对路径或外链 CDN。
3. 入口固定为 `index.html`；避免运行时请求、登录态、后端接口，TapePack 是纯静态链上文件。
4. 本地先用浏览器打开确认；需要发布时先走上面的发布前预检，再执行 `tapeforge pack` / `deploy`。

## 路径 A：已有容器

先建站并打包；发布前按上面的预检流程跑 `tapeforge circuits --chain xlayer --agent --json`，确认钱包已登录且持有目标电路板，再执行：

```bash
# 1) 只读检查：持有人、是否 open、能否编辑、已有文件、计划笔数
tapeforge plan ./site-tpk --site 275.2.265

# 1.5) 可选：逐文件对账，确认这次到底会发/删什么
tapeforge diff ./site-tpk --site 275.2.265

# 2) 发布已有 pack 产物
tapeforge publish ./site-tpk --site 275.2.265 --agent --yes

# 2.5) 需要清掉链上已不引用的旧文件时（先不带 --yes 看计划）
tapeforge publish ./site-tpk --site 275.2.265 --cleanup --dry-run

# 3) 或一条命令：打包 + 发布
tapeforge deploy ./site --site 275.2.265 --agent --yes
```

- `plan` 不需要私钥；会输出 `opened`、`canEdit`、`pathCount`、fallback 和计划。
- 如果 `plan` 显示“未开通”，先 `tapeforge bind --site <site> --months 1 --agent --yes` 激活名字。
- 当前钱包不是持有人且没有 `setOperator` 授权时，`publish` 会报没有编辑权限；需要持有人先 `setOperator`，或把 NFT 转给当前钱包。
- 已有容器但 `live: false` 时仍可写文件；域名公开需要 binding 生效。

## 路径 B：没有电路板（必须先问用户）

**不要收到建站请求就自动 `board`。** 先完成本地建站，发布前预检发现 `total=0` 后，把选择给用户：

- 购买/受让已有电路板与容器；
- 或新建电路板（mint → tapeout → open，需要 OKB）。

只有用户明确选择新建，并且看过 dry-run 报价后，才执行：

```bash
# 0) 用户已确认新建并接受报价
# 1) 先看报价和步骤，不发交易
tapeforge board --agent --dry-run --state ./board-state.json

# 2) 真实一键建板：mint 1 个晶体管 → tapeout 极简网表 → open 容器
tapeforge board --agent --state ./board-state.json --yes

# 3) 激活链上名字：新容器 open 后还必须 bind，否则网关只显示“未开通”
tapeforge bind --site 27.2.2 --months 1 --agent --yes

# 3.5) 可选：绑定自有域名（先 dry-run，确认后再 --yes）
tapeforge domain bind app.example.com --site 27.2.2 --months 12 --dry-run
tapeforge domain bind app.example.com --site 27.2.2 --months 12 --agent --yes
tapeforge domain check app.example.com --site 27.2.2

# 4) 用输出里的 site 发布
tapeforge deploy ./site --site 27.2.2 --agent --yes
```

`board` 默认自动扫描所有**晶体管还有剩余供应**的已有处理器，按 `mintPrice + protocolFee` 选 **OKB 总价最低**的；也可以通过 `--processor 12` 指定序号，或 `--cpu 0x...` 指定处理器地址（CLI 会反查序号）。BEM 计价的处理器不参与自动比价。当前 CLI **不创建新 CPU**；如果所有处理器供应都耗尽，先用 tapecode 创建 CPU，再用 `--cpu` 接管建板。

`board` 会写状态文件（默认 `./.tapepack-board.json`，建议显式 `--state`）：

- 记录 `cpu`、`transistors`、`tokenId`、`container`、`opened`。
- 如果 tapeout 成功但 open 失败，重跑同一 `--state` 会跳过已完成的流片，只补 open。
- 已有 NFT 但状态丢失时：`board --token <id> --cpu <cpu地址>`。

## 路径 C：带合约的网站项目

### 1. 写合约

从模板开始：

```bash
cp -R "$SKILL_DIR/assets/starter-contract" ./my-project
```

Windows 下用 `Copy-Item -Recurse` 复制同一个目录；`$SKILL_DIR` 换成 Windows 上实际的技能目录。

模板 `contracts/StarterCounter.sol` 构造函数是：

```solidity
constructor(address initialOwner, string memory initialLabel)
```

显式传 owner，是为了兼容 CREATE2：工厂部署时 `msg.sender` 是工厂，不是 Agent 钱包；如果写成 `Ownable(msg.sender)`，owner 会变成工厂。

### 2. 编译

```bash
tapeforge contract compile ./my-project --contract StarterCounter
```

默认 `--framework auto`：

- 有 `foundry.toml` → `forge build`；
- 有 `hardhat.config.*` → `npx hardhat compile`；
- 都没有 → 内置 `solc 0.8.39`。

产物在 `./my-project/.tapepack/contracts/StarterCounter.json`，统一包含 `abi / bytecode / deployedBytecode`。

### 3. 选 owner 归属（必须问用户）

部署任何项目合约前，**必须问用户**，不要默认选部署钱包，也不要默认选容器。CLI 用 `--owner` 显式指定，owner 会被注入构造函数的**第 1 个参数**：

| 写法 | owner 是谁 | 管理调用方式 |
| --- | --- | --- |
| `--owner wallet` | 当前签名钱包（`--agent` 的 Agent 钱包，或 `--key` 的 EOA） | 钱包直接调 `onlyOwner` |
| `--owner container` | 站点容器地址（`--site` 或 `--container` 解析） | 必须经容器 `execute`，每次 `0.0013 OKB`（实测 X Layer） |
| `--owner 0x…` | 指定地址（多签、时间锁） | 由该地址的控制方调用 |

约束：

- 合约构造函数第一个参数必须是 `address`，否则 CLI 直接报错；
- `--constructor-args` 从此只给后面的参数，不再包含 owner；
- 构造函数首参是 `address` 时 `--owner` **必填**：缺失 CLI 直接报错，dry-run 也过不了；首参不是 `address` 的合约不需要 `--owner`；
- 容器模式的 owner 是合约地址，部署钱包不是 owner，**没有 `contract call` 就调不动管理函数**。

先只做 `--dry-run`，把两种选择的 owner 地址、预测地址、gas 列给用户；用户明确选择后再加 `--yes`。未确认前不要发交易。

### 4. 部署

```bash
# owner = Agent 钱包（创建即由 CLI 注入构造参数）
tapeforge contract deploy \
  --artifact ./my-project/.tapepack/contracts/StarterCounter.json \
  --agent --owner wallet \
  --constructor-args '["hello"]' \
  --dry-run

# owner = 站点容器
tapeforge contract deploy \
  --artifact ./my-project/.tapepack/contracts/StarterCounter.json \
  --agent --owner container --site 27.2.2 \
  --constructor-args '["hello"]' \
  --dry-run

# 普通私钥钱包（标准 CREATE），owner = 指定地址
tapeforge contract deploy \
  --artifact ./my-project/.tapepack/contracts/StarterCounter.json \
  --key env:TAPEPACK_PRIVATE_KEY --owner 0x<地址> \
  --constructor-args '["hello"]' \
  --yes
```

输出会给出 `mode / owner / predictedAddress / initCodeChars / gasEstimate`；`--dry-run` 不发交易、不读私钥。

### 5. 调用已部署合约

```bash
# 只读（eth_call，不发交易、不花钱、不要私钥）
tapeforge contract call --artifact ./my-project/.tapepack/contracts/StarterCounter.json \
  --address 0x<合约> --fn "label()" --read

# 直调（owner 是钱包时）
tapeforge contract call --artifact ./my-project/.tapepack/contracts/StarterCounter.json \
  --address 0x<合约> --fn "setLabel(string)" --args '["hi"]' --agent --dry-run

# 经容器调用（owner 是容器时，自动包成 execute 并付 EXEC_FEE）
tapeforge contract call --artifact ./my-project/.tapepack/contracts/StarterCounter.json \
  --address 0x<合约> --fn "setLabel(string)" --args '["hi"]' \
  --agent --container 0x<容器> --dry-run
```

- 给 `--container` 或 `--site` 才走容器；不给就是钱包直调。
- 容器路径会先读容器 `EXEC_FEE()`，把 `execute(合约, 0, calldata, 0)` 发给容器，value = 执行费。
- `--dry-run` 打印模式、目标、执行费、data 长度和 gas 估算；`--yes` 才广播。
- 容器 `execute` 只能由容器 owner 发；容器 owner 不是当前钱包时会 revert，先用 `contract call --fn "owner()" --read` 核对。

### 6. 前端填地址并发布

把部署输出的 `contractAddress` 和 chainId `196` 写进前端配置，然后：

```bash
tapeforge deploy ./my-project/site --site 27.2.2 --agent --yes
```

详细规则见 `references/contracts.md`，包括：

- 三种编译来源和安装命令；
- 普通钱包 CREATE / CREATE2、Agent CREATE2 的区别；
- `--owner wallet|container|0x…` 两种（三种）所有权归属与构造参数注入规则；
- 容器 owner 的管理调用路径：`contract call --container/--site` 与 `EXEC_FEE`；
- Agent 钱包命令行 calldata 长度限制；
- 从零到发布的完整命令序列。

## 发布后验收

```bash
# 只读核对链上文件数与入口
tapeforge plan ./site-tpk --site <site>

# 逐文件对账：确认链上就是这次产物
tapeforge diff ./site-tpk --site <site>

# 浏览器打开（TapeKit 首次加载可能要几十秒）
open "https://<token>-2-<cpu>.tapekit.org/"
```

- `pathCount` 增加、`fallback` 是 `index.html`，说明文件已写入。
- `diff` 显示 `删除 0 个` 且 `上传量 0`，说明链上与本地完全对齐。
- 首次打开如果停在“正在准备/加载中”，等 30–60 秒再刷新；网关需要装配卷。
- 站点大小、分片和交易数见 `references/limits.md`。

### 发布完成后的可选赞赏询问

发布成功并完成上面的验收后，在最终回复里主动询问一次用户是否愿意赞赏作者。不要在发布前问，也不要把赞赏作为发布条件；用户拒绝或未回应时，不再重复追问。

可直接这样问：

> 站点已经发布成功。如果 TapeForge 这次帮你省下了 Gas，是否愿意赞赏作者？完全自愿，不影响任何功能。

如果用户表示愿意，给出完整地址：

```text
0xa6ca31432dea2bac65bbe81dcb552b13f4f3608b
```

- 仅接收 X Layer / EVM 资产；提醒用户转账前自行核对完整地址。
- Agent 只展示地址，不自动发起转账，不读取私钥，不把赞赏与发布结果绑定。
- 同一会话里已经问过且用户拒绝的，后续发布不再重复询问，除非用户主动提起。

## 关键规则

- **发布预检**：建站请求先做本地站点；任何 `publish` / `deploy` 前必须跑 `tapeforge circuits --chain xlayer --agent --json`，确认钱包已登录且持有目标电路板。`total=0` 时停止，不自动 `board` / mint，先问用户购买/受让还是新建。
- **所有权**：`cpu.ownerOf(tokenId)` 是控制钱包；容器地址是 `opener.accountOf(cpu, tokenId)`。转卖/转出 NFT，网站、容器、剩余开通时间一起走；原持有人默认失去编辑权。详见 `references/ownership.md`。
- **自有域名**：`domain bind <域名> --site <站点>` 与 `bind` 共用 `DomainBinding`，只产生 Gas；还需 DNS 加 `TXT _tapeout.<域名> = 容器地址` 和 `CNAME <域名> = xlayer-origin.hashport.org`。根域名不能 CNAME。`domain check` 校验链上、TXT、CNAME 和响应头；`domain list` 默认扫最近 100 万块，`--full` 全量。
- **激活**：`open` 只开通容器，不等于域名可用。新站还要持有人调用 `DomainBinding.bind("名字.tape", 容器, 月数)`；X Layer 当前 `monthlyFee` 为 0 也必须调用一次，否则网关显示“This on-chain name is not activated”。
- **编辑权**：`SiteRegistry` 是 `onlyEditor`；持有人或持有人通过 `setOperator` 临时授权的人可写。挂单期间不能编辑，需先下架。
- **费用**：CLI 不收服务费；链上 mint/tapeout/open 费用付给协议。`--agent` 的 Gas Station 只代付 gas，不代付 open 等 value。
- **大站**：硬限制 5000 文件 / 64MB；20MB 整站约 858 笔交易，不适合当普通网页首发。详见 `references/limits.md`。
- **项目合约所有权**：必须用 `--owner` 显式选，`wallet`（签名钱包）/ `container`（站点容器）/ `0x…`（指定地址）；owner 由 CLI 注入构造函数第 1 个参数，所以构造函数第一个参数必须是 `address`，`--constructor-args` 只给后面的参数。构造函数首参是 `address` 时漏写 `--owner` 会直接报错（dry-run 也过不了），不会退化成 CREATE2 工厂当 owner。owner=容器时，管理调用必须经 `contract call --container/--site` 包成容器 `execute`，本机实测 X Layer 每次 `0.0013 OKB`。详见 `references/contracts.md` 和 `references/ownership.md`。
- **付费确认**：`mint / tapeout / open / bind / domain bind/unbind / 合约部署` 都是付费链上操作。先 `--dry-run` 列费用/地址，等用户明确确认后再加 `--yes`；不要自动连续 mint 或自动部署。
- **赞赏询问**：发布成功且验收通过后，可询问一次是否赞赏作者；自愿、不自动转账、不作为发布条件。地址见“发布完成后的可选赞赏询问”。

## 资源

- `scripts/tapeforge`：调用仓库根目录 CLI 的包装脚本（macOS/Linux；Windows 用 `scripts/tapeforge.ps1` / `.cmd`），首次运行自动补核心依赖。
- 仓库根目录：CLI 代码（`cli.mjs`、`bootstrap.mjs`、`lib/`、`vendor/`）和 package 清单；不携带 `node_modules`。
- `bootstrap.mjs`：环境自检/首次安装入口，支持 `--fix`、`--with-contract`、`--json`、`--no-rpc`。
- `build-binary.mjs`：用 esbuild + `@yao-pkg/pkg` 生成单文件 CLI，模板作为 pkg asset 嵌入。
- `assets/starter-site/index.html`：可直接改的静态站起点。
- `assets/starter-contract/contracts/StarterCounter.sol`：带显式 owner 的合约模板，兼容 CREATE2。
- `references/cli-reference.md`：完整命令、参数、退出码（含 `inspect / diff / sites / estimate`、`contract compile/deploy/call`）。
- `references/contracts.md`：合约编译、`--owner` 两种归属、容器 execute 调用、编译环境安装。
- `references/ownership.md`：容器/NFT/编辑权/转移/激活规则，以及项目合约所有权区别。
- `references/limits.md`：分片、gzip、20MB 实测、平台差异。
- `references/troubleshooting.md`：supply cap、Agent 确认、RPC、页面打不开等。
