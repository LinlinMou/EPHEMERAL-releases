# 栖鸟桥 · Android 客户端（v1.3.2）

独立的 Android 桥客户端：**没有 WebView、没有聊天功能**，只做两件事——

1. 把 OneBot 的「两条 WS 腿」接起来（对端 ⇄ 栖鸟平台网关），纯文本透传；
2. 用前台服务把这条链路在没有页面的情况下长期保住。

**v1.3.0 起支持站点自动更新（检查更新 / 下载 APK / 拉起系统安装器）**；
v1.1.0 起支持两个方向（v1.2.0 起撤销配对会通知服务端）（契约 §11.1）：

- **反向（reverse，默认）**：本机作为客户端，连 AstrBot 的反向 WS 服务端（【例如：AstrBot】）；
- **正向（forward）**：本机监听端口，等 MaiBot 这类正向 WS 客户端连进来（【例如：MaiBot】）。

实现契约：[`docs/bridge-client.md`](../../docs/bridge-client.md)（§3 中继 / §4 上报 / §7.2 UI / §8 产物 / §11 v1.1 增量）。
与同目录的 `release/android/`（WebView 聊天壳）**互不相干**：那个是应用壳，这个是桥客户端，applicationId、签名配置、依赖都独立。

---

## 一、产物

| 项 | 值 |
| --- | --- |
| APK | `app/build/outputs/apk/release/qiniao-bridge-1.3.2-android.apk` |
| 大小 | **5,101,307 字节**（约 4.86 MiB） |
| SHA-256 | `ecff32b9a35bd716aa7f6284bb256dc108ae4c8043e5a22e0f92c9489b3001b8` |
| applicationId | `com.qiniao.ephemeral.bridge` |
| versionName / versionCode | `1.3.2` / `5` |
| minSdk / targetSdk / compileSdk | 24 / 34 / 34 |
| 签名证书（DN） | `CN=QiNiao Ephemeral, OU=Mobile, O=QiNiao, L=Shanghai, ST=Shanghai, C=CN`（与 v1.3.0 相同） |
| 签名证书 SHA-256 | `a5fddf7a0f6c8f49aa32fc8562227f64d71e271604b3fc9755946c4a65ef9e9c`（与 v1.3.0 相同） |
| 安装包内启动 Activity | `com.qiniao.ephemeral.bridge.ui.MainActivity` |

签名复用 `release/android/keystore/qiniao-release.jks`（本目录 `keystore/qiniao-release.jks` 是副本，
凭据在 `keystore.properties`，两者都不入库）。v1.3.2 使用与 `dist/qiniao-bridge-1.3.0-android.apk` 相同的证书，
且 `versionCode 5 > 4`，可覆盖升级并保留配对。SHA-256 与 build 输出目录中的 APK 已复核一致。

---

## 二、构建

### 2.1 环境

| 项 | 路径 / 值 |
| --- | --- |
| JDK | `C:\Program Files\Zulu\zulu-21`（Zulu 21.0.10） |
| Gradle | `L:\QiNiao\release\tools\gradle-8.9\bin\gradle.bat`（8.9，官方 zip 校验过 SHA-256） |
| Android SDK | `C:\Android\sdk`（platform `android-34`、build-tools `34.0.0`） |
| AGP | 8.7.3 |

`local.properties` 已写 `sdk.dir=C\:\\Android\\sdk`（本机文件，不入库）。

### 2.2 命令（PowerShell）

```powershell
$env:JAVA_HOME = 'C:\Program Files\Zulu\zulu-21'
$env:PATH = "C:\Program Files\Zulu\zulu-21\bin;$env:PATH"

# release 构建（文件名由 versionName 生成，发布脚本读取同一路径）
& 'L:\QiNiao\release\tools\gradle-8.9\bin\gradle.bat' `
    -p 'L:\QiNiao\release\android-bridge' assembleRelease --no-daemon

