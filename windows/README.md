# 栖鸟（Ephemeral）· Windows 桌面客户端

把 `https://qiniao.us.ci/chat` 装进 Windows 桌面壳。启动时先在独立窗口做 Cloudflare 边缘节点测速，选综合最低的节点，再把最优 IP 应用到**本应用 Session** 的本地代理，最后加载聊天页。

## 产物

同一份源码产出两个**单文件 exe**，任选其一：

| 产物 | 大小 | 说明 |
| --- | --- | --- |
| `dist/qiniao-1.0.12-portable.exe` | 112,028,234 B | 免安装 portable，双击直接运行；每次启动需自解压到临时目录，本机实测约 30s |
| `dist/qiniao-1.0.12-setup.exe` | 123,480,271 B | 单文件 NSIS 安装向导：许可协议 → 安装路径 → 可选桌面快捷方式；含卸载器，推荐日常使用 |
| `run/*.png` | — | 本机自测截图（启动测速、桥窗口、安装向导、退出确认、Toast、任务栏进度等） |

- 技术栈：Electron `45.6.1` + electron-builder `26.18.0`
- 当前版本：`1.0.12`
- 运行期依赖：0（`electron` / `electron-builder` 均为 devDependencies）
- 未打包源码映射、测试与 devDependencies；`app.asar` 内只有 `src/` 与 `package.json`
- portable SHA-256：`BB54EEA9E765BAC61206DC11CB9073301A6B70E1C5CB912816992CC0AFE3E069`
- setup SHA-256：`9A777819974E9E9B2A7C0B45FF3128B913BE2338C1573F3833BC1846F7719CD1`
- 图标：复用 `release/android/.../splash_logo.png`（512×512 真图）生成 256/128/64/48/32/16 多尺寸 `.ico`，没有画占位图

已发布到 GitHub 发布仓库：

- Release：https://github.com/LinlinMou/EPHEMERAL-releases/releases/tag/windows-v1.0.12
- portable：https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/windows-v1.0.12/qiniao-1.0.12-portable.exe
- setup：https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/windows-v1.0.12/qiniao-1.0.12-setup.exe

> 另提供 **32 位经典版**（Windows XP SP3 / Windows 7 32 位，`栖鸟 经典版`，产物在 `dist-classic/`），
> 使用 Electron Legacy 44.13.1 win32-ia32 运行时，与上面的 x64 标准版身份完全独立；详见下文「经典版（32 位）」。

## 复用了什么

工作区没有现成的 Electron/Tauri/Windows 工程，只有 Android 原生壳。本工程沿用 Android 壳的**算法、参数和资源**，把 Java 实现移植到 Node/Electron：

| 现有文件 | Windows 端复用方式 |
| --- | --- |
| `release/android/app/src/main/assets/cf-nodes.txt` | 原样复制到 `assets/cf-nodes.txt`（69 个候选节点） |
| `AccelConfig.java` | 并发 12、TCP/TTFB 1500ms、单轮 20 个节点、3s 抖动评分等参数落到 `assets/config.json` |
| `NodeProbe.java` | `src/main/accel/nodeProbe.js`：TCP → TLS 证书/主机名校验 → HTTPS HEAD TTFB |
| `NodeScanner.java` | `src/main/accel/nodeScanner.js`：并发、失败计入完成、抖动采样、综合排序 |
| `NodePolicy.java` | `src/main/accel/nodePolicy.js`：25% + 30ms 换节点门槛 |
| `CfNodes.java` | `src/main/accel/cfNodes.js`：解析、去重、轮转取样 |
| `LocalProxy.java` | `src/main/accel/localProxy.js`：仅回环的 CONNECT 代理，域名 → 优选 IP |
| `Config.java` | `src/main/constants.js` + `assets/config.json`：站点、UA 后缀、隧道域名 |
| `qiniao-bridge.js` | `src/renderer/inject/qiniao-inject.js`：WebSocket 帧、消息预览、标题未读 |
| `splash_logo.png` | `assets/icon.ico`、`assets/logo.png`、启动页/错误页图标 |
| `colors.xml` | 启动页/错误页品牌色（`#0A0B0C` / `#B7D47F`） |

托盘逻辑、窗口关闭确认、Windows Toast、任务栏进度、窗口状态持久化在现有工程中不存在，按本任务规格新建。

## 目录结构

