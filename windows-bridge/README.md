# 栖鸟桥 · Windows 客户端 v1.4.6

独立于「栖鸟聊天客户端」的 **OneBot 转接桥**：常驻托盘，把本机 OneBot 对端与栖鸟平台的
OneBot 网关（`wss://…/onebot/v11/ws/{botId}`）用纯文本帧双向透传，并按契约
`docs/bridge-client.md` §3 / §4 / §11 把方向、链路状态、对端信息和日志上报到平台。

v1.1.0 新增：**正向 / 反向双方向**、**深链方向预选**、**上报扩展（mode/target/peer）**、
**内置 Cloudflare 优选加速**。

v1.2.0 新增：**关闭按钮行为可设置**（每次询问 / 隐藏到托盘 / 退出栖鸟桥）、
**应用内卸载**、撤销配对 / 卸载时通知服务端立即删除设备记录。

v1.3.0 新增：**站点自动更新**——启动约 5 秒后检查 `GET {base}/api/site/bridge`，之后每 6 小时一次；
弹窗「更新 / 取消 / 跳过本次更新」（取消仅本次会话、跳过持久化版本）；
下载后校验 `sha256` / `size`，Windows 以 `/S` 静默运行安装器并退出，由安装器完成替换与重启。

v1.3.1 修复：状态上报覆盖 DNS 到响应读取的总时限，响应提前中断会释放请求；重新配对后忽略旧 token 的迟到响应。

v1.4.5 修复：打包归档完整包含 `ws@8.18.3`，避免启动时主进程报 `Cannot find module 'ws'`；修复直连配置面板展开、前向监听配置，并按接入方提供的 peer 本机路径直接读取文件。

v1.4.6 修复：任务栏与 exe 内嵌图标统一为栖鸟叶子图标——打包阶段用 rcedit 写入 `assets/icon.ico` 并补齐 `QiNiao` 版本元数据，主窗口在 show 前显式调用 `BrowserWindow.setAppDetails()`（AUMID / 名称 / 图标 / 重启命令）；应用内版本号同步为 `1.4.6`。

- 平台：Windows 10 / 11 x64
- 版本：`1.4.6`
- Release：https://github.com/LinlinMou/EPHEMERAL-releases/releases/tag/bridge-windows-v1.4.6
- 共享源码：`../bridge-desktop/`（Windows / Linux 同一份代码，Electron 45.6.1 + electron-builder 26.18.0）
- 协议规范：`docs/bridge-client.md`（桌面端 §3 / §4 / §7.1 / §11）

---

## 1. 产物

目录：`release/windows-bridge/dist-v1.4.6/`

| 产物 | 大小（字节） | SHA-256 |
| --- | --- | --- |
| `qiniao-bridge-1.4.6-win-portable.exe` | 110,942,414 | `35b7841548df5cb15fa886ffb7ab79e5e8814e77f6908fdf38583e995607ba0e` |
| `qiniao-bridge-1.4.6-win-setup.exe` | 122,022,002 | `2205a5299f06bfc75b0150ebbe14eaf995ccacc7870027fcf930688d07b6fd7f` |

- 两个产物均**未做代码签名**：Windows SmartScreen 可能提示「未知发布者」，选择「更多信息 → 仍要运行」即可。
- 便携版：单文件，双击即用；首次运行把 `qiniao-bridge://` 协议写入
  `HKCU\Software\Classes\qiniao-bridge`（指向便携 exe 原始路径，而不是临时解压副本）。
- 安装版：NSIS 非静默安装，可改安装目录、创建开始菜单快捷方式；安装时写注册表，卸载时删除注册表键
  （`%APPDATA%\栖鸟桥` 下的本地数据保留）。

### v1.4.6 图标与任务栏修复验证

- `win-unpacked\栖鸟桥.exe` 与从 setup 安装包解包出的安装目录同名 exe，SHA-256 均为
  `09c1cf0d51c44e53204ca432cb508da35e77e5ad0612c29495a63a6bc2056b5b`（安装器落盘的就是同一字节）；
  两者版本资源一致：FileVersion `1.4.6`、ProductVersion `1.4.6.0`、ProductName `栖鸟桥`、
  CompanyName `QiNiao`、InternalName `栖鸟桥`、OriginalFilename `栖鸟桥.exe`、
  LegalCopyright `Copyright © 2026 QiNiao`。