# 纯函数单元测试（不需要模拟器）
& 'L:\QiNiao\release\tools\gradle-8.9\bin\gradle.bat' `
    -p 'L:\QiNiao\release\android-bridge' testReleaseUnitTest --no-daemon

# 可选：复制到本地 dist 归档目录
Copy-Item '.\release\android-bridge\app\build\outputs\apk\release\qiniao-bridge-1.3.2-android.apk' `
          '.\release\android-bridge\dist\qiniao-bridge-1.3.2-android.apk'
```

### 2.3 依赖

依赖全部来自 `google()` / `mavenCentral()`（`settings.gradle` 里 `FAIL_ON_PROJECT_REPOS`）：

- `androidx.core:core:1.13.0`、`androidx.appcompat:appcompat:1.7.1`
- `com.google.android.material:material:1.12.0`（含 `MaterialButtonToggleGroup` / `MaterialSwitch`）、`androidx.recyclerview:recyclerview:1.3.2`
- `androidx.security:security-crypto:1.0.0`（契约指定版本；1.0.0 只有 `MasterKeys`，`MasterKey.Builder` 要 1.1.0+，代码按 1.0.0 写）
- `com.squareup.okhttp3:okhttp:4.12.0`（配对、上报、更新等 HTTP 请求）
- **`org.java-websocket:Java-WebSocket:1.5.7`（正向服务端与反向/平台客户端）** + `org.slf4j:slf4j-nop:1.7.36`（静默 slf4j，避免 logcat 刷 "No SLF4J providers"）
- `junit:junit:4.13.2`（仅单元测试）

若 maven 慢，可在 `settings.gradle` 的 `repositories` 里加腾讯/阿里镜像（只改本工程）。

---

## 三、两个方向（契约 §11.1）

| 方向 | 本机行为 | 对端 | 目标地址 | 凭据 |
| --- | --- | --- | --- | --- |
| **反向**（默认） | 作为客户端**拨出去**（Java-WebSocket `WebSocketClient`） | AstrBot（aiocqhttp 反向 WS 服务端） | `ws://127.0.0.1:8780/ws`（可改；手机连电脑改内网 IP） | 适配器 token（通常空；可直接写进 URL 的 `?access_token=`） |
| **正向** | 本机**监听端口**（Java-WebSocket `WebSocketServer`） | MaiBot 这类正向 WS 客户端 | `127.0.0.1:8780`（默认；可切 `0.0.0.0`，端口可改） | 可选 `peer_token`；监听 `0.0.0.0` 时**必填** |

两条腿的共同约定（与 v1.0 一致）：握手头 `X-Self-ID: <botId>`、`X-Client-Role: Universal`；
纯文本原样透传；binary 丢弃；单条完整文本消息上限 144MiB；出站消息使用有界小片段，待发应用数据最多 145MiB，WebSocket 线队列控制在约 960KiB；1s→30s ±20% 退避；30s ping。

### 3.1 正向监听细节

- **监听地址**：默认 `127.0.0.1`（只有同机能连，最安全）；勾选「允许局域网连入」才绑 `0.0.0.0`，
  此时**必须**设置对端 Token，否则拒绝保存/启动（契约硬要求：否则同网段任何人都能控制这个 Bot）。
- **对端鉴权**：握手阶段校验 `Authorization: Bearer <token>`（也接受 `Token <token>`、裸 token、`X-Access-Token`）
  以及 URL 查询参数 `?access_token=` / `?token=`；**不匹配直接回 HTTP 401，不升级连接**，并记一条
  「对端握手被拒：Token 不匹配」日志（不含 Token 明文）。
- **单连接**：同一时刻只保留 1 条。新连接连入时，旧连接以 **4410**（`replaced by newer peer`）被顶掉；
  对端断开后**继续监听**（状态回到「监听中（等待对端）」）。
- **端口变化**：运行中修改监听地址/端口/Token → 只重建「对端腿」，平台腿不断线。
- **判活**：Java-WebSocket `setConnectionLostTimeout(30)`（30s 无 pong 判死链，触发 onClose → 日志 + 继续监听）。

### 3.2 线程模型（为什么不会卡 UI）

