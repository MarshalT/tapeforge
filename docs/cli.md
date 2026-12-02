# TapeForge CLI

把静态站点压缩成 TapePack/DeWEB 档案，并用本地私钥或 Agent 钱包发布到 X Layer。CLI 直接使用 `@tapepack/core` 的压缩与装配模块，不经过浏览器或宿主，也不生成任何服务费转账。

CLI 支持两种签名方式：

- 本地私钥 EOA：`--key env:...` 或 `--key file:...`，自付 Gas；
- 本机 OnchainOS Agent 钱包：`--agent`，不读私钥，Gas 由 Gas Station 代付。

`--agent` 仍然不产生服务费。

## 安装

技能包/仓库不携带 `node_modules`。首次运行先自检，缺核心依赖时自动安装：

```bash
node bootstrap.mjs --fix
node bootstrap.mjs --json --no-rpc
```

也可通过包装命令：

```bash
./scripts/tapeforge doctor
./scripts/tapeforge setup --with-contract
```

`bootstrap.mjs` 只使用 Node 内置模块，可以在依赖缺失时先运行。默认只装核心依赖 `ethers` 与 `esbuild`（打包压缩需要）；`solc` 是可选依赖，只有 `--with-contract` 或合约编译时才安装。

也可以把 CLI 链接成全局命令（先装核心依赖）：

```bash
node bootstrap.mjs --fix
npm link
tapeforge --help
```

不安装全局命令时，使用包装脚本或先运行 `node bootstrap.mjs --ensure --quiet`，再执行 `node cli.mjs`。在仓库根目录也可以走 npm 脚本：

```bash
npm run --silent pack -- ./site --out ./.tapepack --json
```

`--silent` 是必要的：否则 npm 会把脚本头写到 stdout，破坏 JSON 管道。

## 单文件二进制

技能包不携带二进制；需要分发单文件时，在 CLI 目录构建：

```bash
node build-binary.mjs
# 或指定平台
node build-binary.mjs --target node22-macos-arm64 --out ./dist/tapeforge
```

产物默认在 `dist/tapeforge`（Windows 为 `dist/tapeforge.exe`）。`build-binary.mjs` 会在 `dist/.build` 临时目录里安装构建依赖、用 esbuild 打成 CJS、再用 `@yao-pkg/pkg` 生成单文件；不会污染技能目录。

二进制边界：

- `ethers` 打入二进制，`doctor` 会显示 `ethers bundled`；
- `solc` 不打入二进制，合约编译请用项目自己的 Hardhat/Foundry，或使用完整版 CLI；
- `onchainos` 是外部钱包程序，仍需单独安装；`--key` 模式不依赖它；
- `loader-template.html` 通过 pkg asset 嵌入，`pack` 不依赖外部 vendor 目录；
- macOS 构建默认会 ad-hoc 签名；正式分发仍需 Developer ID 签名和公证。

## 快速开始

### 0. 没有电路板：先一键建板

```bash
# 只读报价：自动在所有还有晶体管的处理器中选 mint 总价最低的
node cli.mjs board --agent --dry-run --state ./.tapepack-board.json

# 真实执行：mint 1 个晶体管 → tapeout 极简网表 → open ERC-6551 容器
node cli.mjs board --agent --state ./.tapepack-board.json --yes
```

输出会包含（示例；实际处理器按最低价自动选择）：

```text
处理器    #2 0xE0EF4FffD869cBD24b2F83E6d2d83109937E05ff
电路 NFT  27
容器      0x7783992D51E8b7588683633AC463a5591BF51208
站点      27.2.2
入口      https://27-2-2.tapekit.org/
```

已有电路 NFT 但容器未开通时：

```bash
node cli.mjs board --agent --cpu <cpu地址> --token <tokenId> --state ./.tapepack-board.json --yes
```

`--processor` 可指定处理器序号；不传时自动扫描所有还有供应的处理器，按 `mintPrice + protocolFee` 选 OKB 总价最低的（BEM 计价的处理器不参与自动比价）。当前 CLI 不创建新 CPU；所有处理器都满时需先用 tapecode 创建 CPU，再用 `--cpu` 建板。

