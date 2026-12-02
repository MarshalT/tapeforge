# TapePack CLI 命令参考

CLI 目录：技能根目录 `tapeforge/`（`cli.mjs`、`bootstrap.mjs`、`lib/`、`vendor/`）
Skill 包装：macOS `scripts/tapeforge`，Windows `scripts/tapeforge.ps1` / `scripts/tapeforge.cmd`

## 命令

| 命令 | 作用 | 是否需要发交易 |
|---|---|---|
| `doctor` | 环境自检：Node/npm/ethers/esbuild/solc/onchainos/RPC/目录权限 | 否 |
| `setup` | 缺核心依赖时自动安装；`--with-contract` 同时装 solc | 否 |
| `pack <站点目录>` | 把静态目录打包成 `*-tpk` 产物 | 否 |
| `board` | 没有电路板时：mint → tapeout → open | 是 |
| `circuits` | 扫描地址在指定链上持有的全部电路 NFT | 否 |
| `bind --site <站点> --months <n>` | 激活链上名字（DomainBinding.bind） | 是 |
| `domain list --site <站点>` | 只读列出容器绑定的自有域名（Bound 日志扫描 + 缓存） | 否 |
| `domain check <域名> --site <站点>` | 只读检查链上绑定、TXT、CNAME、响应头 | 否 |
| `domain bind/renew <域名> --site <站点> --months <n>` | 绑定/续期自有域名（DomainBinding.bind） | 是 |
| `domain unbind <域名> --site <站点>` | 解绑自有域名（DomainBinding.unbind） | 是 |
| `plan <产物目录> --site <站点>` | 只读读取链上现状并生成计划 | 否 |
| `estimate <目录>` | 只读估算三链（bnb/xlayer/base）上链费用 | 否 |
| `inspect <站点\\|容器>` | 只读盘点链上文件、字节、分片、SHA、重写 gas | 否 |
| `diff <目录> --site <站点>` | 只读预演本地与链上的差异和写入计划 | 否 |
| `sites <地址\\|--agent>` | 只读按钱包地址反查各链持有的站点 | 否 |
| `publish <产物目录> --site <站点>` | 发布已有 pack 产物（`--cleanup` 可清旧文件） | 是 |
| `deploy <站点目录> --site <站点>` | 打包 + 发布 | 是 |
| `contract compile <项目目录> --contract <名>` | 编译 Solidity，生成统一 artifact | 否 |
| `contract deploy --artifact <json>` | 部署项目合约（CREATE / CREATE2，`--owner` 选归属） | 是 |
| `contract call --address <合约> --fn <签名>` | 调用合约：只读 / 钱包直调 / 经容器 execute | 读否，写是 |

## 常用参数

- `--agent`：本机 OnchainOS Agent 钱包；与 `--key` 二选一。
- `--key env:VAR` / `--key file:/abs/path`：本地私钥；不接受命令行明文。
- `--site 275.2.265` / `--site https://275-2-265.tapekit.org/`：站点名或网关 URL。
- `--dry-run`：只读估算，不发交易；`board` 和 `publish` 都支持。
- `--yes`：非交互确认。
- `--json`：stdout 只输出一段 JSON；过程日志走 stderr。
- `--quiet`：压缩/建板日志静音。
- `--rpc <url>`：指定 X Layer RPC。
- `--chain <名称>`：链名；当前只支持 `xlayer`（也接受 `x-layer` / `196`）。
- `--chunk-size <bytes>`：1000–24000；macOS/Linux 默认 24000，Windows 默认 8000。
- `--no-resume`：忽略 `deploy-progress.json`，从头发送。
- `--cleanup`：发布后删除链上多余文件（`plan` / `publish` / `deploy` 支持，增量模式自动忽略）。
- `--incremental` / `--full`：增量打包（只传变化文件）/ 整体重传。
- `--no-prune` / `--force-prune` / `--keep <路径>`：控制打包裁剪。
- `--fresh`：`inspect` 跳过缓存直读链上。
- `--owner wallet|container|0x…`：`contract deploy` 的 owner 归属；`--container 0x…` 可直接指定容器。
- `--fn` / `--args` / `--abi` / `--read`：`contract call` 的函数签名、JSON 参数、ABI 文件、只读模式。