```
OkHttp 回调线程 / Java-WebSocket IO 线程
        │  只交出文本帧（不阻塞）
        ▼
relay 线程（单线程 HandlerThread「qn-bridge-relay」）
        │  字节计数、背压判断、send 到目标腿
        ▼
主线程（Handler）  ← 只处理：状态、日志环形缓冲、上报节流、UI/通知
```

- 入站帧（两条腿）一律 `relay.post(...)`，串行转发，顺序不乱；
- 主线程**不做**任何可疑的阻塞 IO；转发只是把帧入 OkHttp / Java-WebSocket 的发送队列；
- 计数器是唯一跨线程共享的可变状态（`Counters` 内部同步），UI/上报只拿快照；
- 日志环只由主线程写；relay 线程要记日志时先做线程内节流再 `post` 到主线程。

---

## 四、配对流程

```
桥页面（/bridge/{botId}）                      本 App
  │ ① 选方向（反向/正向）+ 点「生成配对码」
  ├── POST /api/bots/{id}/bridge/pair ─────────▶ 服务端返回 code + deep_link
  │
  │ ② 深链（带 mode）或手输
  ├── qiniao-bridge://pair?code=…&base=…&bot=…&mode=reverse|forward&v=1
  │                                                       │
  │                                                       ├─ 深链预选方向 + 自动填入 + 兑换
  │                                                       │
  │ ③ POST {base}/api/bridge/pair/redeem ◀────────────────┘
  │      { code, platform:"android", version:"1.3.2", device_name }
  │      → { token, agent_id, bot_id, base, gateway_url }
  │
  │ ④ token/gateway_url 存 EncryptedSharedPreferences → 自动开始中继 + 起前台服务
  ▼
平台网关 ws(s)://…/onebot/v11/ws/{botId}   ◀── 平台腿：Bearer agent token
对端（AstrBot / MaiBot）                     ◀── 对端腿：反向拨出 / 正向监听
```

- **深链的 `mode`**（§11.2）：`reverse|forward`，可省略（默认 reverse）。客户端只在**首次配对**时预选/采用；
  已配对后以客户端本地设置为准（深链不会偷偷改方向）。
- **配对码输入**：`XXXX-XXXX-XXXX` 自动分组；大小写、空格、连字符都接受；Crockford 易混淆字符就地纠正
  （`O→0`、`I/L→1`，`U` 非法）。
- **平台地址**：深链里的 `base` 会填进去；没有深链时默认 `https://qiniao.us.ci`。
  生产环境强制 `https://`；只有 `127.0.0.1 / localhost / 10.x / 192.168.x` 允许 `http://`（本地调试用）。
- **token 存储**：`androidx.security:security-crypto` 的 `EncryptedSharedPreferences`
  （Android Keystore，AES256_SIV 键名 + AES256_GCM 值）。Keystore 坏掉的 ROM 会降级到普通私有
  SharedPreferences 并在界面标注「存储降级」，不因存储异常起不来。**peer_token 也存这里**。

### 4.1 从 1.0.0 升级

- 直接用新 APK 覆盖安装即可（同证书、versionCode 5）。
- 旧版本存在 `astrbot_url` 的上游地址会**自动迁移**为 v1.1 的 `peer_url`（方向仍是 reverse）；
  配对凭据（agent token）继续有效，升级后不需要重新配对。

---

## 五、运行时行为（对照契约 §3 / §4 / §11.3）

### 5.1 帧规则

- 纯文本原样透传，不解析、不改写、不合成 OneBot JSON；
- binary 帧 → 丢弃并计 `dropped`，日志「收到二进制帧，已丢弃」；
- 单条完整文本消息上限 144MiB（超限由 WebSocket 层拒绝，桥接层也保留大小检查）；
- 出站消息通过有界分片队列发送：消息内容不变，待发应用数据上限 145MiB，底层 WebSocket 数据队列上限约 960KiB；
- 一侧未连接或待发队列已满 → 丢帧并计数（日志 2s 节流，避免刷屏）。

### 5.2 重连 / 判活 / 关闭码

