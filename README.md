# TapeForge

TapeForge 是一个 X Layer 静态站点 CLI：把静态站点压缩成 TapePack 档案（打包管线同步自 `@tapepack/core@0.2.4`，已内置在 `lib/upstream/`），检查链上发布计划，并用本地私钥或 OnchainOS Agent 钱包发布到 X Layer；`--agent` 发布时 Gas 由 Gas Station 代付。

仓库根目录现在就是 npm 包根目录，可以直接从 GitHub 安装，不需要下载预编译二进制。

> 命名约定：**TapeForge** 是本项目的 CLI 与建站/发布工具；**TapePack** 是它使用的压缩档案格式与压缩内核（`@tapepack/core@0.2.4`），管线已内置在 `lib/upstream/` 与 `vendor/tapekit/`，不需要单独安装。

## 从 GitHub 安装（推荐开发者）

要求：Node.js >= 20、npm、git。

全局安装：

```bash
npm install -g github:MarshalT/tapeforge
tapeforge doctor
```

只想先试一下，不装全局：

```bash
npx --yes github:MarshalT/tapeforge doctor
```

`solc` 是可选依赖。只需要压缩/发布、不编译合约时，可以跳过它，安装更轻：

```bash
npm install -g --omit=optional github:MarshalT/tapeforge
```

从源码运行：

```bash
git clone https://github.com/MarshalT/tapeforge.git
cd tapeforge
npm install --omit=optional
node cli.mjs doctor
```

安装完成后，`tapeforge` 就是 CLI 命令。源码目录里也可以用 `node cli.mjs ...`。

## 作为 Agent Skill 使用

仓库根目录同时是一个完整的 Agent Skill：

```text
tapeforge/
├── SKILL.md
├── scripts/tapeforge        # macOS/Linux 包装脚本
├── scripts/tapeforge.ps1    # Windows PowerShell
├── scripts/tapeforge.cmd    # Windows CMD
├── assets/                 # 起始站点 + 合约模板
├── references/             # 命令、合约、所有权、限制、排错
├── cli.mjs                 # CLI 入口
├── bootstrap.mjs           # 环境自检/依赖安装
├── lib/
└── vendor/
```

把仓库 clone 到你的 Agent 技能目录，目录名保持 `tapeforge`：

```bash
git clone https://github.com/MarshalT/tapeforge.git <skills-root>/tapeforge
cd <skills-root>/tapeforge
./scripts/tapeforge doctor
```

Windows 用：

```powershell
.\scripts/tapeforge.ps1 doctor
```

这样 Agent 可以按 `SKILL.md` 里的预检、建板、发布、合约部署流程工作；`scripts/tapeforge` 默认调用仓库根目录的 CLI，不需要再单独设置路径。

> `npm install` 只安装 CLI 入口，不会把 `SKILL.md`、`assets/`、`references/` 装进全局 npm 目录。需要使用技能能力时，用上面的 git clone 方式。

## 预编译二进制

仓库和 Release 不提供预编译的 macOS / Windows 单文件，避免把 60 MB 的 Node 运行时和构建产物放进开源仓库。请使用上面的 npm 或源码方式安装。

确实需要自己构建单文件时，可在本地运行 `node build-binary.mjs`；构建产物在 `dist/`，不要提交到仓库。

## 快速使用

### 1. 环境自检

```bash
tapeforge doctor
tapeforge doctor --json
```

`ethers` 与 `esbuild` 显示 OK 是核心依赖已就绪（`esbuild` 用于打包压缩）。`solc` 显示未安装是正常的，只有合约编译需要。`onchainos` 也是可选的，只有 `--agent` 签名需要。

### 2. 查看钱包里的电路板

```bash
tapeforge circuits --agent --json
```

重点看 `total`、`boards[].site`、`opened`、`canEdit`。`--agent` 需要本机安装并登录 OnchainOS：

```bash
onchainos wallet login
```

### 3. 压缩站点

站点目录必须有 `index.html`，图片和 JS 使用相对路径。

```bash
tapeforge pack ./mysite --out ./.tapepack --json
```

### 4. 只读检查发布计划

```bash
tapeforge plan ./.tapepack --site 27.2.2
```

`plan` 不发送交易，只检查持有人、是否开通、编辑权限和交易笔数。

### 5. 发布

用本机 Agent 钱包：

