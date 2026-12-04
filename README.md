# 栖鸟 Ephemeral · 安装包发布

[qiniao.us.ci](https://qiniao.us.ci) 的多端安装包分发仓库。**源码仓库保持私有，这里只放构建产物。**

## 下载

| 平台 | 版本 | 直链 |
| --- | --- | --- |
| Android | **1.0.2（最新）** | [qiniao-1.0.2.apk](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/android-v1.0.2/qiniao-1.0.2.apk) |
| Android | 1.0.1 | [qiniao-1.0.1.apk](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/android-v1.0.1/qiniao-1.0.1.apk) |
| Android | 1.0.0 | [qiniao-1.0.0.apk](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/android-v1.0.0/qiniao-1.0.0.apk) |

- 发布页：https://github.com/LinlinMou/EPHEMERAL-releases/releases
- 要求：Android 7.0+（minSdk 24 / targetSdk 34）
- 包名：`com.qiniao.ephemeral`
- 1.0.2 SHA-256：`D239BD1C815A01DA2BE7D80C4388C4D9462FE502F8720A0A87CAA89AA9842853`

## 安装

1. 下载 APK；
2. 允许「未知来源」安装（自签名包）；
3. 首次启动按提示开启通知权限（Android 13+），否则收不到新消息提醒；
4. 登录后即可使用（默认直接进入聊天页）。

## 更新说明

- **1.0.2**：默认进入 `/chat`；修复文件选择器按单个 MIME 过滤导致聊天记录（.eimhistory）与附件文件选不中的问题（混合/自定义类型放开为 `*/*`，纯图片输入仍过滤图片）。
- **1.0.1**：移除误触的下拉刷新，改为连接失败自动重试（退避 1.5s→20s，网络恢复立刻重试）；修复错误页被页面加载完成回调顶掉。
- **1.0.0**：首个版本（WebView 套壳 + 原生通知桥接 + 后台保活 + blob 下载）。

## 说明

- 每个平台的产物放在各自的 release tag 下（如 `android-v1.0.2`），后续版本追加新 tag，旧链接不会失效。
- 安装前建议核对 SHA-256；有问题请到站点反馈。