- 反向腿：`1s → 2s → 4s → 8s → 16s → 30s` 封顶，每次 ±20% 抖动，open 后计数归零；下限锁 1s（AstrBot 侧
  同 `X-Self-ID` 的快速重连会触发 aiocqhttp 误删缺陷）；
- 正向腿：不重连（端口一直监听）；只有监听失败（端口被占/无权限）才停整个中继并记错误；
- `setConnectionLostTimeout(30)` 判平台/反向腿死链；正向对端同样用 Java-WebSocket `setConnectionLostTimeout(30)`；
- `4410`（被替换）：**不重连**，提示「同一 Bot 已有其它接入（桥页面或另一个客户端）」并整体停止；
- `4401` / HTTP 401：清 token、回配对界面（「配对已失效，请重新配对」）。

### 5.3 状态上报（§4.1 + §11.3）

- 状态变化**立即**上报（800ms 去抖）；无变化时每 **5s** 一次；
- `POST {base}/api/bridge/agent/report`，`Authorization: Bearer <agent token>`，期望 `204`；
- body：

```json
{
  "version": "1.3.2", "platform": "android", "device_name": "Pixel 7", "started_at": 1710000000000,
  "mode": "forward",
  "target": "0.0.0.0:8780",
  "peer": { "remote": "172.20.0.1", "self_id": "123456" },
  "links": {
    "platform": { "state": "open", "retry_in_ms": null, "last_error": null, "remote": "qiniao.us.ci", "target": null },
    "astrbot":  { "state": "open", "retry_in_ms": null, "last_error": null, "remote": "172.20.0.1", "target": "0.0.0.0:8780" }
  },
  "counters": { "from_peer_frames": 0, "from_peer_bytes": 0, "to_peer_frames": 0, "to_peer_bytes": 0, "dropped": 0, "errors": 0 },
  "logs": [ { "t": 1710000000000, "level": "info", "msg": "正向监听已启动：127.0.0.1:8780" } ]
}
```

- **反向时 `peer` 为 `null`**（没有连入者）；`links.astrbot` 是对端腿的兼容字段（反向=上游，正向=监听器/连入者），
  页面优先显示 `mode` + `target` + `peer`；
- 正向 `target` 形如 `127.0.0.1:8780` / `0.0.0.0:8780`；反向 `target` 是上游完整 URL；
- `logs` 只发上次成功上报之后的**新**日志，最多 40 条，`msg` 截断到 200 字；
- 上报 `401` = token 被撤销 → 清配对回配对界面；网络失败按 12 次一条的节奏记日志，不弹窗。

计数器口径：`from_peer_*` = 从对端来、发往平台；`to_peer_*` = 从平台来、发往对端；
`dropped` = binary + 背压 + 单帧超限 + 未连接；`errors` = 连接失败 / 握手被拒 / 监听失败。

### 5.4 撤销配对（v1.2.0：通知服务端删除记录）

用户在客户端点「重新配对 → 清除配对」时，流程改为「**先通知服务端，再清本地**」：

1. 停中继（两条腿）；
2. `POST {base}/api/bridge/agent/unpair`，`Authorization: Bearer <agent token>`，**5s 硬超时**（在既有
   OkHttpClient 上临时加 `callTimeout`，不影响其它请求）；
   - 成功：服务端返回 `204`，设备记录立即从桥页面「已配对设备」列表消失；
   - `401`（token 已失效/已删除）/ `404` / `429` / `5xx` / 网络异常 / 超时：**都只当失败，不阻塞**；
3. 无论第 2 步成败都继续本地清理：清 `EncryptedSharedPreferences` 里的配对凭据 → 回配对界面 → 停前台服务；
4. 结果反馈：成功 → toast「已通知服务端删除配对记录」；失败 → toast「本地已解除，服务端记录可能仍在
   （可稍后在桥页面撤销）」，并在日志区留一行 warn（不含 token）。