```bash
tapeforge publish ./.tapepack --site 27.2.2 --agent --dry-run
tapeforge publish ./.tapepack --site 27.2.2 --agent --yes
```

或者压缩并发布：

```bash
tapeforge deploy ./mysite --site 27.2.2 --agent --out ./.tapepack --yes
```

`--agent` 模式下 Gas Station 代付 Gas；`--key` 模式由钱包自付 Gas。

### 增量部署（只传变化的文件）

链上已有档案时，可以以它为基准重新打包，只上传变化的卷：

```bash
# 1) 源目录直接增量发布（先读链上档案 → 增量打包 → 计划 → 发送）
tapeforge publish ./mysite --site 275.2.265 --incremental --agent --dry-run
tapeforge publish ./mysite --site 275.2.265 --incremental --agent --yes

# 2) 也可以只做增量打包，再自行 plan / publish
tapeforge pack ./mysite --site 275.2.265 --incremental --out ./.tapepack
tapeforge plan ./.tapepack --site 275.2.265
```

- 增量打包会读回链上 loader 的卷表：首屏文本卷要下载（索引在里面），其余卷有索引就不下载，只按路径沿用（实测 275.2.265：下载 25,349 字节、跳过 0）。
- 产物清单只列**本次要上传**的文件；沿用旧卷不重复上传（示例：改一行标题后只传 `index.html` + 新 `d1.tpk`，旧 `g0.tpk` 原样保留并被新入口引用）。
- 显式 `--incremental` 不按“过期内容占比”压实；`--full` 强制整体重传。
- 增量模式下 `--cleanup` 自动忽略，避免删掉仍被入口引用的旧卷。


用本地私钥时，不要把私钥写在命令行参数里：

```bash
TAPEPACK_PRIVATE_KEY=0x... tapeforge publish ./.tapepack --site 27.2.2 --key env:TAPEPACK_PRIVATE_KEY --yes
```

Windows PowerShell：

```powershell
$env:TAPEPACK_PRIVATE_KEY = "0x..."
.\tapeforge publish .\.tapepack --site 27.2.2 --key env:TAPEPACK_PRIVATE_KEY --yes
Remove-Item Env:TAPEPACK_PRIVATE_KEY
```

也可以使用文件：

```bash
tapeforge publish ./.tapepack --site 27.2.2 --key file:/绝对路径/publish-key.txt --yes
```

### 6. 只读盘点与差异预演

这三个命令都不发交易：

```bash
# 链上现在到底有什么（文件、大小、分片、更新时间、整站重写 gas）
tapeforge inspect 275.2.265

# 本地产物与链上差什么（目录没打包会先自动打包，只列计划不发送）
tapeforge diff ./site --site 275.2.265

# 不记得站点名时，按钱包地址反查各链持有的站点
tapeforge sites --agent --chain xlayer
```

`diff` 列出的 `putFile` / `appendChunk` / `removeFile` 就是真正发布会发的动作；入口已经是 `index.html` 时不会再多发一笔 `setFallback`。

### 7. 没有电路板

先 dry-run 报价，不要直接 mint：

```bash
tapeforge board --agent --dry-run --state ./.tapepack-board.json
```

确认费用后再执行：

```bash
tapeforge board --agent --state ./.tapepack-board.json --yes
```

### 8. 激活站点名

新容器 open 后还需要 bind：

```bash
tapeforge bind --site 27.2.2 --months 1 --agent --yes
```

### 9. 绑定自有域名（可选）

链上名字（如 `275.2.265`）可以直接用 `https://275-2-265.tapekit.org/`。想用自己的域名时，把它绑到同一个容器：

```bash
tapeforge domain bind app.example.com --site 275.2.265 --months 12 --dry-run
tapeforge domain bind app.example.com --site 275.2.265 --months 12 --agent --yes
tapeforge domain check app.example.com --site 275.2.265
```

绑定用的是同一个 `DomainBinding` 合约，只产生 Gas。域名还需要在 DNS 服务商加两条记录：

```text
TXT    _tapeout.app.example.com  = 容器地址（domain bind 的输出里有）
CNAME  app.example.com           = xlayer-origin.hashport.org
```

根域名（`example.com`）不能直接 CNAME，请用子域名，或改用支持 ALIAS/ANAME 的解析商；两条记录先保持「仅 DNS / 灰云」。DNS 生效后网关接入并签发 HTTPS，通常几分钟。

