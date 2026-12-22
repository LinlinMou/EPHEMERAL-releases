# 栖鸟桥 · Linux 客户端 v1.4.5

独立于「栖鸟聊天客户端」的 **OneBot 转接桥**：常驻托盘/后台，把本机 OneBot 对端与栖鸟平台的
OneBot 网关（`wss://…/onebot/v11/ws/{botId}`）用纯文本帧双向透传，并按契约
`docs/bridge-client.md` §3 / §4 / §11 上报方向、链路状态、对端信息与日志。

v1.1.0 新增：**正向 / 反向双方向**、**深链方向预选**、**上报扩展（mode/target/peer）**、
**内置 Cloudflare 优选加速**。

v1.2.0 新增：**关闭按钮行为可设置**、**应用内卸载**、撤销配对 / 卸载时通知服务端立即删除设备记录。

v1.3.0 新增：**站点自动更新**——启动约 5 秒后检查 `GET {base}/api/site/bridge`，之后每 6 小时一次；
弹窗「更新 / 取消 / 跳过本次更新」（取消仅本次会话、跳过持久化版本）；
`.deb` 交给系统安装器（xdg-open），`.tar.gz` 解压后退出并尽力覆盖当前目录重启，
权限不足时打开安装包所在目录并提示手动解压。

v1.3.1 修复：状态上报覆盖 DNS 到响应读取的总时限，响应提前中断会释放请求；重新配对后忽略旧 token 的迟到响应。

v1.4.5 修复：Linux 与 Windows 包均包含完整 `ws@8.18.3`，修复直连配置面板展开、前向监听配置，并按接入方提供的 peer 本机路径直接读取文件。

- 平台：Linux x64（Electron 45.6.1，glibc 桌面发行版）
- 版本：`1.4.5`
- 共享源码：`../bridge-desktop/`（与 Windows 同一份代码）
- 协议规范：`docs/bridge-client.md`（§3 / §4 / §7.1 / §11）

---

## 1. 产物

目录：`release/linux-bridge/dist-v1.4.5/`

| 产物 | 大小（字节） | SHA-256 |
| --- | --- | --- |
| `qiniao-bridge-1.4.5-linux-x64.tar.gz` | 124,389,419 | `ef201666f810e28560587c2ad22d014f36cf6eadc2877855cc2ec1fdede2f459` |

包内顶层目录：`qiniao-bridge-1.4.5-linux-x64/`（Electron 应用本体，含可执行文件、
`resources/app.asar`、`resources/assets/`，其中 `assets/cf-nodes.txt` 与 `assets/config.json`
是 CF 加速的候选节点与探测参数）。

校验：

```bash
sha256sum qiniao-bridge-1.4.5-linux-x64.tar.gz
# ef201666f810e28560587c2ad22d014f36cf6eadc2877855cc2ec1fdede2f459
```

---

## 2. 重新构建

在 `release/bridge-desktop/` 下执行：

```bash
# 网络受限时可用镜像（本仓库构建机实测 GitHub Releases 下载超时）
export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/

npm run dist:linux
```

本次产物在 **Windows 10 上交叉构建成功**，`--linux tar.gz` 目标本身可用，未使用 `--linux dir` + tar 兜底。

---

## 3. 运行

```bash
tar -xzf qiniao-bridge-1.3.1-linux-x64.tar.gz
cd qiniao-bridge-1.3.1-linux-x64
./qiniao-bridge
```

首次运行：

- 未配对：在卡片里选方向（反向【AstrBot】/ 正向【MaiBot】），再输入桥页面展示的配对码；
- 配对信息、方向、对端配置与 token 存 `~/.config/栖鸟桥/`（`bridge-prefs.json`、`bridge-token.bin`）；
- agent token 优先用 Electron `safeStorage`（Linux 下走 libsecret/密钥环）加密；若系统无可用密钥环，
  会退化为带 `plain:` 前缀的明文文件并在日志中警告（详见「已知限制」）。

