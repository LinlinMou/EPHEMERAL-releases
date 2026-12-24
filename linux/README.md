# 栖鸟（Ephemeral）· Linux 桌面客户端

把 `https://qiniao.us.ci/chat` 装进 Linux 桌面壳。启动时先在独立窗口做 Cloudflare
边缘节点测速，选出综合最低的节点，再把这个 IP 应用到**本应用 Session** 的本地
CONNECT 代理，最后加载聊天页。

- 平台：Linux x64（glibc 桌面发行版，X11 / Wayland 均可运行）
- 技术栈：Electron `45.6.1` + electron-builder `26.18.0`
- 版本：`1.0.11`
- 运行期依赖：0（`electron` / `electron-builder` 均为 devDependencies）
- 与 Windows 客户端同源：`../windows/`，Linux 分支只替换图标、桌面名、通知文案与打包方式

![栖鸟图标](assets/logo.png)

## 产物

| 产物 | 大小 | SHA-256 | 说明 |
| --- | --- | --- | --- |
| `dist/qiniao-1.0.11-linux-x64.tar.gz` | 125,610,995 B | `287c4bbfcb015eda46d90e3845d19d211025908830f6f3fe48153eabe9ea4b68` | 解压即用，适合任意 x64 glibc 发行版；包内 `./qiniao` 启动 |
| `dist/qiniao-1.0.11-linux-x64.deb` | 125,680,846 B | `ea86721307d79bc5799068a967e177c7679649bb5851334055f7002dbe619162` | Debian / Ubuntu 安装包，安装后可从应用菜单启动，带 `/usr/bin/qiniao` |

下载：

- Release：https://github.com/LinlinMou/EPHEMERAL-releases/releases/tag/linux-v1.0.11
- tar.gz：https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/linux-v1.0.11/qiniao-1.0.11-linux-x64.tar.gz
- deb：https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/linux-v1.0.11/qiniao-1.0.11-linux-x64.deb
- 校验清单：https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/linux-v1.0.11/SHA256SUMS-linux.txt

SHA-256 见同目录 `SHA256SUMS-linux.txt`，发布页也会列出。

## 运行

### tar.gz（免安装）

```bash
tar -xzf qiniao-1.0.11-linux-x64.tar.gz
cd qiniao-1.0.11-linux-x64
./qiniao
```

可选：创建当前用户的桌面菜单入口。

```bash
./install-desktop.sh
```

`install-desktop.sh` 只写 `~/.local/share/applications/qiniao.desktop` 和
`~/.local/share/icons/hicolor/512x512/apps/qiniao.png`，不会修改系统目录。

### deb（Debian / Ubuntu）

```bash
sudo apt install ./qiniao-1.0.11-linux-x64.deb
qiniao
```

安装位置为 `/opt/qiniao`，桌面入口 `/usr/share/applications/qiniao.desktop`，
命令 `/usr/bin/qiniao`（指向启动器）。卸载：

```bash
sudo apt remove qiniao-desktop
```

本地偏好保留在 `~/.config/栖鸟/`，卸载不会自动删除。需要彻底清理时手动删除该目录。

### 依赖库

Electron 的常规运行库，Debian/Ubuntu 一般已具备；最小集合可参考：

```bash
sudo apt install libgtk-3-0 libnotify4 libnss3 libxss1 libxtst6 xdg-utils \
  libatspi2.0-0 libuuid1 libsecret-1-0 libasound2 libgbm1 libdrm2 \
  libxkbcommon0 libcups2 libxcomposite1 libxdamage1 libxrandr2 \
  libpango-1.0-0 libcairo2
```

Ubuntu 24.04 起部分包名带 `t64` 后缀，`apt` 会自动用 `libgtk-3-0t64` 等替代包。

## 首次启动

1. 打开 480×340 的独立测速窗口，显示进度、当前最低节点与任务栏进度；
2. 从 `assets/cf-nodes.txt` 取当前节点 + 旋转候选，默认 20 个/轮；
3. 并发 12 个 TCP 握手，成功后 TLS（SNI + 证书/主机名校验）并发送 `HEAD /`，记录 TTFB；
4. 对 TTFB 前 3 名补抖动采样，`score = 平均 TTFB + 0.6 × 标准差`；
5. 最优 IP 交给本地 `127.0.0.1` CONNECT 代理，只对 `qiniao.us.ci` / `www.qiniao.us.ci` 替换目标 IP；
6. 对 `persist:qiniao` Session 调用 `setProxy`，再加载 `https://qiniao.us.ci/chat`。