`open` 只开通容器，不等于域名可访问。新站还要持有人激活一次：

```bash
node cli.mjs bind --site 27.2.2 --months 1 --agent --yes
```

X Layer 当前 `monthlyFee` 为 0，但仍需调用 `DomainBinding.bind` 一次；否则网关会显示 “This on-chain name is not activated”。

### 绑定自有域名（可选）

链上名字之外，还可以把自有域名绑到同一个容器。`domain` 子命令和 `bind` 共用 `DomainBinding`：

```bash
node cli.mjs domain list --site 275.2.265 [--full] [--no-cache] [--json]
node cli.mjs domain check app.example.com --site 275.2.265
node cli.mjs domain bind app.example.com --site 275.2.265 --months 12 --dry-run
node cli.mjs domain bind app.example.com --site 275.2.265 --months 12 --agent --yes
node cli.mjs domain renew app.example.com --site 275.2.265 --months 12 --agent --yes
node cli.mjs domain unbind app.example.com --site 275.2.265 --agent --yes
```

绑定前会读链上 `monthlyFee`、容器 `isContainerLive` 和到期时间；`value = months × monthlyFee`。绑定本身只产生 Gas。绑完还要在 DNS 加两条记录：

```text
TXT    _tapeout.<域名>  = 容器地址
CNAME  <域名>           = xlayer-origin.hashport.org
```

根域名不能直接 CNAME，请用子域名或 ALIAS/ANAME；记录先保持「仅 DNS / 灰云」。`domain check` 会同时查链上 `isLive`、TXT、CNAME 和响应头 `x-tapeout-container`，任一未就绪返回码为 3。

`domain list` 扫 `Bound` 日志并按容器过滤：默认扫最近 100 万块，`--full` 从 `bindingBlock` 全量扫；结果缓存在 `~/.tapepack/domain-bindings-196-<容器>.json`，之后只扫新增块。

### 1. 只压缩，不发布

```bash
node cli.mjs pack ./site --out ./.tapepack
```

产物：

```text
.tapepack/
├── tapepack-pack.json   # 文件清单、SHA、裁剪明细、分卷信息
└── files/
    ├── 0001.bin
    ├── 0002.bin
    └── ...
```

默认会做**引用裁剪**：从 `index.html` 出发跟踪 HTML/CSS/JS/内联样式/数据 URL 等引用，剔除没有被引用的候选文件。如果站点引用图过于稀疏、无法判断安全性，会默认保留全部文件，不误删。

### 2. 查看链上计划，不发交易

```bash
node cli.mjs plan ./.tapepack --site 1.2.344
```

会真实读取 X Layer：

- 站点容器、持有人、是否开通/公开、链上文件数、入口文件；
- 逐文件比较链上 `sha256 + size`，相同文件自动跳过；
- 输出每笔 `putFile` / `appendChunk` / `removeFile` / `setFallback` 的 calldata、估算 Gas；
- 服务费固定为 0。

站点名支持：

```text
1.2.344
1-2-344.tapekit.org
#1@2.344
```

### 3. 一条命令压缩并发布（本地私钥）

```bash
export TAPEPACK_PRIVATE_KEY=0x...
node cli.mjs deploy ./site --site 1.2.344 --out ./.tapepack --yes
```

或者分开执行：

```bash
node cli.mjs pack ./site --out ./.tapepack
node cli.mjs publish ./.tapepack --site 1.2.344 --key env:TAPEPACK_PRIVATE_KEY --yes
```

发布流程：

1. 重新读取链上状态，重新生成计划（不会复用旧计划）；
2. 校验当前私钥地址是否有编辑权限；
3. 逐笔签 **legacy type 0** 交易并广播；
4. 每笔最多等待 180 秒回执；
5. 成功的调用写入 `deploy-progress.json`，中断后可用同一 `container + planHash` 续传；
6. 最后输出站点网关地址，例如 `https://1-2-344.tapekit.org/`。