## 环境自检 / 首次安装

技能包不携带 `node_modules`。`scripts/tapeforge` 在首次调用时会先执行：

```bash
node bootstrap.mjs --ensure --quiet
```

只检查并安装核心依赖 `ethers` 与 `esbuild`；`solc` 默认不装。也可以手动运行：

```bash
./scripts/tapeforge doctor
./scripts/tapeforge doctor --json
./scripts/tapeforge doctor --fix
./scripts/tapeforge setup --with-contract
```

- `doctor`：只检查，不改环境；输出 Node/npm/ethers/esbuild/solc/onchainos/RPC/目录权限。
- `setup`：缺 `ethers` / `esbuild` 时自动 `npm install`。
- `--with-contract`：同时安装可选 `solc`。
- `--no-rpc`：跳过 RPC 连通性检查。
- Node 版本不够、npm 不可用、OnchainOS 缺失时只提示，不静默安装系统级程序。

## bind 专用参数

- `--site <站点>`：要激活的站点名。
- `--months <n>`：1–120；value = `n × monthlyFee`。X Layer 当前 `monthlyFee` 为 0，也要调用一次。
- 只有电路 NFT 持有人能 bind；容器未 open 时先 `board --token`。

## domain 专用参数

- `domain list --site <站点>`：扫 `Bound` 日志，按 `topics[2]`（容器）过滤；默认最近 100 万块，`--full` 从 `bindingBlock` 全量扫；`--no-cache` 强制重扫；结果缓存 `~/.tapepack/domain-bindings-196-<容器>.json`。
- `domain check <域名> --site <站点>`：读链上 `isLive` / `paidUntil`，再用 DNS-over-HTTPS 查 `_tapeout.<域名>` TXT 与 CNAME，最后 `HEAD https://<域名>/` 校验 `x-tapeout-container`；未全就绪退出码 3。
- `domain bind <域名> --site <站点> --months <n>`：`n` 1–120；默认必须显式 `--dry-run` 或 `--yes`；`value = n × monthlyFee`。容器必须在 DomainBinding 里 live。
- DNS 固定两条：`TXT _tapeout.<域名> = 容器地址`，`CNAME <域名> = xlayer-origin.hashport.org`；根域名不能 CNAME，用子域名或 ALIAS/ANAME。
- 域名与站点名共用同一个 `DomainBinding` 合约；`domain` 只处理含字母的自有域名，`275.2.265` 这类站点名会被过滤掉。

## circuits 专用参数

- `--chain xlayer`：指定链；当前只支持 X Layer。
- `--address 0x...`：要扫描的钱包地址。
- `--agent`：用本机 OnchainOS Agent 钱包地址；与 `--address` 二选一。
- `--no-cache`：忽略 CPU 列表缓存，强制重新读取全部 CPU。
- 都不传地址时，CLI 会尝试读取本机 Agent 钱包；读不到则要求显式提供 `--address`。
- 只读命令，不发交易，不需要私钥。

CPU 列表默认缓存到 `~/.tapepack/cpu-cache.json`，缓存按 `chainId + factory` 分组。每次扫描先读一次 `cpuCount()`：数量不变直接复用；数量变大只追加新增 CPU；数量变小或缓存损坏则全量重建。电路持仓和 tokenId 不缓存，每次实时读取。当前按 factory 只追加 CPU 设计；如果 factory 能替换已有 CPU，需要 `--no-cache` 全量刷新。

扫描逻辑：遍历 factory 的 `cpuCount`，对每个 CPU 读 `balanceOf(address)` 得到总数；对有持仓的 CPU，再用 `nextId()` + `ownerOf(tokenId)` 列出具体电路，并查 `opener.accountOf`、容器是否开通、链上文件数和域名公开状态。

## 发布前预检

建站请求的默认顺序：先在本地完成站点并 `pack`，不要一开始就查钱包。准备 `publish` / `deploy` 时：