```
release/windows/
├─ package.json                  # Electron 主入口、electron-builder 配置
├─ build/
│  ├─ license.txt                # 安装许可协议（NSIS 许可页）
│  ├─ installer.nsh              # 可选桌面快捷方式 / 开始菜单卸载入口（按 ${PRODUCT_NAME} 区分标准版/经典版）
│  └─ electron-builder.classic.cjs # 经典版独立构建配置（appId/productName/输出 dist-classic/electronDist）
├─ licenses/
│  ├─ Electron-Legacy-LICENSE.md # Electron Legacy 44.13.1（BSD-3-Clause）许可证全文
│  └─ Electron-Legacy-NOTICE.md  # 来源、版本、zip 与二进制 SHA-256、许可证说明
├─ assets/
│  ├─ config.json                # 所有可变参数（并发/超时/预算/代理）
│  ├─ cf-nodes.txt               # 复用 Android 候选节点表
│  ├─ icon.ico                   # 256/128/64/48/32/16（窗口/安装器图标）
│  ├─ tray.png                   # 32×32 透明托盘图标（亮绿底白叶子）
│  ├─ tray-unread.png            # 32×32 未读托盘图标（右上角红点 + 白边）
│  ├─ overlay-unread.png         # 32×32 任务栏 overlay 红点（透明底）
│  └─ logo.png                   # 512×512 品牌图
├─ scripts/
│  ├─ make-unread-icons.mjs      # 零依赖生成未读图标；--check 只校验像素
│  └─ build-classic.cjs          # 32 位经典版构建（校验 legacy runtime / 生成 dist-classic/）
├─ src/main/
│  ├─ index.js                   # 生命周期、窗口、托盘、退出、IPC、冒烟
│  ├─ appConfig.js               # 配置加载/校验
│  ├─ bridgeUrl.js               # /bridge/{botId} 识别（纯函数，可单测）
│  ├─ update-core.js             # 版本比较 / 链接与 payload 清洗（纯函数，可单测）
│  ├─ updates.js                 # 站点刷新询问 + 客户端下载/校验/安装
│  ├─ bridgeWindows.js           # 独立桥窗口、关闭确认、返回主窗口
│  ├─ edition.js                 # 标准版/经典版身份解析（package.json edition + QINIAO_EDITION）
│  ├─ winVersion.js              # Windows XP / Windows 7+ API 能力判断
│  ├─ constants.js               # AppUserModelId、分区、通知常量
│  ├─ store.js                   # userData/qiniao-desktop.json
│  ├─ tray.js                    # 显示 / 重新测速 / 退出 + 未读托盘图标切换
│  ├─ unreadBadge.js             # 未读角标协调：任务栏 overlay / 托盘 / Linux badge
│  ├─ notifications.js           # Windows Toast + 点击唤起
│  └─ accel/                     # 测速、代理、策略
├─ src/preload/                  # 主窗口/启动页/错误页 preload
├─ src/renderer/
│  ├─ splash/                    # 启动测速页
│  ├─ error/                     # 断网/加载失败页
│  └─ inject/qiniao-inject.js    # 页面内 WebSocket 钩子
└─ test/                         # 无依赖单元测试 + 离线测试配置 + 桥页 URL 测试
```

## 启动流程

1. 创建独立启动窗口 `480×340`，任务栏进度条从 0 开始。
2. 从 `assets/cf-nodes.txt` 取「当前节点 + 轮转候选」，默认 20 个/轮。
3. 并发 12 做 TCP 握手，成功后 TLS（SNI + 证书/主机名校验）并发送 `HEAD /`，记录 TTFB。
4. 对 TTFB 前 3 名补抖动采样，`score = 平均 TTFB + 0.6 × 标准差`；失败节点计入完成但不参与排名。
5. 全部测完后，把最优 IP 交给本地 `127.0.0.1` CONNECT 代理；代理只对 `qiniao.us.ci` / `www.qiniao.us.ci` 替换目标 IP，其它域名仍走系统解析。
6. 对 `persist:qiniao` Session 调用 `setProxy`，随后 `closeAllConnections()` + `clearHostResolverCache()`。
7. 创建主窗口加载 `https://qiniao.us.ci/chat`；主窗口就绪后关闭启动窗口并清除任务栏进度。

不修改系统 hosts / DNS / 系统代理，不请求管理员权限。

## 站点更新与客户端自动更新（v76）

### 站点已更新时

1. 站点 `main.js` 检测到 `/healthz` 的 `build` 变化，派发可取消的 `qiniao:site-update`；
2. 注入脚本调用 `window.qiniaoHost.siteUpdate()` 并 `preventDefault()`，网页不再自己弹 toast；
3. 主进程按偏好处理：
   - 默认（ask）：原生对话框「站点已更新 / 是否立即刷新页面？」→「是 / 否 / 不再询问」；
   - 是 = `reloadIgnoringCache()`；
   - 否 = 本次不刷新；
   - 不再询问 = 写入 `siteUpdatePolicy = "auto"` 并立即刷新；之后检测到更新直接静默刷新；
4. 同一个 `build` 只处理一次；对话框未关闭时的重复事件直接忽略。

### 客户端新版本

1. 页面加载后约 4 秒请求一次 `GET /api/site/download`（`cache: no-store`、`credentials: omit`），
   把 JSON 交给 `window.qiniaoHost.clientUpdate()`；