### 4. 用 Agent 钱包发布

如果站点已经转到本机 OnchainOS Agent 钱包名下，可以直接用 `--agent`，不用准备私钥：

```bash
tapeforge deploy ./site \
  --site 275.2.265 \
  --out ./.tapepack \
  --agent \
  --yes
```

先检查权限和计划：

```bash
tapeforge publish ./.tapepack --site 275.2.265 --agent --dry-run
```

会显示：

```text
持有人 0x...（当前钱包 0x...，有编辑权限）
```

`--agent` 会调用：

```text
onchainos wallet contract-call --chain xlayer --from <agent> ...
```

每笔调用如果返回 `confirming`，会自动带 `--force` 重发；如果只返回 `orderId`，会轮询 `onchainos wallet history` 直到拿到 txHash，再等链上回执。

### 5. 合约编译与部署

部署前必须选 owner 归属，用 `--owner` 显式指定，不要靠 `msg.sender` 默认：

| 写法 | owner 是谁 | 适用 |
| --- | --- | --- |
| `--owner wallet` | 当前签名钱包（`--agent` 的 Agent 钱包或 `--key` 的 EOA） | 你自己管合约，直接调 `onlyOwner` |
| `--owner container` | 站点容器地址（由 `--site` 或 `--container` 解析） | 权限跟站点/电路 NFT 走；管理调用要经容器 `execute`，当前 X Layer 至少 `0.0013 OKB`/次 |
| `--owner 0x…` | 指定地址（多签、时间锁、另一台机器） | 需要显式控制方 |

规则：`--owner` 会把地址注入构造函数的**第 1 个参数**，所以构造函数第一个参数必须是 `address`；`--constructor-args` 只需给后面的参数。**构造函数第一个参数是 `address` 时 `--owner` 必填**：缺失 CLI 直接报错，`--dry-run` 也不会通过（避免 CREATE2 把 owner 变成工厂后锁死）；构造函数没有 `address` 参数时不需要 `--owner`。

先 `--dry-run` 列出 owner 地址、预测地址和 gas，确认后再 `--yes`。

```bash
# 编译：优先用项目自己的 Hardhat/Foundry；都没有时用内置 solc 0.8.39
node cli.mjs contract compile ./my-project --contract MyToken

# owner = Agent 钱包（合约构造函数写成 constructor(address owner_)）
node cli.mjs contract deploy \
  --artifact ./my-project/.tapepack/contracts/MyToken.json \
  --agent --owner wallet --dry-run

# owner = 站点容器（权限跟站点走）
node cli.mjs contract deploy \
  --artifact ./my-project/.tapepack/contracts/MyToken.json \
  --agent --owner container --site 275.2.265 --dry-run

# owner = 多签地址
node cli.mjs contract deploy \
  --artifact ./my-project/.tapepack/contracts/MyToken.json \
  --key env:TAPEPACK_PRIVATE_KEY --owner 0x... --yes
```

输出会给出 `mode`、`owner`、`predictedAddress`、`initCodeChars`、`gasEstimate`。`--dry-run` 不读私钥、不发送交易，也不会因为容器模式而调用容器。

`--owner container` 的注意点：owner 是容器合约，部署钱包不是 owner，`onlyOwner` 函数必须经容器 `execute(address to,uint256 value,bytes data,uint8 operation)` 调用，并支付容器的 `EXEC_FEE`。CLI 已提供 `contract call --container/--site` 自动包装这层调用（X Layer 实测每次 `0.0013 OKB`）。

编译来源：

- `--framework auto`（默认）：项目有 `foundry.toml` 用 Foundry；有 `hardhat.config.*` 用 Hardhat；否则用内置 solc；
- `--framework solc`：内置 solc 0.8.39，适合简单项目；需要其他 0.8.x 版本时在 CLI 目录安装对应 `solc`；
- `--framework hardhat`：在项目目录执行 `npx hardhat compile`，然后读取 `artifacts/`；
- `--framework foundry`：执行 `forge build`，然后读取 `out/`；
- `--sol <文件>`：只编译指定 Solidity 文件（内置 solc 模式）。

