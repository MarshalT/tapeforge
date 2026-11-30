# TapePack core（vendored）

TapePack 压缩内核，来源 `@tapepack/core@0.2.4`，MIT 许可，见 `TAPEPACK-LICENSE.txt`。

CLI 只保留运行所需的模块，不包含前端插件 UI、宿主 SDK 或插件清单：

```text
vendor/assemble.mjs       站点装配
vendor/tpk.mjs            TPK 编解码
vendor/firstscreen.mjs    首屏分类
vendor/prune.mjs          引用图裁剪
assets/loader-template.html
TAPEPACK-LICENSE.txt
```

更新 TapePack 内核时，整体替换以上文件即可；CLI 的 `lib/pack.mjs` 只引用这些模块。