2. 主进程按 `platform = windows` + 客户端自己的 `edition`（标准版 `standard` / 经典版 `classic`）
   在 `platform: "windows"` 的链接里选自己的安装包（经典版链接带 `edition: "classic"`，标准版不写
   或写 `standard`），再比较 `app.getVersion()` 与链接里的 `version`：
   没有 `version`、或远端不高于当前版本 → 静默；传了 edition 时找不到同 edition 的链接也静默，
   绝不回退到另一 edition；旧调用方 / 旧数据里的 `platform = windows-classic` 会被归一为
   `windows` + `classic`；
3. 有更新时弹「发现新版本」（当前版本 → 新版本、安装包大小、`note`），
   按钮「更新 / 取消 / 跳过本次更新」：
   - 取消：本进程内不再提示该版本；
   - 跳过本次更新：写入 `skipClientVersion`，以后同版本不再提示；
4. 「更新」使用应用 Session（`ses.fetch`，回退 `net.request({ session })`）下载到临时目录，
   自动跟随重定向、总超时 10 分钟，任务栏进度条 + 下载进度窗；
5. 下载完成后校验 `size`（若提供）、`sha256`（若提供）与文件头（exe 必须是 `MZ`）；
   校验失败删除临时文件并弹可读错误，允许下次再试；
6. 安装：`spawn(installer, ['/S'], { detached: true, stdio: 'ignore', windowsHide: true })`
   静默运行安装器，然后退出当前应用；网络 / 校验 / 启动安装器失败都会弹「更新失败」，不静默。

`/api/site/download` 的链接只接受 `http(s)`；`version` 是 `x.y.z`，只比较数字段。
Windows 标准版与经典版都发布为 `platform: "windows"` 的链接，经典版额外带 `edition: "classic"`；
`platform: "windows-classic"` 只作为旧数据 / 旧服务端的兼容别名读取，不再作为站点平台。

## 桥接窗口

站点 `/bridge` 本身会 302 到 `/bots`，真正可操作的桥接页是 `/bridge/{botId}`。主窗口会在这三种入口识别桥页并拦截：

- 页面里的 `window.open()` / `target=_blank`；
- 主窗口 `will-navigate`；
- 主窗口 `will-redirect`。

识别后不再把桥页塞进聊天主窗口，而是为每个 `botId` 开一个独立 `BrowserWindow`：

- 使用同一个 `persist:qiniao` Session，登录态/代理设置共享；
- `backgroundThrottling: false`，桥页被遮挡或最小化时心跳定时器不被 Chromium 节流；
- 主窗口保持 `/chat` 不跳走，桥窗口单独出现在任务栏；
- 关闭桥窗口只关它自己，不触发主窗口的“最小化到托盘 / 退出”对话框；
- 桥接运行中 `bridge.js` 会挂 `beforeunload`，主进程用 `will-prevent-unload` 接管：弹“桥接正在运行，关闭或刷新会中断服务”的原生确认，点“继续”后放行卸载，点“取消”保持窗口；
- 桥页内“返回 Bot 列表”等站内链接会关闭桥窗口，并把主窗口导航到目标页面。

自测：

```powershell
npm.cmd run smoke:bridge
```

结果写 `run/bridge-smoke.json`，截图 `run/bridge-window.png`。打包版安装后再跑一次，结果写 `run-installed/bridge-test/bridge-smoke.json`。

## 托盘与单实例

- 托盘图标改为专用 `assets/tray.png`（32×32、透明背景、亮绿底白色叶子），不再直接用深色 `icon.ico`；旧图标在深色任务栏/通知区域里基本看不见。

  ![托盘图标](run/tray-128.png)
- 托盘优先加载 PNG，缺失时回退 `.ico`；左键/双击托盘图标都会显示主窗口。
- **未读角标（v91 代码）**：数据源仍是注入脚本从 `document.title` 读到的总数（Web 端改为会话 + 公告 + 好友申请之和），经 `qiniao:unread` 进入主进程后由 `src/main/unreadBadge.js` 统一分发：
  - 主窗口任务栏：未读 > 0 用 `BrowserWindow.setOverlayIcon()` 显示红点（不显示精确数字），归零时用 `null` 清除；主窗口重建后会补应用一次；`setOverlayIcon` 缺失、资源为空或抛错都只记日志，不影响消息和托盘。
  - 托盘：未读 > 0 切换 `assets/tray-unread.png`（右上角红点 + 白边），归零恢复 `assets/tray.png`；tooltip 继续显示 `栖鸟 · N 条未读`；未读图标缺失/读取失败时保留普通图标。
  - 仅 `win32` 调用 overlay API；其它平台不会触碰。