安装指导：

```bash
# 需要内置 solc 时，单独安装可选依赖：
cd tapeforge
node bootstrap.mjs --fix --with-contract

# 用 Hardhat：项目目录需要有 hardhat 依赖
cd my-project && npm install --save-dev hardhat

# 用 Foundry：先安装 forge
curl -L https://foundry.paradigm.xyz | bash
foundryup
```

部署模式：

| 钱包 | 命令 | 交易类型 | 新合约的 `msg.sender` |
| --- | --- | --- | --- |
| 普通 EOA | `--key ...` | 标准 CREATE | 部署钱包 |
| 普通 EOA + `--create2` | `--key ... --create2` | CREATE2（工厂） | CREATE2 工厂 |
| Agent 钱包 | `--agent` | CREATE2（工厂） | CREATE2 工厂 |

**CREATE2 所有者坑已由 `--owner` 解决**：合约构造函数只写 `Ownable(msg.sender)` 时，CREATE2 部署的 owner 会是工厂，谁都动不了。用 `--owner wallet` / `--owner container` 让 CLI 把 owner 注入构造函数第 1 个参数，就与 `msg.sender` 无关了。构造函数首参是 `address` 却不给 `--owner` 时，CLI 直接报错拒绝部署。

**大合约限制**：Agent 钱包通过 `onchainos wallet contract-call --input-data` 传 calldata，受操作系统命令行长度限制。Windows 约 32K 字符，macOS 约 1MB；CLI 在 Windows 上对 Agent CREATE2 设了 26K 字符的安全阈值。超过阈值请改用普通钱包部署，或把合约拆小。普通钱包不受这个命令行限制。

**调用已部署合约**：

```bash
# 只读（eth_call，不发交易、不花钱）
node cli.mjs contract call --abi ./p/.tapepack/contracts/MyToken.json \
  --address 0x合约 --fn "balanceOf(address)" --args '["0x持有者"]' --read

# 钱包直调（owner 是钱包时）
node cli.mjs contract call --artifact ./p/.tapepack/contracts/MyToken.json \
  --address 0x合约 --fn "setCap(uint256)" --args '[1000]' --agent --dry-run

# 经容器调用（owner 是容器时）
node cli.mjs contract call --artifact ./p/.tapepack/contracts/MyToken.json \
  --address 0x合约 --fn "setCap(uint256)" --args '[1000]' --agent --container 0x容器 --dry-run
```

- `--read` 直接 `eth_call`，不需要私钥，也不检查 owner；
- 不给 `--container`/`--site` 时，交易从钱包直接打到合约（适合 owner=钱包）；
- 给 `--container` 或 `--site` 时，CLI 读容器 `EXEC_FEE()`，把调用包成 `execute(合约, 0, calldata, 0)` 发给容器，value 就是执行费。实测 X Layer 站点容器的 `EXEC_FEE` 是 `0.0013 OKB`/次；
- `--dry-run` 打印模式、目标、执行费、data 长度和 gas 估算，不发交易；`--yes` 才广播。


### 6. 先演练，不发送

```bash
node cli.mjs publish ./.tapepack --site 1.2.344 --dry-run
```

`--dry-run` 不会读取私钥，也不会广播交易，只做链上读取、计划生成和 Gas 估算。适合在正式发布前核对。

### 7. 增量部署

链上已有档案时，以它为基准重新打包，只上传变化的文件：

```bash
node cli.mjs publish ./mysite --site 275.2.265 --incremental --agent --dry-run
node cli.mjs pack ./mysite --site 275.2.265 --incremental --out ./.tapepack
node cli.mjs plan ./.tapepack --site 275.2.265
```

