# 所有权与权限：容器 vs 钱包

## 结论

- 网站属于 **TapeOut 电路 NFT 的 ERC-6551 容器**，不是某个独立站点合约。
- 电路板身份 = `cpu` 合约地址 + `tokenId`。
- 当前控制钱包 = `cpu.ownerOf(tokenId)`。
- 容器地址 = `opener.accountOf(cpu, tokenId)`。
- 转出/卖出 circuit NFT：网站、容器、剩余域名开通时间一起走；原持有人默认失去编辑权。
- `SiteRegistry` 写权限是 `onlyEditor`：持有人，或持有人通过 `setOperator(container, op, ttl)` 临时授权的人。
- `open` 只开通容器；域名/链上名字还要 `DomainBinding.bind("名字.tape", 容器, 月数)` 激活。X Layer 当前 `monthlyFee` 为 0，也要调用一次，否则网关显示未开通。
- `bind` 只有容器的有效持有人能调；容器已为任何名字付过费且未过期时，链上名字自动算开通。
- `setOperator` 是**编辑权**，不是所有权；有 TTL，可撤销。
- NFT 挂单期间通常不能编辑；需先下架。
- `createCPU` 是新建处理器/新系列，不是“当前地址没有板子就补一块”。已有别人的 circuit NFT 转过来，不需要 `createCPU`/`mint`/`tapeout`，只在容器未开通时 `open` 一次。

## X Layer 地址

- factory：`0x1f09daefa827f02cbb40967cc91b259763760761`
- opener：`0x536add8f30f03b69f6fbf29d425a816a0dc50106`
- SiteRegistry：`0xd6efb7adcc9c83dc4924ad56f6a8e4e969b9adb6`
- binding：`0x68809fd2fb343aa57d0aeb7f33defe477c9666f9`

## 两条“部署”的区别

| 路线 | 本质 | 所有权 | 访问 |
|---|---|---|---|
| 容器路线 | circuit NFT + ERC-6551 container | 跟 NFT | TapeKit 网关 |
| 独立站点合约 | owner=钱包的新合约 | 跟钱包 | 需要自己的读取网关 |

本 Skill 与 CLI 只做容器路线。若要做 owner=钱包的独立站点合约，需要另写合约和网关，不能复用 TapeKit 的 `SiteRegistry` 读取路径。

## 项目自己的合约

项目合约（代币、积分、业务逻辑）和网站托管是两套：

| 部署方式 | 交易 | 新合约 `msg.sender` | owner（若用 `Ownable(msg.sender)`） |
|---|---|---|---|
| 普通钱包 `--key` | 标准 CREATE | 部署钱包 | 部署钱包 |
| 普通钱包 `--key --create2` | CREATE2 | CREATE2 工厂 | 工厂 |
| Agent 钱包 `--agent` | CREATE2 | CREATE2 工厂 | 工厂 |
| 任意方式 + `--owner …` | 同上 | 同上 | **由 `--owner` 注入构造参数，与 msg.sender 无关** |

因此：

- 推荐统一用 `--owner`：`wallet` = 签名钱包，`container` = 站点容器，`0x…` = 指定地址；CLI 把地址注入构造函数第 1 个参数；
- 构造函数第一个参数必须是 `address`，`--constructor-args` 只给后面的参数；
- 不要直接用 `Ownable(msg.sender)` 配合 CREATE2，否则 owner 是工厂，谁都调不了；
- 当前 CLI 不做“部署后自动转移 owner”；需要转移时另行发 `transferOwnership`。

### 让项目合约权限跟容器走

部署项目合约前必须问用户：owner 跟部署钱包，还是跟容器；不要默认。

用 `--owner container`（配 `--site` 或 `--container`）在部署时一次设好；事后 `transferOwnership(container)` 需要现任 owner 自己发，CLI 暂不代发。

设置后：

- owner = 容器地址，控制权跟 circuit NFT 走；NFT 转给谁，谁就能通过容器控制合约。
- 控制不是直接调用合约，而是容器 owner 调容器的
  `execute(address,uint256,bytes,uint8)`，由容器以 `msg.sender = 容器` 调用目标合约；CLI 用 `contract call --container/--site` 自动包这一层。
- 本机实测 X Layer 容器 `EXEC_FEE()` = 0.0013 OKB/次（约 $0.11）；管理操作前要确认余额。
- 容器 owner 不是当前钱包时 `execute` 会 revert；先用 `contract call --read --fn "owner()"` 核对。
- 容器升级/失效会影响 owner 权限；重要管理权限建议保留可恢复路径。

如果容器不支持 `execute` 或持有人无法通过容器调用，则不要把 owner 设为容器，否则合约管理权限会被锁死。

详见 `references/contracts.md`。

## 检查命令

```bash
tapeforge plan ./site-tpk --site 275.2.265
```

看 `owner`、`opened`、`canEdit`、`pathCount`、`fallback`。`canEdit: false` 时不要发交易，先确认持有人或 operator 授权。