不修改系统 hosts / DNS / 系统代理，不请求 root 权限。测速窗口关闭会询问退出方式。

## 托盘、关闭与单实例

- 托盘图标使用 32×32 透明 PNG（亮绿底 + 白色叶子），左键/双击显示主窗口；
- **未读角标（v91 代码）**：数据源仍是注入脚本从 `document.title` 读到的总数，经 `qiniao:unread` 进入主进程，由 `src/main/unreadBadge.js` 统一分发：
  - 未读 > 0 时托盘切换到 `assets/tray-unread.png`（右上角红点 + 白边）并更新 tooltip（`栖鸟 · N 条未读`），归零恢复 `assets/tray.png` 和 `栖鸟`；
  - 同时在 Linux 上尝试 `app.setBadgeCount(total)`，归零时传 `0` 清除；桌面环境不支持（返回 false / 抛错 / 无 API）时静默忽略，不阻塞托盘与消息；
  - 未读图标缺失或读取失败时保留普通图标，只更新 tooltip；
- 未读图标由 `npm run icons` 生成（`scripts/make-unread-icons.mjs`，零外部依赖），`npm run icons:check` 只校验像素；`assets/**` 通过 `extraResources` 整体打包；
- 托盘菜单：显示主窗口 / 重新测速 / 退出；
- 默认关闭行为是**每次询问**：最小化到托盘 / 退出栖鸟，可勾选“不再询问”；
- 偏好写入 `~/.config/栖鸟/qiniao-desktop.json`：
  - `close.action = "tray"`：点 X 隐藏到托盘，继续接收消息；
  - `close.action = "quit"`：点 X 直接退出，托盘图标随进程一起消失；
- 单实例：运行中再次执行 `qiniao` 会唤醒已有窗口，第二实例立即退出；
- 关闭主窗口且偏好为“退出”时，退出流程完整走 `before-quit → will-quit → quit`，
  不再出现“托盘没了、进程还在”的残留。若 Electron 卡住，8 秒兜底强制结束。

Linux 托盘依赖桌面环境的 StatusNotifier / AppIndicator：

- KDE、XFCE、Cinnamon、MATE 等通常开箱可用；
- GNOME 需要安装 **AppIndicator and KStatusNotifierItem Support** 扩展；
- 若托盘图标不显示，应用仍会正常运行，可通过再次执行 `qiniao` 唤醒窗口。

## 站点更新与客户端自动更新（v76）

- **站点已更新**：网页检测到 `/healthz` 的 build 变化后派发 `qiniao:site-update`，注入脚本转给主进程；
  默认弹「站点已更新 / 是否立即刷新页面？」→「是 / 否 / 不再询问」。
  「不再询问」写入 `siteUpdatePolicy = "auto"`，之后静默 `reloadIgnoringCache()`。
- **客户端新版本**：页面加载约 4 秒后请求 `GET /api/site/download`，主进程按 `platform = linux`
  取链接，与 `app.getVersion()` 比较；只有远端版本更高才弹「发现新版本 / 更新 / 取消 / 跳过本次更新」。
- 下载使用应用 Session（`ses.fetch`，回退 `net.request({ session })`），支持重定向、总超时 10 分钟、
  任务栏进度条与下载进度窗；下载完成后校验 `size` / `sha256` / 文件头，失败即删临时文件并提示。
- 安装行为：
  - `.deb`：交给 `xdg-open` 打开系统安装器，完成后提示重新打开栖鸟；
  - `.tar.gz`：解压到临时目录，退出后由分离脚本替换当前安装目录并重启；
    安装目录不可写（例如 `/opt/qiniao`）时退回收起目录并提示手动解压覆盖。
- 偏好写入 `~/.config/栖鸟/qiniao-desktop.json`：`siteUpdatePolicy`（`ask` / `auto`）与
  `skipClientVersion`（跳过的客户端版本）。