- 基准读取：`lib/base.mjs` → 上游 `onchain.fetchBase`，读回 loader 卷表；首屏文本卷下载（含 INDEX_PATH 索引），其余卷有索引时只记路径不下载。
- 打包：`pack` 带 `base` 参数，装配器产出增量卷（`d1.tpk`、`d2.tpk`…），旧卷记入 `keep` 不上传；入口 `index.html` 重写以引用新旧卷。
- 清单：`tapepack-pack.json` 的 `outputs` 只含本次要上传的文件；`report.incremental` 记录 `mode`（delta/full）、`changed`、`kept`、`stale`。
- `--incremental` 不按过期比例压实；`--full` 整体重传；增量时 `--cleanup` 自动忽略，避免删除仍被引用的旧卷。

### 8. 费用估算（只读）

```bash
node cli.mjs estimate ./mysite
node cli.mjs estimate ./.tapepack --json
```

逐链（bnb / xlayer / base）给出写入字节、笔数、Gas 与 L1 数据费折算的原生币和美元；不含服务费。

### 9. 链上盘点：inspect / diff / sites（全部只读）

```bash
# 链上现状：文件、字节、分片数、SHA、更新时间、整站重写 gas
node cli.mjs inspect 275.2.265
node cli.mjs inspect 0x78a9F3940487212dA37F50C9dF118d1006ea97d6 --fresh --json

# 本地与链上的差异：same / changed / added / removed + 将发的 putFile/appendChunk/removeFile
node cli.mjs diff ./mysite --site 275.2.265
node cli.mjs diff ./.tapepack --site 275.2.265 --json

# 按钱包反查持有的站点（跨链，首次约 40 秒，之后走缓存）
node cli.mjs sites --agent
node cli.mjs sites 0x8409B9B0AcB9d821B742b3145Fb05FB82dD9316b --chain xlayer
```

要点：

- 三个命令都只读，不发交易，也不产生服务费。
- `inspect` 的 `--fresh` 跳过本地缓存直接重读链上；不加则命中缓存就快。
- `diff` 的目录里有 `tapepack-pack.json` 就直接用，没有则先打包到临时目录（不会写进源目录）。
- 链上入口已是 `index.html` 时，`diff` 不会生成多余的 `setFallback`（上游 CLI 无条件生成这一笔）。
- `.well-known` 等点目录文件单独保留，不计入 `removed`。
- 链上残留但入口已不引用的旧卷会出现在 `removed` 里，配合 `publish --cleanup` 或按计划 `removeFile` 清理。

## 私钥

私钥只允许两种来源，**不接受命令行明文**：

```bash
node cli.mjs publish ... --key env:TAPEPACK_PRIVATE_KEY
node cli.mjs publish ... --key file:/绝对路径/private-key.txt
```

建议：

- 用专门的发布钱包，不要用主钱包；
- 私钥文件权限设为 `600`；
- 不要把私钥写进 shell 历史、脚本参数、日志或 Git；
- CLI 不会把私钥写入产物目录，也不会在正常日志里打印私钥。

## 压缩选项

| 选项 | 说明 |
| --- | --- |
| `--no-prune` | 关闭引用裁剪，所有文件都打进档案 |
| `--keep <路径>` | 额外保留一个文件；可重复传，路径相对站点根目录 |
| `--force-prune` | 即使引用图可疑也强制裁剪；可能误删，慎用 |
| `--preset default\|fast\|max` | 压缩档位；当前 `fast/max` 仍走同一内核的 gzip level 9 |
| `--out <目录>` | 产物目录；默认 `<站点目录名>-tpk` |
| `--quiet` | 不输出压缩过程日志 |

`--keep` 示例：

```bash
node cli.mjs pack ./site --out ./.tapepack --keep README.md --keep robots.txt
```

## 发布选项

| 选项 | 说明 |
| --- | --- |
| `--site <名称>` | 必填，如 `1.2.344` |
| `--agent` | 使用本机 OnchainOS Agent 钱包，和 `--key` 二选一 |
| `--key env:<变量>` / `--key file:<路径>` | 私钥来源 |
| `--rpc <url>` | 指定 RPC；默认在官方节点间自动切换 |
| `--gas-price <wei>` | 固定 gasPrice；默认读 `eth_gasPrice` |
| `--chunk-size <bytes>` | 单笔 calldata 分片大小；默认 macOS/Linux `24000`，Windows `8000`，可手动覆盖 `1000-24000` |
| `--cleanup` | 删除链上不在本次产物里的旧文件；默认不删 |
| `--no-fallback` | 不自动把入口设为 `index.html` |
| `--dry-run` | 只生成计划，不发送 |
| `--yes` | 非交互确认；CI / 脚本必须加 |
| `--json` | 只把最终 JSON 写 stdout，过程日志写 stderr |
| `--no-resume` | 忽略 `deploy-progress.json`，从头发送 |

