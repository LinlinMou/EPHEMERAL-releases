# 栖鸟桥 · 桌面端共享源码（Windows / Linux）

Electron 桌面桥客户端源码，Windows 与 Linux 产物共用这一份代码。只做 **OneBot 转接**：
支持 **反向**（本机拨 AstrBot 等反向 WS 服务端）与 **正向**（本机监听端口，等 MaiBot 等客户端连入），
普通帧透明透传；仅在 peer→平台方向把 OneBot 消息/文件上传动作中的本机媒体路径直接读取并转成 base64。平台→peer 的事件和动作结果保持原样；文件数据只读一次、转发 action 串行且带排队字节/帧数上限。
桥端不维护路径授权目录清单；读取行为使用当前 Windows/Linux 用户权限，由接入方的管理方式负责信任边界。单文件与单动作媒体上限均为 100 MiB；不记录原始路径或帧内容。
**不含聊天、测速**（聊天属于 `release/windows/` 的栖鸟桌面端）。

- 契约：`docs/bridge-client.md` §3（中继）、§4（上报）、§7.1（桌面 UI）、§8（构建产物）、§11（v1.1 增量）；
  v1.4.6 修复 Windows exe 内嵌图标与任务栏身份：打包阶段用 rcedit 写入 `assets/icon.ico` 与 QiNiao 版本元数据，主窗口显式调用 `BrowserWindow.setAppDetails()`；
  v1.4.5 修复发布包缺少 ws 运行依赖、直连面板展开、前向监听配置和本机路径读取策略；桥端直接读取接入方路径并转发
- 版本：`1.4.6`；Electron `45.6.1`；electron-builder `26.18.0`
- Windows 产物说明：`../windows-bridge/README.md`
- Linux 产物说明：`../linux-bridge/README.md`

---

## 目录结构

```
release/bridge-desktop/
├── package.json              # 应用元数据、依赖（ws）、electron-builder 配置（artifactName 用 ${version}）
├── assets/
│   ├── icon.ico/tray.png/logo.png
│   ├── cf-nodes.txt          # CF 优选候选 IP（来自 release/windows/assets）
│   └── config.json           # CF 探测/换节点参数（probe/policy/nodesFile）
├── build/installer.nsh       # NSIS 安装/卸载写 HKCU\Software\Classes\qiniao-bridge
├── src/
│   ├── main/
│   │   ├── index.js          # 生命周期、单实例、深链、托盘、IPC、上报编排、smoke 驱动
│   │   ├── store.js          # 偏好（方向/对端/加速/跳过更新版本）+ safeStorage 加密 token
│   │   ├── protocolRegistry.js
│   │   ├── taskbarIdentity.js # Windows 任务栏 AppDetails 身份（名称/图标/重启命令）+ 单测
│   │   ├── uninstall.js      # 安装类型识别 / 卸载计划（纯函数）/ cmd·sh 清理脚本
│   │   ├── update.js         # 自动更新纯函数：版本/links 清洗/sha256·size 校验/下载/dialog 文案
│   │   ├── updater.js        # 自动更新编排：5s 首检 + 6h 轮询/dialog/进度/Windows·Linux 安装
│   │   ├── tray.js           # 托盘菜单 / tooltip（反向=AstrBot，正向=对端）
│   │   ├── autostart.js
│   │   ├── reporter.js       # 5s / 变化即上报；https.Agent + lookup 走 CF 优选
│   │   ├── httpClient.js     # 极简 JSON POST（支持自定义 lookup/agent）
│   │   ├── accel/            # 移植自 release/windows/src/main/accel
│   │   │   ├── cfNodes.js    # 节点表解析 / 轮转
│   │   │   ├── nodeProbe.js  # TCP + TLS(证书/SNI) + HTTPS HEAD 分层探测
│   │   │   ├── nodeScanner.js# 并发测速 + 抖动采样 + 排名
│   │   │   ├── nodePolicy.js # 稳定优先的换节点策略
│   │   │   └── accelerator.js# 适用于 wss 公网域名；lookup/agent、失败回退
│   │   ├── fakeServices.js   # --smoke 假 AstrBot / 假 MaiBot / 假平台（临时端口）
│   │   └── smoke.js          # --smoke 编排：reverse + forward 两套断言
│   ├── preload/main-preload.js
│   ├── renderer/             # 方向切换 / 字段 / 链路卡 / 计数器 / 日志（原生 JS 深色 UI）
│   └── shared/               # 纯模块（不依赖 Electron，可直接 node --test）
│       ├── protocol.js       # 深链解析（含 mode）/ 配对码 / base 校验 / 网关 URL 推导
│       ├── backoff.js
│       ├── linkState.js      # idle/connecting/listening/open/retrying/blocked/revoked
│       ├── relay.js          # 反向 RelayLeg + 正向 ForwardLeg + 双向路由/计数
│       └── report.js         # §4.1 + §11.3 payload（mode/target/peer）+ 日志环形 200
├── test/                     # node --test（117 用例：115 passed / 2 skipped，含 update/updater 与任务栏身份单测）
└── scripts/verify-packaged.js# 打包产物端到端验证（深链/单实例/注册表/上报）
```