- 用 `System.Drawing.Icon.ExtractAssociatedIcon` 分别提取 win-unpacked exe、setup 解包 exe、portable exe
  与 setup exe 自带图标，均为栖鸟叶子图标（非 Electron 原子图标）。预览与基线保存在 `run/bridge-fix/`：
  `win-unpacked-1.4.6-exe-icon.png`、`installer-extracted-exe-icon.png`、
  `portable-1.4.6-exe-icon.png`、`setup-1.4.6-exe-icon.png`；
  叶子 256px 参考 `reference-icon-wpf.png`，1.4.5 原子图标基线 `baseline-1.4.5-exe-icon.png`，
  前后对比 `icon-before-after.png`。
- 主窗口创建后、`show` 前调用 `BrowserWindow.setAppDetails()`：`appId=com.qiniao.ephemeral.bridge`、
  `relaunchDisplayName=栖鸟桥`、`relaunchCommand=<当前 exe>`（便携版取 `PORTABLE_EXECUTABLE_FILE`，
  开发模式为 `electron.exe` + 应用目录）、`appIconPath=resources/assets/icon.ico`、`appIconIndex=0`。
  纯函数与窗口调用封装在 `bridge-desktop/src/main/taskbarIdentity.js`，有 node:test 单测；
  平台不符/窗口无效时不调用，异常只告警不阻断启动。
- 用 `QINIAO_BRIDGE_RUN=run/bridge-fix/smoke-1.4.6` 隔离运行 `win-unpacked\栖鸟桥.exe --smoke`：
  退出码 `0`，`SMOKE_RESULT.ok=true`，reverse + forward 全部检查通过；截图、stdout/stderr 与结果
  位于 `run/bridge-fix/smoke-1.4.6/`。该次运行未注册协议，也未写入真实 `%APPDATA%\栖鸟桥`。

校验：

```powershell
Get-FileHash .\qiniao-bridge-1.4.6-win-portable.exe -Algorithm SHA256
# 35B7841548DF5CB15FA886FFB7AB79E5E8814E77F6908FDF38583E995607BA0E
Get-FileHash .\qiniao-bridge-1.4.6-win-setup.exe   -Algorithm SHA256
# 2205A5299F06BFC75B0150EBBE14EAF995CCACC7870027FCF930688D07B6FD7F
```

---

## 2. 重新构建

在 `release/bridge-desktop/` 下执行（PowerShell 执行策略禁止 `.ps1` 时用 `npm.cmd`，或直接调用 node）：

```powershell
# 本机访问 GitHub Releases 下载工具链超时，使用 npmmirror 镜像（已验证可用）
$env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
$env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'

npm.cmd run dist:win

# 等价于下面两步：
# 1) node ../scripts/build-bridge-package.mjs win 1.4.6
# 2) node node_modules/electron-builder/cli.js --prepackaged ../windows-bridge/dist-v1.4.6/win-unpacked `
#      --win portable nsis --x64 --config.directories.output=../windows-bridge/dist-v1.4.6 `
#      --config.win.signAndEditExecutable=false --config.win.signExecutable=false
```

- `build-bridge-package.mjs` 负责：生成 `app.asar`、复制 Electron 运行时并重命名为 `栖鸟桥.exe`、
  复制 `assets/` 资源，然后在 ASCII 临时目录用 rcedit 写入 `--set-icon assets/icon.ico` 和
  `FileVersion` / `ProductVersion` / `ProductName` / `FileDescription` / `CompanyName` /
  `LegalCopyright` / `InternalName` / `OriginalFilename` 等版本资源。
- electron-builder 以 `--prepackaged` + `--config.win.signAndEditExecutable=false` 打包，
  **不会再次编辑 exe**；因此不能跳过 `build-bridge-package.mjs` 直接对源码目录执行 `--win`，
  否则 exe 会退回 Electron 默认原子图标与 GitHub 元数据。
- `node_modules` 由 `release/windows/node_modules` 复制而来，额外运行时依赖只有 `ws@8.18.3`。
- 产物命名由 `package.json` 的 `portable.artifactName` / `nsis.artifactName` 固定（`${version}` 取自 package.json 的 1.4.6）。

---

## 3. 使用说明

### 3.1 方向（契约 §11.1）

| 方向 | 含义 | 对端 | 本端行为 |
| --- | --- | --- | --- |
| `反向`（默认） | 本机作为 WS 客户端拨出 | AstrBot 等反向 WS 服务端，默认 `ws://127.0.0.1:8780/ws` | 拨出，握手头 `X-Self-ID` / `X-Client-Role: Universal` |
| `正向` | 本机监听端口，等对端连入 | MaiBot 等 OneBot 实现 | 监听（默认 `127.0.0.1:8781`，端口可改）；同一时间只保留 1 条对端连接 |