1. `tapeforge circuits --chain xlayer --agent --json` 检查 Agent 登录、地址和电路板。
2. 用户指定了站点时，再 `tapeforge plan ./site-tpk --site <站点>` 核对 `owner / opened / canEdit`。
3. `total=0` 时停止，不自动建板；先问用户购买/受让已有电路板，还是新建（mint 付费，先 dry-run 报价）。
4. 目标站点不属于当前钱包、未 open 或未 bind 时，先处理对应问题，再发布。

## 链上盘点 / 差异预演 / 按钱包反查

```bash
tapeforge inspect 275.2.265                      # 链上文件、字节、分片、SHA、重写 gas
tapeforge inspect 0x78a9… --fresh --json         # 跳过缓存
tapeforge diff ./site --site 275.2.265           # same/changed/added/removed + 计划
tapeforge sites --agent --chain xlayer           # 按钱包反查站点
tapeforge estimate ./site                        # 三链费用对比
```

- `inspect` 读 `pathCount/pathsRange/fileInfo`，`--fresh` 绕过本地缓存。
- `diff` 目录里有 `tapepack-pack.json` 直接用，否则先打包到临时目录；链上入口已是 `index.html` 时不生成多余的 `setFallback`；点目录文件（`.well-known` 等）单独保留，计入 `keptDot`。
- `sites` 首次跨链扫描约 40 秒，之后走缓存。
- `estimate` 只估算写入费用，不含服务费。

## 按量清理

`publish` / `deploy` / `plan` 加 `--cleanup`：把「链上存在但本次产物不引用」的文件计划成 `removeFile`。

- 口径是整站：目录必须是完整产物，否则会误删仍在用的卷。
- `--incremental` 时自动忽略，避免删掉入口仍引用的旧卷。
- `removeFile` 是撤销 registry 登记，网关不再提供该路径；旧 calldata 永久留在链上，已花的写入费不退。

## board 专用参数

- `--processor <n>`：处理器序号；不传时自动扫描所有还有供应的处理器，按 `mintPrice + protocolFee` 选 OKB 总价最低的（BEM 计价不参与比价）。
- `--cpu <address>`：直接指定处理器地址；CLI 会反查序号。
- `--token <id>`：已有电路 NFT，只补 open 或复用。
- `--state <path>`：状态文件，默认 `./.tapepack-board.json`。

## contract compile 专用参数

- `<项目目录>`：Solidity 项目根目录。
- `--contract <名>`：必填，要编译的合约名。
- `--framework auto|solc|hardhat|foundry`：默认 auto；有 foundry.toml 用 Foundry，有 hardhat.config 用 Hardhat，都没有用内置 solc。
- `--sol <文件>`：内置 solc 只编译指定 `.sol`；不传则编译 `contracts/` 或 `src/` 下的全部 `.sol`。
- `--out <文件>`：artifact 输出路径；默认 `<项目>/.tapepack/contracts/<合约名>.json`。
- 内置 solc 版本 `0.8.39`，optimizer runs 200，evmVersion `paris`。

## contract deploy 专用参数

- `--artifact <path>`：`contract compile` 产出的统一 artifact JSON。
- `--key env:VAR` / `--key file:/abs/path`：普通私钥钱包，默认标准 CREATE。
- `--agent`：本机 OnchainOS Agent 钱包，默认 CREATE2；与 `--key` 二选一。
- `--owner wallet|container|0x…`：owner 归属，**构造函数首参为 `address` 时必填**（缺失直接报错，dry-run 也过不了）。`wallet` 用签名钱包地址；`container` 用站点容器（配 `--site` 或 `--container`）；`0x…` 用指定地址。owner 会被注入构造函数**第 1 个参数**，因此构造函数第一个参数必须是 `address`。
- `--container <address>`：直接指定容器地址，等价于 `--owner container` 的地址来源。
- `--create2`：普通私钥钱包也走 CREATE2（Arachnid 工厂）。
- `--factory <address>`：CREATE2 工厂；默认 `0x4e59b44847b379578588920cA78FbF26c0B4956C`。
- `--salt <string|0x64hex>`：CREATE2 salt；不传默认 `keccak256("tapepack:<合约名>")`，正式项目请显式传唯一 salt。
- `--constructor-args '<JSON array>'`：构造函数参数，也可 `@file.json` 从文件读；用了 `--owner` 后只给 owner 之后的参数。
- `--value <wei>`：部署时发送的 OKB value，默认 `0`。
- `--dry-run`：只读估算，输出 `mode / owner / predictedAddress / initCodeChars / gasEstimate`，不发交易。
- `--yes`：非交互付费确认；普通终端没有 `--yes` 会交互确认。