> 为什么是 best-effort：撤销是用户主动动作，不能因为服务端 5xx/断网就把用户「锁」在已配对状态；
> 但服务端记录若残留，桥页面会一直显示这台设备，所以必须明确告诉用户「可能仍在」。

`4401` / 上报 `401` 这类**token 已失效**的路径**不调用**该接口（再请求必然 401，只是噪音），只做本地清理。

### 5.5 站点自动更新（v1.3.0，契约 docs/handoff/v76-client-update.md §3）

1. **检查**：启动约 4 秒后（`UpdateController.startAutoCheck`）GET `{base}/api/site/bridge`，
   `base = AgentStore.getBase()`（空则 `https://qiniao.us.ci`，尾部斜杠归一化），OkHttp 8s/10s 超时，
   请求头带 `Cache-Control: no-store`；`UpdateClient` 解析失败/超时/非 2xx **静默只写日志**，不影响桥的主流程。
2. **判断**：取 `links[]` 里 `platform=android` 的一项；`version` 缺失或 `updateCandidate.isNewer(remote, BuildConfig.VERSION_NAME)`
   为 false 时静默结束（只比较数字段，`v1.3.0`/`1.3`/`1.3.0` 等价处理）。URL 只接受 `http(s)://`，
   `javascript:` / `file:` / 相对路径一律丢弃。
3. **弹窗**：MaterialAlertDialog「发现新版本」，正文 `当前版本 → 新版本` + 安装包大小（站点给了才有）+
   `note`（站点给了才有）；按钮「更新 / 取消 / 跳过本次更新」：
   - 更新 → DownloadManager 下载；
   - 取消 → 本进程会话内不再提示该版本（内存 Set，不落库）；
   - 跳过 → 把版本写进 `AgentStore.skip_update_version`，以后同版本不再提示；
   - 返回键/点遮罩关闭 = 取消。
   同一版本在一次进程里只弹一次（`SESSION_PROMPTED`）。
4. **下载**：`DownloadManager` 到 `getExternalFilesDir(DIRECTORY_DOWNLOADS)/qiniao-bridge-<version>.apk`，
   mime `application/vnd.android.package-archive`，`VISIBILITY_VISIBLE_NOTIFY_COMPLETED`（系统通知可见），
   下载 id/版本/sha256/size 落库（进程被杀后下次启动能接上）。动态注册 `ACTION_DOWNLOAD_COMPLETE`
   （**RECEIVER_EXPORTED**：该广播由系统下载服务发出，Android 14 下 NOT_EXPORTED 收不到；
   onReceive 只认本地 pending downloadId，再回查 DownloadManager 状态）。
5. **校验**：完成后后台线程流式读文件 —— 站点给了 `size` 就比字节数、给了合法 64 位十六进制 `sha256`
   就算 SHA-256；不一致则删下载并提示「安装包校验失败」，可重试。
6. **安装**：`DownloadManager.getUriForDownloadedFile()` → `ACTION_VIEW` + APK mime + `FLAG_GRANT_READ_URI_PERMISSION`。
   Android 8+ 若 `canRequestPackageInstalls()` 为 false：跳
   `Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES`（`package:` 本包），`onResume` 检测到已授权后**重试一次**安装；
   仍未授权 → Toast「未开启『安装未知应用』权限，稍后可在系统设置中开启再更新」并清掉 pending。
   Manifest 声明 `REQUEST_INSTALL_PACKAGES`。
7. **失败**：下载失败 / 校验失败 / 安装失败都给可读中文 dialog，可点「重试」重新下载（不会静默失败）。

---

## 六、UI（对照契约 §7.2 + §11.4）

单 Activity，Material 3 深色主题（品牌绿 `#B7D47F`、背景 `#0A0B0C`、卡片 `#14161A`、圆角 14dp）：

- **状态卡**：设备名、**方向**（反向/正向 + 目标）、平台腿（状态点 + 状态 + 网关 host）、
  **对端腿**（状态点 + 状态 + 目标；正向已连入时显示 `← remote · X-Self-ID …`）、计数器行；
  状态点在「连接中/重连中/监听中」时呼吸（alpha 1 ↔ 0.25），绿=已连接、橙=等待、红=断开、灰=未开始。