- 未配对：卡片顶部直接选方向，再走深链自动配对或手动输码；方向随首次配对保存。
- 已配对：点对端链路卡右上角「✎」打开编辑面板，可切换方向、修改上游地址 / 监听地址+端口 /
  对端 token，点「应用并重连」生效。
- 深链可带 `&mode=reverse|forward` 预选方向：
  `qiniao-bridge://pair?code=…&base=…&bot=…&mode=forward&v=1`
  （仅在首次配对时采用，之后以本地设置为准）。
- **正向监听安全规则**：默认只监听 `127.0.0.1`；选「全部网卡（0.0.0.0）」时**必须**设置对端 token。
  对端可用 `Authorization: Bearer <token>` 或 `?access_token=<token>` 连接，校验失败回 `401`。
- 对端断开后继续监听，可重复连入；新连接替换旧连接（旧连接关闭码 4410）。
- 两种方向共用同一套中继规则：纯文本透传、binary 丢弃、单帧 144 MiB 上限、
  对端 `bufferedAmount` >144 MiB 丢帧；peer→平台的 OneBot 本地文件按接入方提供的 peer 路径直接转 base64，桥端不维护路径授权目录，平台→peer 不改写；平台腿 1s→30s 指数退避。

### 3.2 配对

1. **深链自动配对**：桥页面点「在本机打开桥客户端」→ 拉起客户端并自动兑换配对码。
2. **手动输入**：复制 12 位配对码（`XXXX-XXXX-XXXX`）粘贴到输入框（自动分组、回车提交），
   必要时修改「平台地址」。

配对成功后本地保存 `base / botId / agent_id / gateway_url / 方向 / 对端配置`；
agent token 用系统 **DPAPI（Electron `safeStorage`）** 加密存为 `%APPDATA%\栖鸟桥\bridge-token.bin`。
「撤销配对」只清除本地配对信息与 token；平台侧设备记录在桥页面删除。

### 3.3 运行界面（720×560，可缩放，最小 560×480）

- 未配对：方向选择 + 配对码输入 + 方向对应字段 + 「如何获取配对码」+ 版本号。
- 已配对：
  - 顶部两张链路卡：平台（状态点 / 网关地址 / 远端 IP / CF 加速状态）、对端（反向=AstrBot 地址，
    正向=监听地址、对端 remote / self_id）；
  - 计数器 4 格：收帧 / 发帧 / 收字节 / 发字节（`Intl.NumberFormat`）；
  - 日志控制台：等宽字体、级别色、自动滚底、最多 200 行、可一键复制；
  - 底部：重新连接 / 撤销配对（二次确认）/ CF 加速开关 / 开机自启开关 / 隐藏到托盘。

### 3.4 状态上报（契约 §4.1 + §11.3）

状态变化立即上报，否则每 5 秒一次。v1.1 上报体新增：

```json
{
  "mode": "reverse|forward",
  "target": "ws://127.0.0.1:8780/ws | 127.0.0.1:8781",
  "peer": { "remote": "172.20.0.1", "self_id": "123456" },
  "links": { "platform": { … }, "astrbot": { … } }
}
```

`peer` 仅在正向有对端连入时出现；`links.astrbot` 保留为「对端腿」兼容字段
（正向监听中报 `connecting`，页面按「等待对端连入」展示）。

### 3.5 Cloudflare 优选加速（契约 §11.5）

- 仅对 `wss://` 平台域名生效；`ws://`、`127.0.0.1`/`localhost`/IP 直连自动跳过（状态显示「系统 DNS」）。
- 做法：用 `assets/cf-nodes.txt` 里的 Cloudflare 边缘 IP 做 TCP + TLS + HTTPS HEAD 分层探测，
  选 TTFB 最优节点；再通过 `ws` 的 `lookup` 选项与上报用 `https.Agent` 的 `lookup` 把平台域名解析到该 IP。
  **TLS/SNI/证书校验仍按原域名由 Node 完成**，不引入本地代理端口。
- 开关默认开启（界面底部「CF 加速」，设置持久化）；平台卡显示 `CF <节点 IP> · <TTFB>ms`。
- 无可用节点 / 连续 2 次连接失败 → 自动回退系统 DNS，并记一条日志；同一域名命中缓存不会每次重连都测速。
- 候选节点表与探测参数：`assets/cf-nodes.txt`、`assets/config.json`（随安装包一起分发）。