- 未读图标由 `npm.cmd run icons` 生成（`scripts/make-unread-icons.mjs`，零外部依赖），`npm.cmd run icons:check` 只校验已提交 PNG 的像素；`assets/**` 通过 `extraResources` 整体带入安装包与便携版。
- 单实例：第二次启动调用 `app.exit(0)` 立即退出，不初始化 Chromium 缓存，因此不会再打出 `Unable to move the cache` 之类的错误；主实例收到 `second-instance` 后执行 `showMain()`，恢复最小化/隐藏的窗口并聚焦。
- 主窗口从托盘隐藏后再次双击 exe，效果等同点“显示主窗口”。
- **1.0.4 新增**：接入站点点更新提醒（`qiniao:site-update` → 原生「是 / 否 / 不再询问」，不再询问后静默刷新）与客户端自动更新（`/api/site/download` → 版本比较 → Session 下载 → size/sha256 校验 → `/S` 静默安装）。下载过程有任务栏进度条与进度窗，失败给可读中文提示。
- **1.0.3 修复**：关闭主窗口且记忆偏好为“退出”时，不再在 BrowserWindow 的 `close` 事件里同步调用 `app.quit()`。同步调用会让 Electron 停在“窗口已关闭、应用不退出”的半退出状态；现在延后到下一轮事件循环执行 `app.quit()`，完整走 `before-quit → will-quit → quit`。托盘图标也改为在 `will-quit` 才销毁，因此不会再出现“托盘没了、进程还在”的不一致状态；另加 8 秒退出兜底，极端情况下强制结束进程。
- 关闭偏好为“退出”时，点 X 会退出应用，托盘图标随进程一起消失；若希望点 X 后继续驻留托盘，请在关闭对话框选“最小化到托盘”，或把 `qiniao-desktop.json` 的 `close.action` 设为 `tray`。

## 任务栏图标与右键名称（1.0.12）