- **方向卡**：
  - `MaterialButtonToggleGroup` 两枚按钮「反向 / 正向」，下方一行说明（含【例如：AstrBot】【例如：MaiBot】）；
  - 反向面板：上游地址 + 「保存上游地址」；
  - 正向面板：监听端口 + 「允许局域网连入（监听 0.0.0.0）」开关 + 对端 Token（可选/必填提示）+ 「保存监听设置」；
  - 运行中改任何一项都只重建对端腿（平台腿不断），并在日志里留一行。
- **配对区**（未配对时显示）：平台地址 + 配对码 + 「配对」+ 深链说明。
- **日志区**：RecyclerView、等宽、最多 200 条、自动滚底、级别着色（info 灰 / warn 橙 / error 红）、可长按复制。
- **控制区**：开始/停止（运行前会把当前面板内容落库，避免「改了没保存」）、重新配对、电池优化白名单。
- **引导**：首次启动弹一次电池优化说明（可跳过）；Android 13+ 在开始中继时请求通知权限。
- **更新提示**（v1.3.0）：启动约 4 秒后检查站点，有新版本弹「发现新版本」（更新 / 取消 / 跳过本次更新）；
  下载期间显示系统下载通知，完成/校验/安装失败都有中文提示。详见 §5.5。
- **前台服务通知**：标题「栖鸟桥运行中」，内容 `方向 · 平台 ✓ · 对端 ✓`（未连接时显示「连接中/重连中/监听中/已断开」），
  展开显示收/发帧与丢弃数；动作「停止」「打开」；LOW 渠道、无声、常驻。
- **深链**：`qiniao-bridge://pair`，`launchMode=singleTask`，`onNewIntent` 处理。

---

## 七、验收记录（本次构建，2026-12-07）

| 项 | 结果 |
| --- | --- |
| `assembleRelease` | ✅ BUILD SUCCESSFUL（Gradle 8.9 / AGP 8.7.3 / JDK 21） |
| 签名 | ✅ `apksigner verify --print-certs` 退出码 0，证书指纹同上 |
| 包信息 | ✅ `aapt dump badging`：`com.qiniao.ephemeral.bridge` / **versionCode 4 / versionName 1.3.0** / minSdk 24 / target 34 / compileSdk 34 |
| 安装权限 | ✅ badging 含 `android.permission.REQUEST_INSTALL_PACKAGES` |
| 深链 & 服务 | ✅ `aapt2 dump xmltree`：`launchMode=2`(singleTask)、`scheme=qiniao-bridge`、`foregroundServiceType=0x1`(dataSync) |
| 新增依赖 | ✅ APK 的 `classes*.dex` 内含 `java_websocket` / `WebSocketServer` / `org/slf4j` |
| 纯函数自检 | ✅ `testReleaseUnitTest`：**58 个用例全绿**（0 failure / 0 error；其中本次新增 `UpdateCandidateTest` 15 个） |
| 真机/模拟器 | ⚠️ **未安装验证**：本机无 `emulator.exe`、`adb devices` 为空（更新下载/安装链路未真机实跑） |

单测覆盖（`app/src/test/java/…/`）：

| 测试类 | 用例数 | 覆盖 |
| --- | --- | --- |
| `BackoffTest` | 3 | 退避区间、封顶、下限 1s |
| `PairCodeTest` | 5 | 配对码归一化/分组/Crockford |
| `DeepLinkTest` | 8 | 深链整体解析、版本、非法输入 |
| `DeepLinkModeTest` | 5 | **深链 mode**（forward/缺省/invalid/URL 编码/版本） |
| `BridgeModeTest` | 4 | 方向归一化、标签 |
| `ForwardSettingsTest` | 6 | **监听地址/端口/Token 校验**（0.0.0.0 必须带 Token 等） |
| `ReportPayloadTest` | 6 | **上报字段 mode/target/peer**、JSON 转义、日志 40 条上限与截断 |
| `PairClientUnpairTest` | 6 | **撤销配对 URL 构造 / 2xx 才算成功（401/404 不算）/ 失败文案 / 空体 / 5s 超时常量** |
| `UpdateCandidateTest` | 15 | **v1.3.0 站点更新**：版本比较（缺段/前缀 v/非法）、平台链接选择、危险 URL 过滤、JSON 解析容错、大小格式化 |