## 开发

```powershell
npm install ws --no-audit --no-fund   # electron/electron-builder 从 release/windows/node_modules 复制

npm start                 # 直接运行（开发模式不注册协议，除非 QINIAO_BRIDGE_REGISTER_DEV=1）
npm test                  # node --test test/*.test.js
npm run smoke             # 假 AstrBot + 假 MaiBot + 假平台，reverse + forward 全流程，截图到工作区 run/
```

自测隔离：

- `--smoke` 把 userData 指到 `run/bridge-smoke-userdata/`；
- `QINIAO_BRIDGE_USER_DATA=<dir>` 可把普通运行的 userData（含单实例锁）指到临时目录，
  便于在真实客户端运行时做打包产物端到端验证；
- 假服务全部监听 `127.0.0.1` 临时端口（不使用 3100 / 8780 / 6199）。

## 打包

Windows 使用 prepackaged 流程：先由 `build-bridge-package.mjs` 生成 `app.asar`、复制运行时并写入
rcedit 图标/版本资源，再由 electron-builder 以 `--prepackaged` 打包（`signAndEditExecutable=false`，
不会再次编辑 exe）：

```powershell
$env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
$env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'

npm.cmd run dist:win      # → ../windows-bridge/dist-v1.4.6（portable + nsis）

# 等价步骤：
# node ../scripts/build-bridge-package.mjs win 1.4.6
# node node_modules/electron-builder/cli.js --prepackaged ../windows-bridge/dist-v1.4.6/win-unpacked `
#   --win portable nsis --x64 --config.directories.output=../windows-bridge/dist-v1.4.6 `
#   --config.win.signAndEditExecutable=false --config.win.signExecutable=false
```

Linux（`dist:linux`）：

```powershell
node ../scripts/build-bridge-package.mjs linux 1.4.6
node node_modules/electron-builder/cli.js --prepackaged ../linux-bridge/dist-v1.4.6/linux-unpacked `
  --linux tar.gz --x64 --config.directories.output=../linux-bridge/dist-v1.4.6
```

- 不要跳过 `build-bridge-package.mjs` 直接对源码目录执行 electron-builder 的 `--win`，
  否则 exe 会使用 Electron 默认原子图标与 GitHub 元数据。
- GitHub 工具链下载超时时使用上面的 npmmirror 镜像环境变量（本机已验证）。

## 自动更新（1.4.5）

- 启动约 **5 秒**后请求一次 `GET {base}/api/site/bridge`，之后每 **6 小时**一次（定时器 `unref`，不阻止退出）。
  `base` 优先取已配对平台地址（`store.getPairing()?.base`），未配对回退 `https://qiniao.us.ci`。
- 请求复用 CF 加速：加速已生效时把 `Accelerator.getAgent()/getLookup()` 传给 https 请求，
  与上报、平台连接走同一个优选 IP；TLS/SNI/证书仍按域名校验。
- 只接受 `http(s)` URL；按平台匹配 `links[]`，取同平台版本最高的一条。
  管理员没填 `version` → 不提示；`version` 不高于当前版本 → 静默。
- 原生弹窗「发现新版本」：正文当前版本 → 新版本、安装包大小、`note`；
  按钮「更新 / 取消 / 跳过本次更新」：
  - **取消**：只在本次进程会话内隐藏该版本；
  - **跳过本次更新**：`store.setSkipUpdateVersion()` 持久化，同版本不再提示。
- 下载写入系统临时目录，显示窗口任务栏进度（`BrowserWindow.setProgressBar`）；
  `sha256` 存在时逐字节校验，`size` 存在时核对字节数；校验失败删除临时文件并弹错误框。
- **Windows**：`.exe` 校验后 `spawn(installer, ['/S'], { detached:true, stdio:'ignore', windowsHide:true })`
  静默安装，随后当前进程退出（安装器负责替换文件并重新启动）。