## 桥接窗口

站点 `/bridge/{botId}` 会为每个 `botId` 打开独立 `BrowserWindow`：

- 主窗口保持 `/chat`，桥窗口单独出现在任务栏；
- 同一 `persist:qiniao` Session，登录态与代理设置共享；
- `backgroundThrottling: false`，桥页被遮挡/最小化时心跳不被节流；
- 桥页 `beforeunload` 由主进程 `will-prevent-unload` 接管，确认后正常关闭/刷新；
- 桥页内“返回 Bot 列表”等站内链接会关闭桥窗口，并把主窗口导航到目标页面。

## 通知与任务栏

- 系统通知走 Electron `Notification`（Linux 下由 libnotify / 桌面通知守护进程显示）；
- 点击通知会唤起主窗口并跳到对应会话；
- 任务栏进度条在支持 Unity Launcher API 的桌面环境显示；其他桌面会静默忽略；
- **Launcher 数字角标**：`app.setBadgeCount(total)` 仅在 Unity 等支持该 API 的桌面环境生效（归零传 0 清除）；GNOME / KDE / XFCE 等是否显示由 launcher / 扩展决定，本应用不假设一定能显示；
- 窗口闪烁（`flashFrame`）在 Linux 上依赖桌面环境，部分环境无效果，属正常现象。

## 构建

环境：Node.js ≥ 22.12、Windows 10/11 或 Linux x64。

```bash
cd release/linux
npm install
npm run dist:linux
```

`npm run dist:linux` 会先调用仓库根目录的 `scripts/prepare-client-assets.mjs`，刷新客户端内嵌资源和导航注入脚本，然后：

1. 调 electron-builder 的 `--linux dir` 生成 `dist/linux-unpacked`；
2. 加入 `qiniao` shell 启动器与 `install-desktop.sh`；
3. 用纯 Node 重打 `tar.gz`，确保 Linux 可执行位正确；
4. 生成标准 `.deb`（`ar` + `control.tar.gz` + `data.tar.gz`）；
5. 写入 `dist/SHA256SUMS-linux.txt`。

在 Windows 上交叉构建时，electron-builder 需要下载 Linux x64 Electron 包；网络受限可用镜像：

```powershell
$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'
$env:ELECTRON_BUILDER_BINARIES_MIRROR='https://npmmirror.com/mirrors/electron-builder-binaries/'
npm.cmd run dist:linux
```

## 自测

```bash
npm test                 # 单元测试（含 Linux 打包配置）
npm start                # 开发模式
npm start -- --smoke-test
npm run smoke:bridge
```

打包产物自测（在有桌面的 Linux 上）：

```bash
QINIAO_SMOKE_OUT="$PWD/run-linux" ./qiniao --smoke-test
```

结果写入 `$QINIAO_SMOKE_OUT/smoke-result.json` 与 `smoke-main.png`；未设置时
打包版写入 `~/.config/栖鸟/run/`。

## 沙箱说明

- `.deb` 安装时 `chrome-sandbox` 由 dpkg 设为 `root:root 4755`，正常使用 Chromium 沙箱；
- tar.gz 解压版通常无法保留 root-owned setuid，启动器检测到沙箱不可用时会自动加
  `--no-sandbox`，否则应用无法启动；
- 以 root 运行时启动器也会加 `--no-sandbox`，仅建议在受信任环境这样使用。

## 本次验证

- `npm test`：27/27 通过（原有 13 项 + Linux 打包配置/图标/桌面名 3 项 + 更新纯函数/偏好持久化 11 项）；
- `tar.gz`：`gzip -t` 通过；`qiniao`、`qiniao-bin`、`chrome_crashpad_handler`、`install-desktop.sh` 为 0755，
  `chrome-sandbox` 为 4755；`qiniao-bin` 为 x86-64 ELF；`app.asar` 内含 1.0.4 主进程、
  `update-core.js` / `updates.js` 与 `1.0.4-linux` 注入桥（含 `siteUpdateWatcher` / `clientUpdate`）；