---

## 八、已知限制

1. **未做真机/模拟器实跑**。环境里没有模拟器镜像也没有连接设备，所以「安装 → 配对 → 双链收发」与「正向监听等 MaiBot 连入」
   这两条端到端路径没有在本机验证过；已用 58 个纯函数单测 + `aapt2`/`apksigner`/dex 静态校验替代（契约 §9 第 3 条的降级）。
   上真机时优先验证：深链拉起、配对兑换、方向切换后对端腿重建、正向 401 拒绝与 4410 顶替、通知动作。
2. **Android 端本期不做 Cloudflare 优选加速**（契约 §11.5 明确只有桌面端做）。平台腿一律走系统 DNS/TLS，
   `wss://` 域名的边缘 IP 选择交给系统解析；弱网/被墙环境下的加速请用桌面端或自建反代。
3. **ROM 保活差异大**。前台服务 + `dataSync` + 电池优化白名单是通用做法，但 MIUI/EMUI/ColorOS 仍可能在
   「省电策略」「后台高耗电」里掐掉；部分 ROM 需要额外打开「自启动」「允许后台活动」。
   本 App 不做自启动（无 BOOT_COMPLETED），重启手机后需要手动打开一次。
4. **正向监听是明文 `ws://`**（与反向的上游一致）。局域网内使用；跨公网请前置 TLS 反代成 `wss://`，
   并务必设置 `peer_token`。为支持内网明文，`network_security_config` 允许 cleartext。
5. **正向监听 0.0.0.0 必须设 Token**：这是硬约束（UI 会提示、Agent 会拒绝保存）。想免 Token 只能用 127.0.0.1。
6. **单连接语义**：同一个 Bot 被新连接替换时平台会关旧连接（4410）。如果同时开了「桥页面（兼容模式）」或另一个客户端，
   本机这条会被停掉（契约行为，UI 有提示）。正向监听端口同理只保留最新一条对端。
7. **`security-crypto:1.0.0` 的降级路径**：Keystore 异常的 ROM 上会退化成普通私有存储，界面显示「存储降级」。
   如果要求「宁可不存也不能明文存」，把降级分支改成清空配对即可。
8. **对端 Token 不回显**：正向 Token 保存后输入框留空 = 保持不变；要换 Token 直接输入新的再保存。
9. **未做配对码扫码**（契约未要求；深链 + 手输已覆盖）。
10. **「撤销配对」删除服务端记录依赖新接口**：`POST /api/bridge/agent/unpair` 需要服务端与 bridge-server 的
    同版本实现。旧服务端会返回 404（或路由不存在），客户端按 **best-effort** 处理：本地照常解除，
    toast 提示「服务端记录可能仍在（可稍后在桥页面撤销）」，不会把用户卡在已配对状态。
11. **站点更新链路未真机验证**：`GET /api/site/bridge` 需要站点管理员给 `android` 链接填上
    `version`/`url`/`sha256`/`size`（契约 §1）；站点没填 `version` 时客户端静默不提示。下载/校验/
    Android 8+「安装未知应用」授权/`ACTION_DOWNLOAD_COMPLETE` 安装拉起这条链路只用单测与静态校验覆盖过，
    上真机时优先验证：下载通知、sha256/size 不一致时的失败提示、授权跳转后 onResume 重试一次、
    以及 Android 14 上能收到下载完成广播。

---

## 九、代码结构