## contract call 专用参数

- `--address <0x…>`：已部署合约地址（必填）。
- `--fn <签名>`：如 `"balanceOf(address)"`、`"setCap(uint256)"`（必填）。
- `--args '<JSON array>'`：按函数签名的参数顺序；个数不符会直接报错。
- `--artifact <json>` 或 `--abi <json>`：ABI 来源，可复用 `contract compile` 的产物。
- `--read`：只做 `eth_call` 并解码返回值，不发交易、不需要私钥。
- `--container <0x…>` 或 `--site <站点>`：经容器 `execute(to,0,calldata,0)` 调用，先读 `EXEC_FEE()` 作为 value（实测 X Layer 站点容器 `0.0013 OKB`/次）；不给则钱包直调。
- `--dry-run` / `--yes`：估算 / 广播确认。
- Agent 钱包访问 `EXEC_FEE`、`owner()` 等只读函数可直接用 `--read`，无需容器包装。

## contract 的输出与注意

- 普通钱包标准 CREATE 的 `msg.sender` 是钱包；Agent / `--create2` 的 `msg.sender` 是工厂。
- 合约若写 `Ownable(msg.sender)`，CREATE2 后 owner 会是工厂（锁死）；用 `--owner wallet|container|0x…` 把 owner 注入构造参数第 1 位即可与 `msg.sender` 解耦。
- owner=容器时，部署钱包不是 owner，管理调用必须 `contract call --container/--site` 走容器 `execute`，每次付 `EXEC_FEE`（X Layer 实测 0.0013 OKB）。
- 部署后 CLI 会读 `owner()`；与期望 owner 不一致会打印警告（例如构造参数顺序写错）。
- Agent 钱包 `--input-data` 受命令行长度限制：Windows 约 32K 字符，CLI 对 Agent CREATE2 设 26K 字符阈值；大合约请用普通钱包。



## 典型输出

```text
处理器    #2 0xE0EF4FffD869cBD24b2F83E6d2d83109937E05ff
晶体管    0xe9a171b6CB5bCE21A9E433A255533d33d82e977f
电路 NFT  27
容器      0x7783992D51E8b7588683633AC463a5591BF51208
站点      27.2.2
入口      https://27-2-2.tapekit.org/
```

## JSON 字段

`board --json` 返回：

- `cpu`、`transistors`、`tokenId`、`container`、`opened`
- `site`、`gateway`
- `fees.mintCostWei`、`fees.tapeoutFeeWei`、`fees.openFeeWei`、`fees.bem`
- `steps`、`dryRun`、`noop`

`publish --json` 返回计划、`sent`、`completed`、`total`；`plan --json` 返回只读站点信息和计划。

`circuits --json` 返回：

- `chain`、`chainId`、`rpc`、`address`
- `cpuCount`、`processorsScanned`、`total`
- `cpuCache`：`mode`（`hit` / `incremental` / `rebuild`）、`path`、`blockNumber`
- `boards[]`：`cpuIndex`、`cpu`、`tokenId`、`site`、`gateway`、`container`、`opened`、`pathCount`、`fallback`、`canEdit`、`live`
- `warnings[]`：无法枚举 tokenId 等降级说明

## 退出码

- `0`：成功，或 dry-run/noop。
- `1`：参数、RPC、权限、交易失败等错误；错误信息在 stderr。
