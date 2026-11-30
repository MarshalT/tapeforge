# 常见问题

## 首次运行提示缺少依赖 / 安装失败

技能包不带 `node_modules`，第一次运行会先自检并安装核心依赖：

```bash
./scripts/tapeforge doctor
./scripts/tapeforge setup
```

检查：

- Node.js 是否 >= 20：`node -v`
- npm 是否可用：`npm -v`
- 技能目录是否可写；只读目录需复制到可写位置，或改用全局 npm 安装
- 网络是否能访问 npm registry

`solc` 是可选依赖，只有合约编译需要：

```bash
./scripts/tapeforge setup --with-contract
```

`onchainos` 是外部钱包程序，不会自动安装；只用 `--agent` 时需要，否则用 `--key` 即可。

## `execution reverted: supply cap`

处理器的晶体管已经 mint 完。解决：

- 不传 `--processor`，让 `board` 自动选还有供应的处理器；
- 或 `--processor <n>` / `--cpu <address>` 指定一个有余额的处理器；
- 所有处理器都满时，当前 CLI 不创建 CPU；先用 tapecode 创建新 CPU，再用 `--cpu` 建板。

## Agent 钱包返回 `confirming: true`

CLI 会自动带 `--force` 重发一次。若仍失败，检查：

```bash
onchainos wallet status --chain xlayer
onchainos wallet balance --chain xlayer
```

`open` 需要支付 value（X Layer 当前约 0.08 OKB）；Gas Station 只代付 gas，不代付 value。

## 页面停在“正在准备/加载中”

TapeKit 网关首次装配卷需要时间，等 30–60 秒再刷新。不要连续快速刷新。

## 页面显示“This on-chain name is not activated”

`open` 只开通容器，链上名字还需要激活。持有人执行：

```bash
tapeforge bind --site <site> --months 1 --agent --yes
```

X Layer 当前 `monthlyFee` 为 0，也要调用一次 `bind`；调用后 `isLive`/`isContainerLive` 才为 true。

## `canEdit: false`

当前钱包不是 circuit NFT 持有人，也没有 operator 授权。不要发交易；先让持有人：

- 把 NFT 转给当前钱包；或
- `setOperator(container, operator, ttl)` 临时授权。

## `站点尚未开通`

说明 circuit NFT 存在，但容器未 `open`。用：

```bash
tapeforge board --agent --cpu <cpu地址> --token <tokenId> --state ./board-state.json --yes
```

## 状态文件丢了

`board` 成功后会在 `--state` 指定的文件记录 `cpu/tokenId/container`。丢了就用 `--token` + `--cpu` 重建状态；不要重新 mint。

## RPC 超时

换节点：

```bash
tapeforge plan ./site-tpk --site <site> --rpc https://xlayerrpc.okx.com
```

## Windows 打包失败 / 参数过长

Windows 用默认 8KB 分片；不要手动调到 24KB。确认使用 `node cli.mjs`，而不是把 hex calldata 拼进超长命令行。