- **Linux**：
  - `.deb`：下载校验后交给 `xdg-open`（系统安装器），提示完成后重新打开；
  - `.tar.gz`：解压到临时目录，退出后由 detached `/bin/sh` 等待本进程 PID 结束、
    `cp -a` 覆盖当前安装目录并 `nohup` 重启；目录不可写 / 不是安全安装目录 /
    解压后找不到入口时，退化为 `shell.showItemInFolder` + 手动解压提示；
  - 目录安全判断复用 `uninstall.js` 的 `isLinuxAppDirSafe()`（拒绝家目录、Downloads、Desktop、盘根等）。
- 检查失败只写日志（不打扰）；下载 / 校验 / 安装失败均 `addLog('error', …)` + 原生可读弹窗，绝不静默。
- 开发模式（`app.isPackaged === false`）与 `--smoke` 不检查更新，避免覆盖源码目录或访问真实站点。

## 关键实现约定

- **token**：`safeStorage.encryptString` 写 `bridge-token.bin`；不写日志、不回传渲染进程。
  对端 token（正向）保存在偏好文件，只在本地使用。
- **方向**：`mode=reverse|forward`；深链 `&mode=` 只在首次配对采用；已配对可在 UI 切换并重连。
  正向默认监听 `127.0.0.1:8781`，`all` 必须设置 peer token；同一时间只保留 1 条对端连接（新连接替换旧连接）。
- **上报**：状态变化 150ms 去抖后立即上报，否则每 5s；`logs` 只带上次成功上报后的新日志
  （单次 ≤40 条、`msg` ≤200 字）；新增 `mode` / `target` / `peer{remote,self_id}`。
- **中继**：binary 丢弃；完整文本帧上限 144 MiB；队列有界且有背压丢帧计数；
  WS ping 30s、10s 无 pong 主动重连；平台腿 1s→30s 退避；正向监听失败同样退避重试。
- **本机媒体路径上传**：仅 peer→平台的 OneBot 动作帧转换；按接入方提供的 peer 本机路径直接读取并转换。普通结构化段、CQ 码和转发节点均支持，单文件与单动作原始字节各限 100 MiB；读取失败回带 echo 的 OneBot 失败帧。平台→peer 帧不会改写。
  `upload_group_file` / `send_online_file` 转为普通群/私聊文件消息（不是平台文件库上传）；文件搜索、目录等平台原生文件库动作仍未适配。
- **状态机**：`idle/connecting/listening/open/retrying/blocked/revoked`；平台 4410 → blocked，
  4401 → revoked（主进程清 token 回配对页）。
- **CF 加速**：只对 `wss://` 公网域名生效，`ws://` / 回环 / IP 直连跳过；通过 ws `lookup` 与
  上报 `https.Agent.lookup` 指向优选 IP，TLS/SNI/证书仍按原域名校验；无节点或连续失败回退系统 DNS。
- **单实例**：第二实例把 `qiniao-bridge://` 参数交给首实例后退出；首实例唤醒窗口并配对。
- **关闭行为**：`close.behavior = ask|tray|quit`（默认 ask）；旧 `close.ask=false` 自动迁移为 `tray`。
  ask 的弹窗勾选「不再询问」会持久化本次选择；设置面板与托盘 radio 双向同步。
- **卸载**：`uninstall.js` 只做纯计划（targets/detail/commands）与脚本文本；执行在主进程：
  尽力 `POST /api/bridge/agent/unpair` → 写临时脚本 → detached spawn（cmd/sh，等待本进程退出）→ quit。
  撤销配对同样先调该接口，404/网络失败只 warn。
- **版本**：`1.4.6`（修复 Windows exe 内嵌图标与任务栏身份；沿用 1.4.5 的 ws 依赖与直连/媒体路径修复）。
- **任务栏身份**：窗口创建后、`show` 前调用 `BrowserWindow.setAppDetails()`（AUMID / 名称 / 图标 / 重启命令）；
  exe 内嵌图标与 QiNiao 版本资源由 `build-bridge-package.mjs` 的 rcedit 步骤写入；失败仅告警、不阻断启动。
- **自动更新**：`update.js` 纯函数（版本比较 / links 清洗 / sha256·size 校验 / 下载 /
  dialog 文案 / Linux 替换脚本）可单测；`updater.js` 负责 Electron 弹窗、进度与安装编排。
- **深链版本**：只认 `v=1`，其它版本提示升级。