### 方向用法

- **反向**（默认）：上游地址默认 `ws://127.0.0.1:8780/ws`，可在未配对卡片或已配对的对端编辑面板修改。
- **正向**：监听地址默认 `127.0.0.1`、端口默认 `8781`；选择「全部网卡」时必须设置对端 token。
  对端（MaiBot 等）用 `Authorization: Bearer <token>` 或 `?access_token=<token>` 连入，
  校验失败回 401；断开后继续监听，新连接替换旧连接（旧连接 4410）。

### 依赖

- x64 Linux + 常见桌面环境（X11/Wayland）；需要 Electron 的常规运行库：
  `libnss3`、`libatk1.0`、`libatk-bridge2.0`、`libcups2`、`libdrm2`、`libgtk-3`、`libgbm1`、
  `libasound2`、`libxkbcommon0` 等（Debian/Ubuntu 可安装 `libnss3 libgtk-3-0 libgbm1 libasound2`）。
- 以 root 运行或容器内运行时，Electron 沙箱需要额外的 `chrome-sandbox` SUID 权限；否则请用
  `./qiniao-bridge --no-sandbox` 启动（仅限受信任环境）。

### 托盘、自启、CF 加速

- 托盘：左键显示窗口；菜单「显示窗口 / 重新连接 / 开机自启 / 退出」；tooltip 显示双链状态
  （正向未连对端时显示「等待对端连入」）。托盘图标依赖桌面环境的 StatusNotifier/AppIndicator 支持
  （GNOME 需安装 AppIndicator 扩展）。
- 开机自启：写入 `~/.config/autostart/qiniao-bridge.desktop`（`--hidden` 静默启动到托盘）；
  关闭开关即删除该文件。Linux 下 Electron 的 `setLoginItemSettings` 不可用，这里用 XDG autostart。
- CF 加速：与 Windows 相同的实现（`wss://` 公网域名生效，`ws://`/回环/IP 直连跳过），
  开关默认开启，状态卡显示 `CF <IP> · <TTFB>ms`；无可用节点自动回退系统 DNS。

### 自动更新（1.3.0）

- 启动约 5 秒后检查 `GET {base}/api/site/bridge`（未配对时用 `https://qiniao.us.ci`），之后每 6 小时一次；
  请求复用 CF 优选 Agent/lookup。
- 弹窗「更新 / 取消 / 跳过本次更新」；取消仅本次会话隐藏，跳过写入 `~/.config/栖鸟桥/bridge-prefs.json`
  的 `skipUpdateVersion`，同版本不再提示。
- `.deb`：下载校验后交给 `xdg-open`（系统安装器），完成后重新打开栖鸟桥；
- `.tar.gz`：解压到临时目录，退出后由分离 `/bin/sh` 等待本进程结束、覆盖当前安装目录并重启；
  目录不可写 / 不是安全安装目录（家目录、Downloads、Desktop、盘根等）/ 解压后找不到入口时，
  退化为「打开安装包所在目录 + 手动解压」提示。
- 下载期间窗口任务栏显示进度；下载 / 校验 / 安装失败会写日志并弹原生错误提示。

---

## 4. 深链（Linux 已知限制 ⚠️）

`qiniao-bridge://pair?…&mode=reverse|forward&v=1` 的协议注册由
`app.setAsDefaultProtocolClient()` 完成；该方法在 **Windows / macOS** 有效，
**Linux 桌面环境不会被自动注册**。因此 Linux 端请任选：

1. **手动输入配对码**（最省事，推荐；方向在客户端里选）；
2. 手动注册协议处理（以 xdg-utils 为例）：

```bash
mkdir -p ~/.local/share/applications
cat > ~/.local/share/applications/qiniao-bridge.desktop <<'EOF'
[Desktop Entry]
Type=Application
Name=栖鸟桥
Exec=/opt/qiniao-bridge/qiniao-bridge %u
Terminal=false
MimeType=x-scheme-handler/qiniao-bridge;
X-GNOME-Autostart-enabled=true
EOF

update-desktop-database ~/.local/share/applications
xdg-mime default qiniao-bridge.desktop x-scheme-handler/qiniao-bridge
```