### 3.6 托盘、关闭与退出

- 左键单击 / 双击托盘图标：显示窗口。
- 托盘菜单：显示窗口 / 重新连接 / 开机自启（勾选）/ 退出栖鸟桥。
- 托盘 tooltip：`栖鸟桥 · 在线 · 平台✓ AstrBot✓`；正向未连对端时为
  `栖鸟桥 · 在线 · 平台✓ 等待对端连入`。
- 关闭窗口 = 隐藏到托盘并继续中继；首次关闭弹窗提示，可勾选「不再提示」。
- `Ctrl+Q` 或托盘「退出」才真正退出。

### 3.7 深链与单实例

- 协议：`qiniao-bridge`，仅接受 `qiniao-bridge://pair`。
- 客户端未运行：系统按注册表启动客户端并直接配对；已运行：第二实例把深链参数转交首实例后退出，
  首实例唤醒窗口并处理（单实例锁）。
- 校验协议注册：`reg query HKCU\Software\Classes\qiniao-bridge /s`

### 3.8 开机自启

`app.setLoginItemSettings({ openAtLogin, args: ['--hidden'] })`：登录后静默启动到托盘；
开关状态以系统实际状态为准。

---

## 4. 自测与验收

- 单元测试（`release/bridge-desktop`）：`node --test test/*.test.js` → **117 tests（115 passed / 2 skipped）**
  （深链 + mode、配对码、退避、状态机、上报（含 mode/target/peer）、URL 推导、双链中继、
  正向监听鉴权/替换/继续监听、CF 节点解析与选择、加速 lookup 映射/回退、关闭行为迁移与持久化、
  卸载计划/安全 guard/清理脚本，v1.3.0 自动更新纯函数/下载与 sha256·size 校验，
  以及任务栏 AppDetails 名称/图标/重启命令与非 Windows/无效窗口降级）。
- `--smoke`（本地假 AstrBot + 假 MaiBot + 假平台，全部临时端口）：
  - 反向：配对 → 双链 open → 双向透传 → 上报 → 断线重连；
  - 正向：切换方向 → 监听 → 无 token 401 → token 连入 → peer.remote/self_id → 双向透传 →
    上报 peer → 对端断开后继续监听 → 查询串 token 重连；
  - 截图：`run/bridge-smoke-reverse-unpaired.png`、`bridge-smoke-reverse-paired.png`、
    `bridge-smoke-forward-listening.png`、`bridge-smoke-forward-paired.png`。
- 1.4.6 产物验收：win-unpacked `--smoke` 隔离运行通过（`run/bridge-fix/smoke-1.4.6/`，`SMOKE_RESULT.ok=true`），
  exe 图标为栖鸟叶子、版本资源为 QiNiao / 1.4.6；从 setup 解包出的 exe 与 win-unpacked exe 哈希一致。详见 §1。
- 打包产物验收（直接跑 portable exe）：
  - `--smoke` 双方向全部通过，截图 `run/packaged-v11b/`；
  - `scripts/verify-packaged.js`：冷启动深链配对、token 加密落盘、上报（mode=reverse）、
    第二实例深链转发、单实例、注册表指向便携 exe —— 全部通过；
  - NSIS 静默安装 / 卸载：注册表写入与删除、安装版 `--smoke` 通过（v1.2.0 构建沿用同一配置）。

| 截图（反向 / 正向） |
| --- |
| ![反向](../../run/bridge-smoke-reverse-paired.png) |
| ![正向监听](../../run/bridge-smoke-forward-listening.png) |
| ![正向已连](../../run/bridge-smoke-forward-paired.png) |

---

## 4.5 设置与卸载（1.2.0 新增）

> 1.2.0 起客户端内置「设置」面板与应用内卸载；本目录 `dist-v1.4.6/` 已包含 1.4.6 产物（见 §1）。

### 关闭窗口时的行为

标题栏右上角新增齿轮按钮，点开「设置」：

| 选项 | 行为 |
| --- | --- |
| 每次询问（默认） | 点击关闭按钮弹窗，选择「隐藏到托盘」或「退出栖鸟桥」，可勾选「不再询问」记住本次选择 |
| 隐藏到托盘 | 点击关闭按钮直接隐藏，中继/上报继续运行 |
| 退出栖鸟桥 | 点击关闭按钮 = 退出程序（等同托盘菜单「退出」），中继停止 |