- `.deb`：`ar` 成员为 `debian-binary` / `control.tar.gz` / `data.tar.gz`；control 字段、md5sums、
  postinst/postrm、`/usr/bin/qiniao` 符号链接、`.desktop`、512px 图标与 `chrome-sandbox` 4755 均存在；
- 本次构建机为 Windows 10 x64，使用 electron-builder 的 Linux 交叉打包 + 纯 Node 重打归档，
  **未在真实 Linux 桌面启动 GUI**；首次上线建议在目标发行版执行一次 `./qiniao` 验证。

## v91 未读角标（1.0.11 已打包）

- 数据源不新增服务端依赖：仍由注入脚本读 `document.title` 的 `(N)` / `(99+)`，主进程通过既有 `qiniao:unread` 通道接收。
- Linux 新增托盘红点图标（未读切换、归零恢复）、tooltip 保留精确数、`app.setBadgeCount(total)` 尝试与归零清除；不支持的桌面环境静默忽略。
- `npm test`：71/71 通过（含新增 `test/tray.test.js`、`test/unread-badge.test.js` 与图标资产 `--check`）。
- 1.0.11 打包（2026-12-25，Windows 10 x64 交叉构建）：直接运行 `node scripts/build-linux.cjs`（未走会重新执行 `prepare-client-assets` 的 `predist` 钩子）；生成 tar.gz / deb 与 `SHA256SUMS-linux.txt`，旧 1.0.9 产物保留未覆盖。
- 产物自检：tar.gz 与 deb 的 `app.asar` 中 `package.json` 版本为 `1.0.11`，含 `src/main/unreadBadge.js` / `tray.js`，注入版本为 `1.0.11-linux`；包含 `assets/tray-unread.png`，`site-assets` 为 179 个文件；tar 内 `qiniao` / `qiniao-bin` 为 0755、`chrome-sandbox` 为 4755，deb 的 `control` 版本为 `1.0.11`。
- **未验证点**：**没有**在真实 Linux 桌面启动 GUI；托盘红点图标与 Unity Launcher 数字角标的真实显示效果（GNOME 需 AppIndicator 扩展）尚未人工确认，需在目标发行版实机验证。

## 已知限制

- 当前只提供 x64 tar.gz / deb，暂未提供 AppImage 或 arm64；
- tar.gz 解压版没有系统包管理器记录，卸载 = 删除解压目录；需要菜单/命令入口时运行
  `install-desktop.sh` 或改用 `.deb`；
- 未做代码签名；首次运行可能被部分发行版的安全策略提示；
- 未修改系统 hosts / DNS / 系统代理，代理仅作用于本应用 Session；
- `app.setBadgeCount` 只对支持 Unity Launcher API 的桌面环境有效；GNOME / KDE 等是否显示数字角标由桌面/扩展决定，不保证；托盘红点也依赖 StatusNotifier / AppIndicator 是否可用；
- 启动和托盘“重新测速”时测速，没有后台定时复测，避免聊天时自动切换节点打断长连接；
- 站点 `/chat` 未登录时会由前端路由重定向到 `/auth`，这是站点行为；登录后回到聊天页。

## 目录结构

```
release/linux/
├── package.json                  # Electron 入口与 electron-builder 配置
├── assets/
│   ├── config.json               # 并发/超时/预算/代理参数
│   ├── cf-nodes.txt              # 候选 Cloudflare 节点
│   ├── icon.png                  # 512×512 应用图标
│   ├── logo.png                  # 品牌图 / 图标源
│   ├── tray.png                  # 32×32 透明托盘图标
│   └── tray-unread.png           # 32×32 未读托盘图标（右上角红点 + 白边）
├── src/main/                     # 生命周期、窗口、托盘、通知、测速代理、站点/客户端更新（updates.js + update-core.js）
├── src/preload/                  # 主窗口/启动页/错误页 preload
├── src/renderer/                 # 启动页、错误页、WebSocket 注入
├── scripts/build-linux.cjs       # dir → tar.gz + deb 打包脚本
├── scripts/make-unread-icons.mjs # 零依赖生成未读托盘图标；--check 只校验像素
├── test/                         # 无依赖单元测试
└── dist/                         # 本地产物（gitignored）
```