客户端支持以 URL 参数启动（`./qiniao-bridge 'qiniao-bridge://pair?...'`）和单实例转发，
注册后行为与 Windows 一致。README 不自动改用户桌面配置，避免发行版差异导致残留。

---

## 5. 自测与验收

- 共享源码单元测试：`node --test test/*.test.js` → **75 passed**（与 Windows 同一份用例，
  含关闭行为迁移、卸载计划/安全 guard/清理脚本、v1.3.0 自动更新纯函数/下载与校验）。
- `--smoke`：本地假 AstrBot + 假 MaiBot + 假平台跑通
  「反向：配对 → 双链 → 双向收发 → 上报 → 断线重连」与
  「正向：监听 → 401 → token 连入 → peer → 双向收发 → 断开继续监听 → 重连」，
  截图见仓库 `run/bridge-smoke-reverse-*.png`、`run/bridge-smoke-forward-*.png`
  （Windows 上执行）。
- **本次 Linux 产物为 Windows 上交叉构建**，无法在本机启动 GUI 验证运行；产物结构与 Windows 完全
  同源（同一 `src/`、同一 `app.asar` 内容策略），建议首次上线前在目标发行版做一次冒烟：
  `./qiniao-bridge --smoke`（会启动假本地服务并截图到 `~/.config/栖鸟桥/run/`，失败返回非 0）。
- 自动更新相关单测覆盖：版本比较、links 清洗（拒绝 javascript/file/本地路径）、同平台取最高版本、
  取消/跳过语义、安装包格式判定、弹窗文案、下载重定向/进度/sha256/size 校验、Linux 替换脚本转义。

---

## 5.5 设置与卸载（1.2.0 新增）

> 1.2.0 起客户端内置「设置」面板与应用内卸载；本目录 `dist/` 当前为 1.3.1 产物（见 §1）。

- 关闭行为：每次询问 / 隐藏到托盘 / 退出栖鸟桥，设置面板与托盘 radio 双向同步；
  旧 `close.ask=false` 自动迁移为 `隐藏到托盘`。
- 应用内卸载：先尽力 `POST /api/bridge/agent/unpair`（5s 超时，失败只记日志），
  再写临时清理脚本（等待本进程退出）并退出。
  - tar.gz 解压目录：安全 guard 要求目录里存在 `resources/app.asar`，且不是家目录 /
    Downloads / Desktop / Documents / 盘根；否则只删已知程序条目；
  - 清理 `~/.config/autostart/qiniao-bridge.desktop`、
    `~/.local/share/applications/qiniao-bridge*.desktop`；可选删 `~/.config/栖鸟桥`；
  - 数据目录位置以 `~/.config/栖鸟桥` 为准（Electron userData）。

---

## 6. 已知限制

- 客户端只做 OneBot 转接，**不含聊天、测速**。
- 自动更新依赖站点 `site.bridge` 为 Linux 配置 `.deb` 或 `.tar.gz` 链接并填写 `version`；
  下载包未做签名校验之外的信任校验（只校验站点给出的 sha256），请确保平台地址可信。
- `.tar.gz` 自动替换需要当前安装目录可写且看起来像安装目录；否则会提示手动解压覆盖。
- 更新前不会迁移本地配置；`~/.config/栖鸟桥` 不受覆盖影响。
- Linux 深链需要手动注册（见 §4）；未注册时请手动输入配对码。
- 无可用密钥环时 token 会明文存储（带 `plain:` 前缀）并在日志警告；共享设备请谨慎使用。
- 未签名/未打包进发行版仓库，依赖系统已有的 Electron 运行库；托盘图标依赖桌面环境扩展。
- 自动更新不会在开发模式（未打包）或 `--smoke` 下执行，避免污染源码目录。