- 旧的「不再提示」配置会自动迁移：以前勾过「不再提示」= `隐藏到托盘`。
- 托盘右键菜单也有「关闭窗口时」子菜单（radio），与设置面板双向同步；点选立即保存并 toast。
- 设置面板还提供「打开数据目录」（`%APPDATA%\栖鸟桥`），底部显示版本与安装类型（安装版/便携版）。
- ESC、点遮罩或右上角 ✕ 关闭设置面板。

### 应用内卸载

「设置 → 卸载栖鸟桥」会弹原生确认框，列出将清理的项，并默认勾选「同时删除本地配置与配对信息」。
确认后客户端先尽力调用平台 `POST /api/bridge/agent/unpair`（5s 超时，失败只记日志，不阻塞），
再写入临时清理脚本（等本进程退出后执行），随后退出。

| 安装类型 | 程序文件处理 | 其它清理 |
| --- | --- | --- |
| 安装版（NSIS） | 调用安装目录下的 `Uninstall *.exe /S` 静默卸载 | 删 `HKCU\...\Run` 自启值、`HKCU\Software\Classes\qiniao-bridge` 协议注册；可选删 `%APPDATA%\栖鸟桥` |
| 便携版 | 删除便携 exe 本体（不删运行时的临时解压目录） | 同上（便携版运行时会写协议注册与自启项） |
| Linux tar.gz | 删除解压目录（安全 guard：目录里必须有 `resources/app.asar`，且不能是家目录/Downloads/Desktop/Documents/盘根；否则只删 exe、resources、locales、*.pak/*.so 等已知条目） | 删 `~/.config/autostart/qiniao-bridge.desktop`、`~/.local/share/applications/qiniao-bridge*.desktop`（若存在）；可选删 `~/.config/栖鸟桥` |

- **不会删除**：桥页面/平台侧的其它设备记录、其它用户目录下的文件、系统级安装的程序文件（若安装到受保护目录，卸载程序可能请求 UAC）。
- 清理脚本失败（例如权限不足）时，程序文件可能残留，可在退出后手动删除；本地配置是否删除以复选框为准。
- Linux 解压版没有系统包管理器记录，卸载 = 删除解压目录，符合 tar.gz 分发预期。

---

## 4.6 自动更新（1.3.0 新增）

- 启动约 5 秒后检查一次 `GET {base}/api/site/bridge`（base 优先用已配对平台地址），之后每 6 小时一次；
  请求复用 CF 优选 Agent/lookup。未配对时使用默认站点 `https://qiniao.us.ci`。
- 只接受站点下发的 `http(s)` 链接；同平台多条取版本最高的一条；管理员没填 `version` 或版本不高于当前版本时静默。
- 弹窗「发现新版本」显示当前版本 → 新版本、安装包大小、`note`，按钮：
  - **更新**：下载到系统临时目录 → 校验 `sha256`（有则校验）/ `size`（有则核对）→ 以 `/S` 静默运行 `.exe`
    安装器并退出当前进程；安装器负责替换文件并重新启动。
  - **取消**：只在本次进程会话内隐藏该版本，下次启动仍会提示。
  - **跳过本次更新**：写入本地 `bridge-prefs.json` 的 `skipUpdateVersion`，同版本不再提示。
- 下载期间窗口任务栏显示进度；下载 / 校验 / 安装失败会写日志并弹原生错误提示，可稍后重试或手动安装。
- 开发模式与 `--smoke` 不检查更新；便携版/安装版行为一致（更新的是当前 exe 所在程序）。

---

## 5. 已知限制

- 客户端只做 OneBot 转接，**不含聊天、测速**；聊天请用 `release/windows/` 的栖鸟桌面端。
- 未签名，首次运行可能触发 SmartScreen。
- 便携版每次启动都会先解压到临时目录（约 20s 才能看到窗口），协议注册指向便携 exe 原始路径。
- CF 加速只对**走 Cloudflare 的 wss 域名**有意义；直连/非 CF 域名探测失败会自动回退系统 DNS，不影响使用。
- 正向默认端口 `8781`（避免与本机 AstrBot 常见的 8780 冲突），可在界面修改。
- 对端 token 保存在本地偏好文件（`%APPDATA%\栖鸟桥\bridge-prefs.json`），请勿在共享设备上使用弱 token。
- 自动更新需要站点 `site.bridge` 为 Windows 配置 `.exe` 链接并填写 `version`；安装包未签名时
  SmartScreen 仍可能拦截，属于已知限制。更新失败可在 `%TEMP%` 找到下载包手动安装。