```
release/android-bridge/
├── app/
│   ├── build.gradle                     # AGP 配置 + 版本 1.3.2/code 5 + 发布脚本要求的 APK 命名 + keystore.properties 签名
│   └── src/
│       ├── main/
│       │   ├── AndroidManifest.xml       # 单 Activity(singleTask) + 深链 + dataSync 前台服务 + REQUEST_INSTALL_PACKAGES
│       │   ├── java/com/qiniao/ephemeral/bridge/
│       │   │   ├── BridgeApp.java                # 通知渠道
│       │   │   ├── core/BridgeMode.java          # 方向归一化（纯函数）
│       │   │   ├── core/ForwardSettings.java     # 正向监听地址/端口/Token 校验（纯函数）
│       │   │   ├── core/ReportPayload.java       # 上报体构造 + JSON 转义（纯函数）
│       │   │   ├── core/Backoff.java             # 1s→30s ±20%（纯函数）
│       │   │   ├── core/PairCode.java            # Crockford Base32 归一化/分组（纯函数）
│       │   │   ├── core/DeepLink.java            # qiniao-bridge://pair 解析（含 mode，纯函数）
│       │   │   ├── core/UpdateCandidate.java     # 站点更新 JSON 解析/版本比较/链接选择（纯函数）
│       │   │   ├── core/Counters.java            # 六个计数器（跨线程安全）
│       │   │   ├── core/LogEntry.java / LinkStatus.java
│       │   │   ├── net/PeerLeg.java              # 「对端腿」抽象（拨号 / 监听）
│       │   │   ├── net/RelayLink.java            # 反向/平台腿：Java-WebSocket 客户端（重连/144MiB 限制/关闭码）
│       │   │   ├── net/ForwardPeer.java          # 正向腿：Java-WebSocket 服务端（监听/401/单连接）
│       │   │   ├── net/WebSocketLimits.java      # 两条腿共享的消息/队列上限
│       │   │   ├── net/OutboundTextQueue.java    # 有界 UTF-8 文本分片发送
│       │   │   ├── net/BridgeAgent.java          # 引擎：方向、中继队列、日志、上报、配对态（单例）
│       │   │   ├── net/PairClient.java           # POST /api/bridge/pair/redeem
│       │   │   ├── net/ReportClient.java         # POST /api/bridge/agent/report
│       │   │   ├── net/UpdateClient.java         # GET /api/site/bridge（OkHttp，失败静默）
│       │   │   ├── store/AgentStore.java         # EncryptedSharedPreferences（token/方向/地址/skip 版本/pending 下载）
│       │   │   ├── service/BridgeService.java    # dataSync 前台服务 + 常驻通知
│       │   │   ├── ui/MainActivity.java          # 单 Activity（状态/方向/配对/地址/日志/控制/更新生命周期）
│       │   │   ├── ui/UpdateController.java      # 更新弹窗 + DownloadManager + 安装授权重试 + 校验
│       │   │   ├── ui/LogAdapter.java            # 日志列表
│       │   │   └── util/DeviceInfo.java          # 设备名
│       │   └── res/                              # 深色 Material3 主题、布局、矢量图标（无位图二进制）
│       └── test/java/…/core/                     # 58 个纯函数用例（见第七节）
├── dist/qiniao-bridge-1.3.0-android.apk
├── keystore/qiniao-release.jks           # 与 release/android 同证书（不入库）
├── keystore.properties / local.properties
├── build.gradle / settings.gradle / gradle.properties
└── README.md
```

## 十、安全口径（契约 §2.5 + §11.1）

- token 只在兑换响应里出现一次，直接进 Keystore 支持的加密存储；**不进日志、不进通知、不上报**；
- 对端 Token 同样只存安全存储，日志/上报里只有「是否已设置」，从不回显；
- 日志只记事件与计数（「连接失败」「收到二进制帧」「对端握手被拒」这类），不含帧内容、URL 里的 token、配对码；
- 上报只发状态/计数器/规范化日志（`msg` ≤ 200 字）；
- 深链不携带长期凭据；安全性依赖「一次性 code + 服务端校验 + TLS + token 可撤销」；
- 正向监听默认只绑 127.0.0.1；绑 0.0.0.0 强制 Token，且校验在**握手阶段**完成（401 不升级）。
