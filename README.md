# 栖鸟 Ephemeral · 安装包发布与开源客户端

[qiniao.us.ci](https://qiniao.us.ci) 的多端客户端开源源码与安装包分发仓库。

## 许可与二次创作

本仓库中的栖鸟客户端相关原创内容（包括客户端源码及其文档）采用 [Creative Commons 署名-非商业性使用-相同方式共享 4.0 国际许可协议（CC BY-NC-SA 4.0）](https://creativecommons.org/licenses/by-nc-sa/4.0/) 授权，完整条款见本仓库及主要客户端子目录中的 `LICENSE` 文件。

在遵守该许可的署名、非商业性使用及相同方式共享等条件下，开发者和社区成员可以对相关内容进行二次创作、修改、分享，并可据此开发第三方客户端。分享改编作品时须按 CC BY-NC-SA 4.0 或其兼容许可授权，并清楚标明改动；不得将原许可不授予的商标、专利等权利视为已获授权。第三方组件、平台 SDK、品牌标识、个人信息及其他明确排除的内容不因本声明而自动获得授权；请遵守其各自条款。该许可不授予商业使用权，商业用途请另行联系权利人取得许可。

## 下载

| 平台 | 版本 | 直链 |
| --- | --- | --- |
| Android | **1.0.11（最新）** | [qiniao-1.0.11.apk](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/android-v1.0.11/qiniao-1.0.11.apk) |
| Android | 1.0.0 (独立内嵌版，实验性) | [qiniao-embedded-1.0.0.apk](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/android-embedded-v1.0.0/qiniao-embedded-1.0.0.apk)（GeckoView 139 页面加载/原生桥尚未完成，当前不建议作为可用内嵌版使用，详见 `android/README.md`） |
| Windows | **1.0.12（最新）** | [qiniao-1.0.12-setup.exe](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/windows-v1.0.12/qiniao-1.0.12-setup.exe)（安装版） · [qiniao-1.0.12-portable.exe](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/windows-v1.0.12/qiniao-1.0.12-portable.exe)（免安装） |
| Windows | **1.0.12（经典版 · 32 位）** | [qiniao-classic-1.0.12-setup.exe](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/windows-classic-v1.0.12/qiniao-classic-1.0.12-setup.exe)（安装版） · [qiniao-classic-1.0.12-portable.exe](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/windows-classic-v1.0.12/qiniao-classic-1.0.12-portable.exe)（免安装） |
| 栖鸟桥（Windows） | **1.4.6（最新）** | [qiniao-bridge-1.4.6-win-setup.exe](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/bridge-windows-v1.4.6/qiniao-bridge-1.4.6-win-setup.exe)（安装版） · [qiniao-bridge-1.4.6-win-portable.exe](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/bridge-windows-v1.4.6/qiniao-bridge-1.4.6-win-portable.exe)（免安装） |
| Linux | **1.0.11（最新）** | [qiniao-1.0.11-linux-x64.tar.gz](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/linux-v1.0.11/qiniao-1.0.11-linux-x64.tar.gz)（解压版） · [qiniao-1.0.11-linux-x64.deb](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/linux-v1.0.11/qiniao-1.0.11-linux-x64.deb)（Debian/Ubuntu） |

- Windows 经典版面向 **Windows XP SP3 / Windows 7 32 位**，使用 Electron Legacy 44.13.1 win32-ia32 运行时，与 Windows x64 标准版分开安装、独立用户数据；自动更新共用 `platform: "windows"`，按链接级 `edition: "classic"` 区分，不会与标准版互串；详见 [`windows/README.md`](windows/README.md)。
- 本次 Windows 聊天端发布 1.0.12（任务栏图标/右键名称修复 + edition 更新兼容），Windows 栖鸟桥发布 1.4.6（exe 内嵌图标与任务栏身份修复）；Linux / Android 聊天端仍为 1.0.11，Linux / Android 桥仍为 1.4.5 / 1.3.2。
- 发布页：https://github.com/LinlinMou/EPHEMERAL-releases/releases

## 目录约定

```
release/
├─ android/                 # 聊天客户端 · Android 工程（v1.0.11 / embedded 1.0.1 仅内部构建）
├─ windows/                 # 聊天客户端 · Electron 工程（标准版 v1.0.12 / 经典版 1.0.12，WinXP/Win7 32位）
├─ linux/                   # 聊天客户端 · Linux Electron 工程（v1.0.11）
├─ bridge-desktop/          # 桥客户端 · Windows/Linux 共享 Electron 源码（v1.4.6）
├─ windows-bridge/          # 桥客户端 · Windows 产物与说明（v1.4.6）
├─ linux-bridge/            # 桥客户端 · Linux 产物与说明
├─ android-bridge/          # 桥客户端 · Android 工程与 APK
├─ scripts/                 # 发布与下载配置脚本
└─ README.md                # 本文件
```
