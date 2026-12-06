# 栖鸟 Ephemeral · 安装包发布

[qiniao.us.ci](https://qiniao.us.ci) 的多端安装包分发仓库。**源码仓库保持私有，这里只放构建产物。**

## 下载

| 平台 | 版本 | 直链 |
| --- | --- | --- |
| Android | **1.0.3（最新）** | [qiniao-1.0.3.apk](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/android-v1.0.3/qiniao-1.0.3.apk) |
| Android | 1.0.2 | [qiniao-1.0.2.apk](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/android-v1.0.2/qiniao-1.0.2.apk) |
| Android | 1.0.1 | [qiniao-1.0.1.apk](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/android-v1.0.1/qiniao-1.0.1.apk) |
| Android | 1.0.0 | [qiniao-1.0.0.apk](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/android-v1.0.0/qiniao-1.0.0.apk) |
| Windows | **1.0.3（最新）** | [qiniao-1.0.3-portable.exe](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/windows-v1.0.3/qiniao-1.0.3-portable.exe)（免安装） · [qiniao-1.0.3-setup.exe](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/windows-v1.0.3/qiniao-1.0.3-setup.exe)（安装版） |
| Windows | 1.0.2 | [qiniao-1.0.2-portable.exe](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/windows-v1.0.2/qiniao-1.0.2-portable.exe)（免安装） · [qiniao-1.0.2-setup.exe](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/windows-v1.0.2/qiniao-1.0.2-setup.exe)（安装版） |
| Windows | 1.0.1 | [qiniao-1.0.1-portable.exe](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/windows-v1.0.1/qiniao-1.0.1-portable.exe)（免安装） · [qiniao-1.0.1-setup.exe](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/windows-v1.0.1/qiniao-1.0.1-setup.exe)（安装版） |
| Windows | 1.0.0 | [qiniao-1.0.0-portable.exe](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/windows-v1.0.0/qiniao-1.0.0-portable.exe)（免安装） · [qiniao-1.0.0-setup.exe](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/windows-v1.0.0/qiniao-1.0.0-setup.exe)（安装版） |
| Linux | **1.0.3（最新）** | [qiniao-1.0.3-linux-x64.tar.gz](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/linux-v1.0.3/qiniao-1.0.3-linux-x64.tar.gz)（解压版） · [qiniao-1.0.3-linux-x64.deb](https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/linux-v1.0.3/qiniao-1.0.3-linux-x64.deb)（Debian/Ubuntu） |

- 发布页：https://github.com/LinlinMou/EPHEMERAL-releases/releases
- 要求：Android 7.0+（minSdk 24 / targetSdk 34）
- 包名：`com.qiniao.ephemeral`
- 1.0.3 SHA-256：`068904043F429F954DC20A215A22F70ADE4AD54027C6CC4568DA74E3B305B049`
- Windows：Windows 10 / 11 x64
- Windows 1.0.3 SHA-256：portable `80306F4FCF5B95B77327977FB73F251A97BE31EED38873D2000A4FA7B2E4BD44`；setup `0D59136E0A2CB8A2A685A8E2C8E6BB5CA731D3DD8298F34DCBD48AD49D6ADBCE`
- Windows 1.0.2 SHA-256：portable `E6682247E198DDC51F7C1C2AA4359643ABC5A3F1FE2A49ADF9BD728D0B37ADB8`；setup `5A653FA76D84A18B2ECAB87A9599C53456E293B1C23317A552CDED44BF0912A6`
- Windows 1.0.1 SHA-256：portable `ED5A61F6DDFBF1A36EEB424E9433B6116B7BDB547714529946A74AC89EFD46B7`；setup `45A8BEEEDB5090AC7FC19838F92B794301569CA0CCB2543C5C4628F9AF84805A`
- Linux：x64 glibc 桌面发行版（X11 / Wayland）；tar.gz 解压即用，deb 适用于 Debian / Ubuntu
- Linux 1.0.3 SHA-256：tar.gz `d73b37a5cb97e7312484bdc1af2f3e5e47a8b9b8551ce87319551c9bfdd2cac6`；deb `e8520494f9fe738332fde93c5806eb59e3683b2ceb8a3a234bccb2c49b329153`
- Windows 1.0.0 SHA-256：portable `01396B4633CB7AEB4C40EF32B1877DB6B3F2A9E408FA3C8E79015DC32779B10E`；setup `3640031452BB414B5B32FD6909B2501D976DF0A7C90E0A30C95DAA1FF6120920`

## 安装

1. 下载 APK；
2. 允许「未知来源」安装（自签名包）；
3. 首次启动按提示开启通知权限（Android 13+），否则收不到新消息提醒；
4. 首次启动会先读条测速（最多 3 秒）再进入聊天页，之后每小时/换网才复测。

Windows：下载 portable 双击直接运行（每次启动需自解压，较慢）；或运行 setup 安装向导（许可协议 → 安装路径 → 完成页可选桌面快捷方式，含卸载器，推荐日常使用）。
Linux：tar.gz 解压后运行 `./qiniao`（可选 `./install-desktop.sh` 创建菜单入口）；Debian/Ubuntu 用 `sudo apt install ./qiniao-1.0.3-linux-x64.deb`。

## 更新说明

- **Linux 1.0.3**：首个 Linux x64 套壳。与 Windows 1.0.3 同源，保留启动测速、应用内 Session 代理、托盘、独立桥窗口、系统通知与单实例；提供 tar.gz 与 deb，启动器自动处理 Chromium 沙箱。
- **Windows 1.0.3**：修复关闭主窗口后托盘消失但进程仍在运行：app.quit 改为下一轮事件循环执行，托盘延后到 will-quit 销毁；保留 1.0.2 的高对比托盘图标、单实例唤醒、独立桥窗口与安装向导。
- **Windows 1.0.2**：托盘图标改为 32×32 透明 PNG，修复深色任务栏不可见；第二次启动直接唤醒已有实例，不再初始化 Chromium 缓存/报错；沿用 1.0.1 的独立桥窗口与安装向导。
- **Windows 1.0.1**：桥页（/bridge/{botId}）改为独立桥窗口，主窗口保持 /chat；修复桥页 beforeunload 导致无法关闭，改为主进程原生确认；桥窗口后台不节流心跳；安装包改为 assisted NSIS 向导（许可协议、安装路径、可选桌面快捷方式、卸载器）。
- **Windows 1.0.0**：首个 Windows 桌面版。Electron 套壳 + Cloudflare 节点测速选优；启动独立测速页，全部节点测完后应用本地 CONNECT 代理并加载 /chat；托盘、首次关闭确认、Windows Toast、任务栏进度、窗口状态持久化。不改 hosts/DNS，不提权。
- **1.0.3**：新增 Cloudflare 边缘节点测速选优（应用内加速）——启动先读条测速（硬上限 3 秒），进入后仅在换网与每小时静默复测；TCP → TLS/证书 → TTFB → 抖动四步探测，差距不大不换节点；本地 CONNECT 代理只接管本站域名，证书校验与 POST/WebSocket 不受影响，失败自动回退缓存或系统解析。
- **1.0.2**：默认进入 `/chat`；修复文件选择器按单个 MIME 过滤导致聊天记录（.eimhistory）与附件文件选不中的问题（混合/自定义类型放开为 `*/*`，纯图片输入仍过滤图片）。
- **1.0.1**：移除误触的下拉刷新，改为连接失败自动重试（退避 1.5s→20s，网络恢复立刻重试）；修复错误页被页面加载完成回调顶掉。
- **1.0.0**：首个版本（WebView 套壳 + 原生通知桥接 + 后台保活 + blob 下载）。

## 说明

- 每个平台的产物放在各自的 release tag 下（如 `android-v1.0.3`），后续版本追加新 tag，旧链接不会失效。
- 安装前建议核对 SHA-256；有问题请到站点反馈。