```bash
tapeforge domain list --site 275.2.265      # 列出容器已绑定的自有域名（默认最近 100 万块，--full 全量）
tapeforge domain renew app.example.com --site 275.2.265 --months 12 --agent --yes
tapeforge domain unbind app.example.com --site 275.2.265 --agent --yes
```

## 命令一览

```text
doctor      环境自检
pack        压缩静态站点，生成 TapePack 产物
plan        只读检查链上计划和费用
publish     发布已有产物
deploy      压缩并发布
estimate    只读估算三链上链费用
inspect     只读盘点链上站点文件
diff        只读预演本地与链上的差异
sites       只读按钱包地址反查持有的站点
circuits    扫描当前钱包持有的电路 NFT
board       没有电路板时 mint / tapeout / open
bind        激活站点域名
domain      绑定 / 查询 / 解绑自有域名
contract    合约编译 / 部署 / 调用（owner 可选钱包或站点容器）
```

更详细的参数和示例见 [docs/cli.md](docs/cli.md)。源码模式的命令写的是 `node cli.mjs ...`，通过 npm 安装后把 `node cli.mjs` 换成 `tapeforge` 即可。

## 源码结构

```text
cli.mjs                  CLI 入口
bootstrap.mjs            环境自检 / 首次安装
lib/                     压缩、链上计划、发布、电路扫描、合约部署
lib/upstream/            同步自 @tapepack/core@0.2.4 的完整打包管线
vendor/tapekit/          TapeKit 链上读内核（MIT）、vendor/fonts/ 内嵌字体
scripts/                 辅助脚本
test/                    测试
docs/cli.md              源码模式完整命令说明
build-binary.mjs         单文件二进制构建脚本
```

`vendor/` 只保留 TapeKit 链上读内核（MIT）与内嵌字体，不包含前端插件文件；打包管线本体在 `lib/upstream/`，随源码一起发布。`solc` 和 `onchainos` 不打入源码安装包；前者是可选合约编译依赖，后者是外部钱包程序。

## 与上游 @tapepack/core@0.2.4 的同步关系

打包管线整体同步自 **`@tapepack/core@0.2.4`**：`pack.mjs`（读取 → L1 资产优化 → 大文件分片 → 分卷装配 → 增量基准 → 入口渲染）、`optimize.mjs`、`text-min.mjs`、`strategy.mjs`、`assemble.mjs`、`firstscreen.mjs`、`tpk.mjs`、`prune.mjs`、`incremental.mjs`、`archive.mjs`、`estimate.mjs`、`chains.mjs`、`chain-read.mjs`、`onchain.mjs`、`deploy-plan.mjs`、`deploy-run.mjs`、`deploy-page.mjs`、`wallet-bridge.mjs` 等，全部放在 `lib/upstream/`，随仓库发布，安装时不拉取该 npm 依赖。

与上游只有一处差异：

- **`prune.mjs` 增加 `keepPaths`**：供 CLI 的 `--keep` 指定不参与裁剪的文件；上游 0.2.4 没有该参数。

升级上游版本时，覆盖 `lib/upstream/`，再重放上面这处差异，并用同一站点做字节级对照。本机实测：同一份站点，我们的 `pack` 与上游 CLI 产出的 `index.html`、`g0.tpk` SHA256 完全一致（此前只有内核四文件时体积差 29%）。发布只产生链上 Gas。

## 安全说明

- 涉及 value 的链上操作（`board`、`bind`、`domain bind/unbind`、合约部署）先 `--dry-run`，确认费用和地址后再 `--yes`。
- `publish` 前先跑 `plan` 检查持有人、`opened`、`canEdit` 和交易笔数。
- 私钥只从环境变量或文件读取，CLI 不接受命令行明文私钥。
- 不要把私钥、助记词或 API Key 提交到仓库。
- `onchainos` 是外部钱包程序；`--key` 模式不需要它。

## 赞赏 / Donation

如果 TapeForge 帮你省下了发布 Gas，可以赞赏作者。完全自愿，不影响任何功能。

X Layer / EVM 赞赏钱包：

```text
0xa6ca31432dea2bac65bbe81dcb552b13f4f3608b
```

请核对完整地址后再转账；仅接收 X Layer / EVM 资产。赞赏不提供退款或发票。