非 TTY 环境（CI、Agent 调用）如果没有 `--yes`，发布会直接报错退出，避免误发。

### 分片大小与 Windows 限制

`--input-data` 是十六进制字符串，1 字节会占 2 个字符。Windows 命令行总长度约 32K 字符，所以：

- macOS / Linux 默认每片 `24,000` 字节（约 48K hex 字符）；
- Windows 默认每片 `8,000` 字节（约 16K hex 字符），避免 `argument list too long`；
- 也可以用 `--chunk-size 10000` 手动调整，范围 `1000-24000`。

分片越小，交易数越多；分片越大，单笔 `--input-data` 越长。发布计划会显示实际分片大小。

## JSON 输出

```bash
node cli.mjs plan ./.tapepack --site 1.2.344 --json > plan.json
node cli.mjs deploy ./site --site 1.2.344 --out ./.tapepack --key env:TAPEPACK_PRIVATE_KEY --yes --json > result.json
```

`stdout` 只有最终 JSON；压缩、链上读取、广播进度都写到 `stderr`。适合 Agent 或 shell 管道消费。用 npm 脚本时必须加 `--silent`，见上文。

## 退出码

- `0`：成功（包括 `--dry-run`、链上已是最新、无需写入）
- `1`：参数错误、RPC 错误、权限不足、交易失败、等待回执超时等

## 已知边界

- 只支持 X Layer 站点（chainId `196`，区号 `2`）；
- 支持本地私钥 EOA 和本机 OnchainOS Agent 钱包；不支持浏览器钱包、硬件钱包；
- 不做原版 `optimize.mjs` 的 esbuild / 图片优化，只做引用裁剪、分卷和 gzip；
- CLI 用 Node `zlib`，不同压缩实现生成的 `.tpk` 字节可能不同，但 TapePack 格式一致；
- 本地私钥发布需要钱包有 OKB 作为 Gas；`--agent` 由 Gas Station 代付；CLI 不退款、不生成服务费；
- 大文件按 `--chunk-size` 拆成 `putFile` + `appendChunk`；Windows 默认 8KB，交易数会明显多于 macOS；
- Windows 上如果仍报 `argument list too long`，继续降低 `--chunk-size`；如果 OnchainOS 后端有更低限制，也会在发送阶段报错；
- 站点必须已在 TapeKit 开通，CLI 不会自动开通新站点；
- 发布前会校验编辑权限，但最终能否成功仍取决于链上状态和 RPC。

## 文件

```text
cli.mjs           # 命令入口：pack / plan / publish / deploy / contract
build-binary.mjs  # 单文件二进制构建脚本
`lib/pack.mjs`      # 目录读取、产物清单（tapepack-pack.json）
`lib/upstream/`     # 同步自 @tapepack/core@0.2.4 的完整打包管线（已移除收费层）
`lib/board.mjs`     # 建板：mint / tapeout / open / 最低价选处理器
`lib/chain.mjs`     # X Layer 读取、计划生成、私钥发送、Agent 发送、进度
`lib/contract.mjs`  # Solidity 编译、CREATE / CREATE2 部署、owner 检查
`lib/domain.mjs`    # 自有域名绑定、Bound 日志扫描、DNS/响应头校验
package.json        # bin: tapeforge；依赖 ethers + esbuild + sharp
```

打包管线在 `lib/upstream/`（上游 `pack.mjs` 及全部依赖模块）；链上读内核在 `vendor/tapekit/`。上游收费层被替换为 `lib/upstream/fee-off.mjs`（恒返回 0 服务费）。