- **现象**：exe 与安装包图标都正确，但任务栏图标和右键菜单标题仍显示 Electron 原子图标 / `Electron`，开始菜单里却能看到 `栖鸟.lnk`。
- **根因**：旧开发/兼容性测试残留的 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Electron.lnk` 与本应用共用 AUMID `com.qiniao.ephemeral.desktop`。Windows 任务栏按 AUMID 解析名称与图标，解析到那条指向旧 `electron.exe` 的快捷方式；`栖鸟.lnk` 自身是正确的。另一个独立问题是开发模式的 Toast 快捷方式用了 Electron 不支持的 `app.getPath('startMenu')`，此前每次都在静默失败。
- **修复**：
  1. 启动时扫描当前用户 / 所有用户的“开始菜单\程序”和当前用户任务栏固定项目录，只隔离（移动到 `%APPDATA%\栖鸟\taskbar-identity-quarantine\`）“同 AUMID 且目标为其它 `electron.exe`”的快捷方式；`栖鸟.lnk`、其它应用快捷方式和旧安装路径的 `栖鸟.exe` 一律不动。`Electron.lnk` 隔离后，开始菜单/任务栏会在数秒内重新解析为 `栖鸟`。
  2. 启动窗口、主窗口、桥接窗口在创建后都调用 `BrowserWindow.setAppDetails()`，显式写入 `appId`、`icon.ico`、`relaunchDisplayName=栖鸟` 与重启命令；便携版重启命令优先用 `PORTABLE_EXECUTABLE_FILE`（原始单文件），安装版用当前 exe。这样即使没有正确快捷方式（便携版、开发模式）或 Explorer 仍持有旧缓存，窗口级身份也是栖鸟。
  3. 开发模式 Toast 快捷方式改用 `%APPDATA%` 计算路径，文件名 `栖鸟 开发版.lnk`，通过 `replace` 幂等写入，不再覆盖安装版 `栖鸟.lnk`。
- **验证**：见后文「v94 任务栏身份与 Windows 1.0.12」；启动日志出现 `已隔离冲突的任务栏快捷方式`，`Get-StartApps` 中 `com.qiniao.ephemeral.desktop` 的显示名从 `Electron` 变回 `栖鸟`。

## 安装向导

`qiniao-1.0.12-setup.exe` 是 assisted NSIS 安装向导，不是一键直装：

1. 欢迎页 → **许可协议**：必须勾选“我同意”才能继续；
2. 安装范围：当前用户 / 所有用户；
3. **安装位置**：可点“浏览”改目录（electron-builder 会在所选目录下追加 `qiniao-desktop` 子目录）；
4. 安装完成页：**“在桌面创建栖鸟快捷方式”复选框**（默认勾选，可取消），以及“运行栖鸟”；
5. 安装目录内生成 `Uninstall 栖鸟.exe`，同时写入“应用和功能”卸载项；
6. 开始菜单生成 `栖鸟.lnk` 和 `卸载栖鸟.lnk`，卸载时一并清理。

实现位置：

- `build/license.txt`：许可协议正文；
- `build/installer.nsh`：完成页可选桌面快捷方式、开始菜单卸载入口、卸载清理；
- `package.json` 的 `build.nsis`：`oneClick: false`、`allowToChangeInstallationDirectory: true`、`license`、`include`。

已本机验证：

- 图形安装：许可页 → 安装范围 → 修改路径到 `L:\QiNiao\release\windows\run-installed\ui101` → 完成页勾选桌面快捷方式 → 桌面 `.lnk` 指向实际安装目录；
- 静默安装/卸载：`/S /currentuser /D=...` 安装到自定义目录，`Uninstall 栖鸟.exe /S /currentuser` 卸载后目录、桌面快捷方式、开始菜单 `栖鸟.lnk` / `卸载栖鸟.lnk` 均清理；
- 安装目录与“应用和功能”中的卸载项均存在。

## 配置

`assets/config.json` 中可调：

- `probe.maxNodesPerScan`：单轮测速节点数，默认 20
- `probe.concurrency`：并发数，默认 12
- `probe.tcpTimeoutMs` / `probe.ttfbTimeoutMs`：各阶段超时，默认 1500ms
- `probe.scanBudgetMs`：整轮安全上限，默认 15000ms
- `policy.switchMinRatio` / `policy.switchMinDeltaMs`：更换节点门槛
- `proxy.*`：本地代理连接/回读超时、请求头上限
- `window.*`：主窗口默认尺寸；窗口位置/尺寸另存于 userData

本地偏好与缓存写入 `app.getPath('userData')/qiniao-desktop.json`，包括：

- `close.ask` / `close.action`：关闭确认偏好
- `accel.bestIp` / `accel.bestAt` / `accel.bestScore` / `accel.sweepOffset`
- `window.bounds`
- `siteUpdatePolicy`：`ask`（默认，每次询问）/ `auto`（静默刷新，用户选过「不再询问」）
- `skipClientVersion`：用户点过「跳过本次更新」的客户端版本

不写注册表。

## 构建

```powershell
cd L:\QiNiao\release\windows
$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'
$env:ELECTRON_BUILDER_BINARIES_MIRROR='https://npmmirror.com/mirrors/electron-builder-binaries/'
npm.cmd install
npm.cmd run dist
npm.cmd run dist:nsis
```

两个 `dist` 命令都会先调用仓库根目录的 `scripts/prepare-client-assets.mjs`，刷新客户端内嵌资源并生成导航注入脚本。

- `npm.cmd run dist`：portable 单文件 `dist/qiniao-1.0.12-portable.exe`
- `npm.cmd run dist:nsis`：assisted NSIS 安装向导 `dist/qiniao-1.0.12-setup.exe`（许可协议/安装路径/可选桌面快捷方式/卸载器）
- `npm.cmd test`：无依赖单元测试（桥页 URL + 更新纯函数 + 更新偏好持久化 + 任务栏身份/快捷方式隔离 + 托盘未读图标/overlay 逻辑 + 未读图标资产校验）
- `npm.cmd run icons`：重新生成 `assets/tray-unread.png` / `assets/overlay-unread.png`；`npm.cmd run icons:check` 只校验像素，不改文件
- `npm.cmd start`：开发模式
- `npm.cmd start -- --smoke-test`：启动测速 → 加载网页 → 截图 → 自动退出；结果写 `run/smoke-result.json`
- `npm.cmd run smoke:bridge`：验证桥页在独立窗口打开、主窗口保持 `/chat`、带 `beforeunload` 时仍可关闭；结果写 `run/bridge-smoke.json`
- 断网错误页：`$env:QINIAO_CONFIG='test\offline-config.json'; npm.cmd start -- --smoke-test`
- 退出确认：`npm.cmd start -- --test-quit-dialog`
- 托盘菜单：`npm.cmd start -- --test-tray-menu`
- 通知：`npm.cmd start -- --test-notify` / `--test-notify-click`

## 经典版（32 位：Windows XP SP3 / Windows 7 32 位）

同一份源码通过独立配置构建 32 位经典版，使用 Electron Legacy 44.13.1 win32-ia32 运行时，
与 x64 标准版**身份完全解耦**：

- 产品名：`栖鸟 经典版`；appId：`com.qiniao.ephemeral.desktop.classic`；更新平台：`windows`
  （与标准版共用 `windows` 平台；站点 `/api/site/download` 需为经典版提供 `platform: "windows"` +
  `edition: "classic"` 的 `.exe` 链接；旧数据里的 `platform: "windows-classic"` 会被归一为 `windows` + `classic`）。
- 安装目录：`qiniao-desktop-classic`（x64 为 `qiniao-desktop`）；开始菜单/桌面快捷方式为
  `栖鸟 经典版.lnk`，卸载入口为 `卸载栖鸟 经典版.lnk`；不会读写 x64 的 `栖鸟.lnk` / `卸载栖鸟.lnk`。
- 用户数据：`%APPDATA%\栖鸟 经典版`（x64 为 `%APPDATA%\栖鸟`）；AUMID 与单实例锁独立。
- 产物（在 `dist-classic/`）：`qiniao-classic-<version>-portable.exe`、`qiniao-classic-<version>-setup.exe`
  （文件名随 `package.json` 的 version 自动变化）。

### 运行时（不提交到 git）

- 来源：https://github.com/Alex313031/electron-legacy/releases/tag/v44.13.1
- 文件：`electron-v44.13.1-win32-ia32.zip`
- SHA-256：`2babc330c38f3745b066ebe30d4a2288071a70ebed95e612a45b1f567810e061`
- 解压到仓库根 `run/electron-legacy/44.13.1-ia32/`（可用环境变量 `QINIAO_LEGACY_ELECTRON_DIST`
  指定其它解压目录）；运行时目录约 149MB，不进入 git。
- `scripts/build-classic.cjs` 打包前强制校验：`version = 44.13.1`、`electron.exe` 为 32 位 x86 PE、
  `electron.exe` 与 `winwrap.dll` 的 SHA-256（固定 v44.13.1 值）；同目录有上游 zip 时也校验 zip 的 SHA-256。
  任一不符即中止构建。
- 许可证：Electron Legacy 为 **BSD 3-Clause**，全文见 `licenses/Electron-Legacy-LICENSE.md`，
  来源/版本/哈希声明见 `licenses/Electron-Legacy-NOTICE.md`；两份文件会打入安装包/便携包的
  `licenses/` 与 `resources/licenses/`，与运行时自带的 `LICENSE.electron.txt`、`LICENSES.chromium.html` 并列。

### 构建

```powershell
cd L:\QiNiao\release\windows
node scripts/build-classic.cjs                # portable + nsis
node scripts/build-classic.cjs --target portable
node scripts/build-classic.cjs --target nsis
```

- 等价 npm 入口：`npm.cmd run dist:classic` / `dist:classic:portable` / `dist:classic:nsis`；
  它们**不会**触发 x64 的 `predist`（site-assets 刷新由发布流程单独执行）。
- 开发模式（legacy runtime 直接跑源码）：
  `$env:QINIAO_EDITION='classic'; & '..\..\run\electron-legacy\44.13.1-ia32\electron.exe' .`
  打包版不需要环境变量，`app.asar` 内 package.json 的 `edition=classic` 生效。
- 标准版 `npm.cmd run dist` / `dist:nsis` 的 x64 target、appId、productName 和产物名保持不变。

### 验证记录与限制

- 当前验证机为 Windows 10 x64（WOW64）运行 legacy ia32 运行时；**没有真实 Windows XP SP3 / Windows 7 32 位虚拟机**。
- 打包版 smoke（`dist-classic/win-ia32-unpacked/栖鸟 经典版.exe --smoke-test`，Start-Process 重定向日志）连续 2 次 `ok=true`；
  安装到本机后的 exe 再跑 1 次同样 `ok=true`。identity 为 `栖鸟 经典版` / `classic` /
  `com.qiniao.ephemeral.desktop.classic` / `windows`（edition=classic） / `%APPDATA%\栖鸟 经典版` / `arch=ia32` /
  `electron=44.13.1` / `packaged=true`。经典版用户数据是全新未登录目录，页面会落到 `/auth`，未登录时的 smoke 不会触发 Toast
  （`notification=null`）；Toast 链路未在经典版登录态下复验（legacy runtime 的 Win10 Toast 已在先前标准用户数据 smoke 中通过）。
- 安装器：静默安装（`setup.exe /S /currentuser /D=<目录>`）与静默卸载已验证；安装目录含 `licenses/` 与
  `resources/licenses/`；经典版快捷方式创建/清理正常，同机 x64 的 `栖鸟.lnk`、`卸载栖鸟.lnk`、桌面快捷方式哈希保持不变。
  完成页文案已改用 `${PRODUCT_NAME}`（x64 仍为“在桌面创建栖鸟快捷方式”），未做交互式完成页点击验证。
- 未验证：XP SP3 / Win7 32 位实际启动、XP 上 `setAppUserModelId`/任务栏 overlay 跳过是否足够、托盘气球兜底显示、
  portable NSIS 自解压与安装器在 XP 上的兼容性，以及真实桌面的 HiDPI/图标观感。

## 验收结果（本机 Windows 10 19045 x64）

| # | 验收项 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 冷启动出现测速窗口，进度与当前最低实时更新 | 通过 | `run/smoke-splash.png` |
| 2 | 全部节点测完才进网页，无白屏/跳转错误 | 通过 | 日志 `probed=20/20`；`run/smoke-main.png` |
| 3 | 断网启动有可读错误并可重试，不崩溃 | 通过 | `run/smoke-error.png`；离线配置 3 个不可达节点 |
| 4 | 首次关闭三要素；不再询问后按记忆执行 | 通过 | `run/quit-dialog.png`；UIAutomation 勾选并退出；记忆为“退出”时关闭主窗口后进程干净退出，日志走完 `will-quit`，见 `run/close-quit-103/stdout.txt` |
| 5 | 托盘菜单三项可用；托盘退出干净结束 | 通过 | UIAutomation 点击「重新测速」触发第二轮；点击「退出」进程退出 |
| 6 | Toast 可弹出，点击唤起聚焦 | 通过 | `run/action-center.png`；`--test-notify-click` 日志 `Toast 点击 → 显示主窗口` |
| 7 | 测速阶段任务栏进度出现，结束后消失 | 通过 | `run/taskbar-progress.png`；进入网页后清除 |
| 8 | 单个 exe，带正确图标，双击可独立运行 | 通过 | `dist/qiniao-1.0.4-portable.exe` 免安装直接运行；`qiniao-1.0.4-setup.exe` 单文件安装；图标提取 `run/portable-icon.png`、`run/setup-icon.png`；打包版 smoke `run/portable-smoke-104/smoke-result.json` 为 `ok=true`（注入桥含 `siteUpdateWatcher` / `clientUpdate`） |
| 9 | 桥页在独立窗口打开，主窗口不离开 `/chat`；桥页带 `beforeunload` 也能正确关闭 | 通过 | `run/bridge-window.png`；`run/bridge-smoke.json` 中 `separate=true`、`didClose=true`、`count=0`；打包版 `run/bridge-103/bridge-smoke.json` 同样通过 |
| 10 | 安装向导：许可协议、安装路径、可选桌面快捷方式、卸载器 | 通过 | `run/installer-welcome-crop.png`（许可页）；`run/installer-mode-crop.png`（安装范围）；`run/installer-path-crop.png`（改路径）；`run/installer-finish-crop.png`（“在桌面创建栖鸟快捷方式”复选框）；静默安装/卸载与快捷方式清理已验证 |
| 11 | 托盘图标使用高对比资源且能加载 | 通过 | 新增 `assets/tray.png`（32×32 透明、亮绿底白叶子）；`run/tray-icon.json` 记录 `empty=false`；打包安装目录含 `resources/assets/tray.png`；托盘优先加载 PNG，失败回退 `.ico`；`run/tray-128.png` 为放大预览 |
| 12 | 服务运行中再次双击 exe 唤醒已有实例，不报错 | 通过 | 第二次启动立即退出，主实例日志出现 `第二实例启动，唤醒已有实例` 和 `显示主窗口`，第二实例 stderr 为空；`run/single-103/result.json` |
| 13 | 关闭主窗口后不再残留后台进程 | 通过 | 打包版 1.0.3 关闭主窗口后 `exited=True`，日志出现 `before-quit` → `will-quit`；修复前同一操作会停在 `window-all-closed`，无 `will-quit`；证据 `run/close-quit-103/result.json`、`run/close-quit-103/stdout.txt` |

补充验证：

- `npm.cmd test`：24/24 通过
- 打包版（portable `qiniao-1.0.4-portable.exe --smoke-test`）：页面标题 `栖鸟 · Ephemeral`，注入桥 `webSocket/title/titleObserver/siteUpdateWatcher/clientUpdate` 均 true，Toast `shown:true`；结果 `run/portable-smoke-104/smoke-result.json`
- 打包版桥窗口自测：`--test-bridge-window`，结果 `run/bridge-103/bridge-smoke.json` 为 `ok=true`
- 本地 CONNECT 代理真实链路：`HTTP/1.1 200 Connection Established` → TLS 握手成功 → 站点 `HEAD /` 返回 `200 OK`
- `run/smoke-result.json` 中 `bridgeFeatures.webSocket=true`，证明注入钩子赶在站点 WebSocket 之前

## v91 未读角标（1.0.11 已打包）

- 数据源不新增服务端依赖：仍由注入脚本读 `document.title` 的 `(N)` / `(99+)`，主进程通过既有 `qiniao:unread` 通道接收。
- Windows 新增主窗口任务栏红点 overlay、托盘红点图标与 tooltip 保留；主窗口重建会自动补 overlay，API/资源异常只记日志。
- `npm.cmd test`：71/71 通过（含新增 `test/tray.test.js`、`test/unread-badge.test.js` 与图标资产 `--check`）。
- Windows 本机 Electron API 级检查通过（结果写 `run/unread-electron-check.json`，该目录不随仓库提交）：三张 PNG 都能被 `nativeImage` 读入；`BrowserWindow.setOverlayIcon` 显示/清除均不抛错；`TrayController` 未读 7→0 时在红点图标与普通图标之间切换；`UnreadBadgeController` 无 `lastError`。
- 1.0.11 打包（2026-12-25，本机 Windows 10 x64）：直接运行 `electron-builder --win portable --x64` 与 `--win nsis --x64`（未走会重新执行 `prepare-client-assets` 的 `predist` 钩子）；NSIS 首次下载资源超时，配置 npmmirror 镜像后重试成功。旧 1.0.9 的 portable/setup 保留未覆盖。
- 产物自检：两个 exe 的 `resources/app.asar` 中 `package.json` 版本为 `1.0.11`，含 `src/main/unreadBadge.js` / `tray.js`，注入版本为 `1.0.11-windows`；`resources/assets` 含 `tray-unread.png`、`overlay-unread.png`，`site-assets` 为 179 个文件。
- **未验证点**：任务栏 overlay 与托盘红点在真实 Windows 10/11 任务栏上的最终视觉效果（通知区域折叠、DPI 缩放、专注助手）尚未人工确认，需在打包版实机运行后确认。

## v94 任务栏身份与 Windows 1.0.12（1.0.12 已打包）

- 根因与修复见上文「任务栏图标与右键名称（1.0.12）」。新增 `src/main/taskbarIdentity.js` 与 `test/taskbar-identity.test.js`（快捷方式冲突判定、隔离、重启命令、AppDetails、启动接线）。
- `npm.cmd test`：110/110 通过（2026-12-26，含新增 11 项任务栏身份测试）。
- 隔离验证（`run/taskbar-check/SUMMARY.md`）：测试 AUMID 在无同 AUMID 快捷方式时右键标题为 `Electron`；同一窗口调用 `setAppDetails()` 后立即变为 `栖鸟`，任务栏图标切换为指定的 `icon.ico`，无需重启窗口或 Explorer。写入同 AUMID 的 `Electron.lnk` 后 `Get-StartApps` 变为 `Electron`，删除后约 4 秒恢复，同样无需 `SHChangeNotify`。
- 真实 AUMID 端到端（2026-12-25）：把旧 `Electron.lnk` 放回开始菜单并重启 Explorer 后 `Get-StartApps` 显示 `Electron`；启动新构建后日志出现 `已隔离冲突的任务栏快捷方式`，`Get-StartApps` 立即变回 `栖鸟`，旧快捷方式被移入 `%APPDATA%\栖鸟\taskbar-identity-quarantine\`。真实进程的任务栏右键菜单未再做截图验证，以同一套 `setAppDetails` 的隔离 harness 证据 + `Get-StartApps` 结果作为验收依据。
- 1.0.12 打包（2026-12-26，本机 Windows 10 x64）：直接运行 `electron-builder --win portable --x64 --publish never`、`--win nsis --x64 --publish never`；经典版 `node scripts/build-classic.cjs`。未触发会刷新三端内嵌资源的 `predist` 钩子。
- 产物：portable `112,028,234` B（`BB54EEA9E765BAC61206DC11CB9073301A6B70E1C5CB912816992CC0AFE3E069`）；setup `123,480,271` B（`9A777819974E9E9B2A7C0B45FF3128B913BE2338C1573F3833BC1846F7719CD1`）；经典版 portable `105,760,502` B（`C301217560C460AD566707E8CB603CCB44E6DAF726D5F04C75D9CAC503C12803`）；setup `116,005,758` B（`2E3D233B676AC554B13384AFE29842CEE2698132E0874E507E715AE8064DCAAE`）。两者 `app.asar` 均含 `taskbarIdentity.js`、版本 `1.0.12`，注入版本 `1.0.12-windows`；经典版 `edition=classic`。

## 已知限制

- portable 单文件每次启动都要自解压 250MB 解包目录；在本机 Windows Defender 开启时实测约 30s。日常使用建议装 `qiniao-1.0.12-setup.exe`，安装后启动约 4.4s。
- NSIS 安装向导会在“所选安装目录”下追加 `qiniao-desktop` 子目录，这是 electron-builder assisted installer 的标准行为；例如填 `D:\Apps\QiNiao`，程序实际在 `D:\Apps\QiNiao\qiniao-desktop`。
- 桥接页的“关闭/刷新确认”由主进程原生对话框接管，不再显示浏览器的通用离开提示；点“继续”才真正关闭或刷新。
- 本机开启了 Windows「专注助手」，Toast 横幅可能被系统抑制，但通知仍进入操作中心；这是系统通知设置，不是应用未发送。可在系统「通知和操作」中关闭专注助手查看横幅。
- Windows 10/11 可能把新托盘图标放进任务栏的 `^` 溢出区；如果通知区域没有「栖鸟」，点 `^` 找到后拖到任务栏，并在“选择哪些图标显示在任务栏上”中打开。`1.0.2` 起已把图标换成亮绿底白色叶子，避免旧深色图标在深色任务栏上不可见。
- portable 单文件没有开始菜单快捷方式；需要完整快捷方式/卸载入口时用 setup 安装包。
- 站点 `/chat` 未登录时会由前端路由重定向到 `/auth`；这是站点行为。登录后回到聊天页。
- 只在启动和托盘「重新测速」时测速，没有后台定时复测；避免在用户聊天时自动切换节点打断长连接。
- 代理只接管本应用 `persist:qiniao` Session；系统其它程序不受影响。