# 栖鸟 Ephemeral · Android 套壳客户端

把 [qiniao.us.ci](https://qiniao.us.ci) 装进原生 Android 壳：站点仍是唯一前端，壳负责系统级能力——通知、后台短时连接与推送同步、文件选择/下载、深链、状态栏配色，以及**站点更新刷新询问与客户端自动更新**（v76）。

## 产物

| 产物 | 说明 |
| --- | --- |
| `app/build/outputs/apk/source/release/app-source-release.apk` | 源端 release 包（系统 WebView，已用 `keystore/qiniao-release.jks` 签名） |
| `app/build/outputs/apk/embedded/release/app-embedded-release.apk` | 独立内嵌 release 包（`embedded` flavor，独立 applicationId，含 GeckoView；当前运行时未完成，仅内部产物） |
| `qiniao-1.0.11.apk` | 源端 1.0.11 包在工程根目录的方便取用副本 |
| `qiniao-embedded-1.0.1.apk` | 独立内嵌 1.0.1 包（**仅内部产物**；GeckoView 运行时未完成，暂不对外发布） |
| `app/src/main/assets/inject/qiniao-bridge.js` | 注入页面的桥接脚本（通知 / 未读 / 主题色 / blob 下载 / 站点刷新 / 更新检查） |
| `app/src/main/assets/cf-nodes.txt` | Cloudflare 边缘候选节点表（IPv4 + IPv6，测速选优用） |
| `tools/bridge-test.mjs` | 桥接脚本的 Node 沙箱测试（`node tools/bridge-test.mjs`） |
| `tools/jvm-harness` | 测速 + 代理、更新版本逻辑、同步游标策略与通知未读状态的 JVM 验收（`javac` 后运行 `TunerHarness` / `UpdateHarness` / `MessageSyncHarness` / `MessageNotificationStateHarness`） |

- 包名：`com.qiniao.ephemeral`
- 默认源端版本：`1.0.11`（versionCode 12）
- 独立内嵌分发 flavor：`embedded` / `embeddedBundled`，版本 `1.0.1`（versionCode 101），应用 ID `com.qiniao.ephemeral.embedded`；与源端包可并装，更新配置及下载链接独立维护。当前内嵌运行时未完成，1.0.1 仅内部构建，不对外发布
- minSdk 24（Android 7.0）/ targetSdk 34（Android 14）
- 应用名：栖鸟；图标完整取自站点 `public/favicon.svg`（叶片图形 + 深色瓦片），含自适应图标、主题图标、通知小图标与启动页

## 功能与适配清单

### 页面与导航
- **冷启动默认进入聊天页** `https://qiniao.us.ci/chat`（不再先停在官网落地页）；通知点按的会话路径优先
- 只加载 `https://qiniao.us.ci/`；站内链接（History API 软路由）留在 WebView，站外链接交给系统浏览器 / 邮件 / 电话
- `target="_blank"` / `window.open` 由临时 WebView 捕获后按同上规则处理
- 返回键：先退全屏 → 按应用页面层级返回；未知路径才使用 WebView 历史；根页双击退出
- 连接失败的原生错误页 + 自动重试：1.5s 起指数退避（最多 20s、8 次），网络恢复立即重试；后台暂停、回前台继续。**不再使用下拉刷新**（外层 SwipeRefreshLayout 会误判 WebView 滚动位置）
- 旋转/深色模式切换不重建 Activity（聊天状态不丢）；键盘弹出按 `adjustResize` 顶起页面

### 通知（重点）
WebView 不支持 Web Notification，站点也没有使用 Notification API——未读只体现在 `document.title` 的 `(3)` 角标上。桥接脚本因此直接监听站点 WebSocket，并用 `androidx.webkit` 的 **document-start 注入**（WebView 88+）保证钩子赶在站点 `new WebSocket()` 之前就位（低版本 WebView 自动回退到 `onPageStarted/onPageFinished` 注入）：

| 站点行为 | 客户端适配 |
| --- | --- |
| 下行帧 `{op:"message", ...}`（`envelope.body` 已是明文） | 解析后交给原生发系统通知：私聊标题为对方昵称、群聊为群名 + 「发送者: 内容」 |
| 自己在其它设备的消息副本（`self_copy:true`） | 不通知 |
| 应用在前台且页面可见 | 不通知（站点保留自己的未读提示） |
| `document.title` 的 `(N)` / `(99+)` | 解析成未读总数后调用 `setUnread`；刷新所有活跃会话通知与聚合通知的 `number` / `subText` / 文案，即使没有新消息也会更新（标题总数已包含会话 + 公告 + 好友申请） |
| 多会话同时有新消息 | 参会话通知 + 一条聚合通知（`InboxStyle`） |
| 点按通知 | 收起该通知并软跳转到 `/chat/<id>` 或 `/chat/group/<id>`（`pushState` + `popstate`，不整页刷新） |
| 回到应用 | 清空会话通知并保留未读总数；切到后台时没有会话通知就用静默角标载体恢复启动器角标（前台不显示载体） |
| 未读归零（标题无括号 / `setUnread(0)`） | 清空会话通知、聚合通知与角标载体，启动器角标随通知消失 |

桥接脚本分两段安装：WebSocket 钩子/事件总线在 document-start 立即安装；未读数、主题色、blob 下载监听等依赖 DOM 的能力在 DOM 就绪后补装（`__QN_BRIDGE__.resumeDom()` 可幂等重试）。

#### 未读总数与系统角标（v91）

- 数据源仍是 `document.title`：Web 端把它改成服务端总未读（会话 + 平台公告 + 好友申请）后，注入脚本只在标题变化、回到前台和 DOM 就绪时调用 `setUnread`；原生不为未读新增服务端接口。
- `setUnread(total)` 是权威总数：
  - 用 `total` 重写所有仍活跃的会话通知与聚合通知的 `number`、`subText`（`total > 1` 时）和聚合文案，不依赖下一条新消息才更新；
  - 刷新前先按系统当前活跃通知收敛，已划掉 / 点掉的通知不会被 `setUnread` 复活；
  - `total == 0` 时清空所有消息通知和角标载体；
  - 标题只到 `(99+)` 时原生按 `99` 处理；后台 Worker 如果取到精确总数也按同一口径夹到 `99`。
- 前台 / 后台与角标：
  - 前台保持「不打扰」：不弹消息通知；`onResume` 清空会话通知与角标载体，但保留原生未读总数；注入脚本在回到前台时会强制重报一次标题未读，避免后台 Worker 更新或清通知后原生总数与标题失配。
  - 因此前台期间启动器角标为 0（此时 launcher 不可见），前台以标题 / 应用内总角标为准；切到后台后由载体立即恢复。若产品要求前台也持续显示角标，需要常驻载体通知，会带来通知栏条目，需另行确认。
  - `onStop` 切后台时，如果没有会话通知，就发一条**低重要性、静默**的「未读角标」载体通知（`unread_badge` 渠道），把当前总数带到通知数字与启动器角标；有会话通知时由会话通知 / 聚合通知承载，不重复发载体。
  - 通知点击 / 回到应用仍清空会话通知；剩余未读会在下一次切后台时由载体恢复，或在标题变化时清理。
  - 进程被回收后，Android 保留的旧进程通知无法重建正文与计数；回到前台按原行为清空，之后的新通知和角标载体按当前状态工作。
- 平台限制：Android 没有统一的「直接设置启动器数字」API，桌面数字 / 圆点取决于 launcher 是否支持以及用户是否允许该渠道角标；以通知的 `number` / 角标为准。消息通知与静默角标载体都使用 `setShowBadge(true)` 的渠道；用户关闭渠道通知或角标时，系统不会再显示对应提醒。
- 数据源边界：原生只从 `document.title` 读取未读总数；没有 `(N)` 前缀的站内页面（如文档页）会被按 0 同步，回到聊天页后标题恢复总数。这与 v91 以标题为统一数据源的约定一致；后台 Worker 的 `/api/unread` 只用于后台计数对齐，不改变前台标题来源。

#### 前后台与 WebSocket

前台实时消息仍由站点页面的 WebSocket 接收，桥接脚本监听下行帧并在后台显示系统通知。`onStart` 将 Activity 标记为可见，清除未完成的后台 WebSocket 宽限计时并取消周期兜底；`onResume` 继续标记前台交互并通知页面恢复连接。`onPause` 不直接标记后台，因为 Activity 可能仍在分屏中可见；只有 `onStop` 才切换到后台，并启动 WebSocket 宽限计时和 WorkManager 周期兜底。默认宽限期为 30 秒，允许通过 `-PbackgroundSocketGraceMs=<毫秒>` 配置为 5–120 秒；超时后向页面发出过期事件，由站点连接管理器关闭后台 WebSocket。若桥接脚本晚注入，原生按已过去的时间补算剩余宽限期，不会重新开始完整计时。回到可见状态会取消计时并恢复连接。

后台同步架构提供 FCM data-only 唤醒入口和 WorkManager 周期兜底；当前 FCM 缺少部署配置，实际可用的后台兜底是网络约束的 WorkManager 周期任务，其最小间隔为 15 分钟且属于非精确调度，Android 可推迟执行，不能保证准点或即时送达。应用回到前台时会取消周期任务。

#### 后台同步数据与边界

- data-only 推送必须且只能包含三个字段：`messageId`、`sessionId`、`syncCursor`。`sessionId` 是登录账号的用户 ID（`user.id` / `user_id` / `uid`），不是会话/聊天 ID；推送仅作唤醒提示，不带消息正文。
- 原生收到匹配当前账号的推送后，使用加密保存的 JWT 请求 `POST /api/messages/pull`。每次 Worker 最多读取 3 页、每页最多 50 条；必要时有限续跑并重试。原生只用拉取结果显示去重后的系统通知并推进账号作用域游标。
- 每轮首个成功拉取页之后，Worker 会用同一账号 JWT 尝试一次 `GET /api/unread`（每轮最多一次），把返回的 `unread.total` 夹到 `99` 后调用 `setUnread`，让后台通知数字 / 角标载体对齐服务端未读。老服务端没有该接口、返回非 JSON 或网络失败时静默忽略，pull、游标与重试都不受影响；FCM 只负责唤醒 Worker，不携带未读总数。
- 原生 pull 不向服务端 ACK 消息，也不把拉取的消息写入页面 IndexedDB。聊天记录与 ACK 仍由前台站点消息流程负责；系统通知不等于消息已同步进本地聊天记录。
- 拒绝 Android 通知权限只会隐藏系统通知，不代表后台拉取已停止，也不影响前台页面收发消息。

#### 推送部署依赖

当前仓库缺少 Firebase 应用配置（如 `google-services.json`）、设备令牌注册 API，以及服务端 FCM 发送器。客户端代码有 FCM token 获取、接收和本机缓存入口，但没有把 token 注册到服务端的接口调用。部署这些组件之前，不能声称 FCM 端到端可用；此时后台唤醒不会由可用的服务端推送触发，WorkManager 仅提供至少 15 分钟间隔且执行时间非精确的兜底。服务端若接入发送，payload 必须为上述三个 data 字段且不得带 notification payload。

### 文件与媒体
- 文件选择：`<input type=file>` → 系统文件选择器（支持图片/音频/任意文件与多选）
  - 按完整 `accept` 列表推导过滤条件：纯图片输入仍用 `image/*`；**混合类型或自定义扩展名（如 `.eimhistory` / `application/vnd.eim.history`）放开为 `*/*`**，避免文档选择器把聊天记录/附件灰掉
- 摄像头/麦克风（语音消息、扫码等 `getUserMedia`）：按需申请 `CAMERA` / `RECORD_AUDIO` 并授予 WebView 权限请求
- HTTP(S) 下载 → 系统 `DownloadManager`（带 Cookie/UA，落到「下载」目录，通知栏显示进度）
- **Blob 下载**（站点导出备份、下载图片/文件用的都是 `URL.createObjectURL` + `<a download>`）→ 桥接脚本拦截并优先从 `createObjectURL` 缓存取 Blob（站点 CSP `connect-src` 不允许 `fetch(blob:)`），按 512KB 分块 base64 传给原生，`MediaStore` 落盘到「下载」目录；200MB 上限，失败自动清理半成品
- 视频全屏播放（`onShowCustomView` + 沉浸式系统栏）

### 站点刷新与自动更新（v76）

两端都由注入脚本 + 原生对话框完成，页面不需要改代码（站点只负责派发事件 / 提供配置）。

**站点更新（页面 build 变了）**

| 环节 | 做法 |
| --- | --- |
| 页面 | `window.dispatchEvent(new CustomEvent('qiniao:site-update', { cancelable: true, detail: { build, previous } }))` |
| 注入脚本 | document-start 就监听；`preventDefault()` 表示客户端接管，再调 `QiNiaoNative.siteUpdate({build, previous})` |
| 原生 | 默认弹「站点已更新 / 是否立即刷新页面？」`是 / 否 / 不再询问`；`是` = `clearCache(true) + reload()`；`不再询问` = 持久化 `site_update_mode=auto` 并**立即刷新**，之后检测到更新时静默刷新（toast 一句） |
| 防重复 | 同一次 build 只处理一次（跨重启记在 SharedPreferences）；对话框还开着时重复事件直接忽略；Activity finishing/destroyed 不弹 |

**客户端更新（APK 有新版本）**

| 环节 | 做法 |
| --- | --- |
| 注入脚本 | 页面加载约 4 秒后 `fetch('/api/site/download', { cache: 'no-store', credentials: 'omit' })`，JSON 原样交给 `QiNiaoNative.clientUpdate(json)` |
| 原生判断 | 取 `links[]` 里 `platform=android` 且 `url` 是 http(s) 的一条；没有 `version` 不提示；`version > versionName` 才提示（只比较数字段，`UpdateVersion` 纯逻辑有 JVM 测试） |
| 弹窗 | 「发现新版本」：当前版本 → 新版本、安装包大小、`note`；按钮 `更新 / 取消 / 跳过本次更新` |
| 跳过/取消 | 「跳过本次更新」持久化到 SharedPreferences（同版本永久不再提示）；「取消」只在本进程内不再提示同版本 |
| 下载 | `DownloadManager` → `getExternalFilesDir(DIRECTORY_DOWNLOADS)`，`application/vnd.android.package-archive`，可见通知；记录 `downloadId`（进程被杀后回前台仍可继续） |
| 校验 | 响应里有 `size` / `sha256` 时，下载完成后比对文件长度与 SHA-256，不一致删除并提示「校验失败」 |
| 安装 | 动态注册 `ACTION_DOWNLOAD_COMPLETE`（`ContextCompat.registerReceiver` + **`RECEIVER_EXPORTED`**：这是系统 DownloadProvider 发的广播，Android 13+ 用 `NOT_EXPORTED` 会收不到；接收器内部只认本地记录的 downloadId，所以暴露也安全），`onDestroy` 注销 → `getUriForDownloadedFile` + `ACTION_VIEW` |
| 授权回退 | Android 8+ 未允许「安装未知应用」时跳 `Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES`，保存 pending downloadId；`onResume` 检测到已授权就**重试一次安装**，仍拒绝则 Toast 提示稍后可在系统设置开启 |

Manifest 因此新增 `REQUEST_INSTALL_PACKAGES`；下载目录是应用私有外部目录，不需要存储权限。

### 加速（Cloudflare 节点优选）
站点走 Cloudflare 边缘，不同网络下最快的边缘 IP 差别很大。App 在应用内测速选优，
全程只影响自己的 WebView，**不修改系统 hosts / DNS**。

| 环节 | 做法 |
| --- | --- |
| 候选节点 | `assets/cf-nodes.txt`：Cloudflare 官方网段抽样 + 站点当前 A/AAAA 记录，IPv4/IPv6 混排共 69 个。每轮取 32 个并轮转，多轮覆盖全表 |
| ① TCP 握手 | 对 `IP:443` 并行 connect，超时 1500ms，并发 12（10~16 区间内） |
| ② HTTPS HEAD / TTFB | 对连通的 IP 发 `HEAD /`（SNI = `qiniao.us.ci`），记录首字节耗时；证书必须真的签给本站（SAN/CN 校验），状态码只收 2xx/3xx |
| ③ 抖动采样 | 对 TTFB 前 3 名各补测 3 次，按 `平均 TTFB + 0.6 × 标准差` 排序 |
| 硬上限 | 整轮 ≤ 3 秒（预留 150ms 收尾），超时就用已有结果排序 |
| 缓存 | 最优 IP + 时间戳 + 网络类型写入 SharedPreferences；**测速失败不清缓存** |

> 探测路径用 `/` 而不是 `/chat`：`/chat` 是前端路由，服务端回 404，拿它探测会把所有节点误杀。

**触发时机**：

- 冷启动时若「无缓存 / 缓存超过 1 小时 / 网络类型变了」→ 先显示读条（最多 3 秒）再进页面；缓存有效则直接进
- **读条期间实时显示最低延迟**（v76）：「最低延迟：123 ms」；还没有任何成功探测样本时显示「最低延迟：测量中…」。
  数据来自 `NodeScanner` 的进度回调（每拿到一个探测结果报一次 completed/requested/当前最低 TTFB），
  经 `NetworkTuner.ScanProgress` 切主线程更新 `scan_best`；**只做展示，不改算法/预算/选点**
- 进入后只在**网络切换**（Wi-Fi ↔ 蜂窝 ↔ 断网恢复）和**每隔 1 小时**静默复测
  （内部每 10 分钟查一次缓存是否过期，避免定时器与 TTL 同周期导致实际退化成 2 小时；后台不测，回前台补）
- 不会每次页面加载都测速；两次测速之间至少间隔 60 秒

**换节点有门槛**（`NodePolicy`）：新节点必须**同时**比当前节点快 25% 且快 30ms 才切换，
否则保持不动（避免边缘 IP 轻微波动就来回切）；网络切换后如果当前节点本轮探测失败，则立即切换。
后台复测确实换了节点时，会弹一条「已切换到更快的节点」。

**结果如何落到 WebView**：

- 通道用 `androidx.webkit` 的 `ProxyController`：只把 `qiniao.us.ci` / `www.qiniao.us.ci`
  的流量交给 `127.0.0.1` 上的本地 CONNECT 代理（反向 bypass），其它域名一律 `direct`（等价 `Dns.SYSTEM`）
- 代理只做「域名 → 优选 IP」的替换和字节转发；TLS、SNI、证书、HTTP/2、WebSocket
  全部由 WebView 与源站端到端完成，所以**证书校验正常、POST 不受影响**
- 优选 IP 连不上时该次请求自动回退系统解析，页面照常打开；WebView 不支持该特性时整体回退系统解析
- 测速层与覆盖层只通过「当前最优 IP 这个字符串」通信，代理的请求转发路径里没有任何测速逻辑

> **关于 `onResolveHostname`**：任务说明里提到的这个回调在 Android SDK 与 `androidx.webkit`
> 中都不存在（`android.webkit.WebViewClient` 到 API 34 没有任何 DNS 相关方法，
> `androidx.webkit:webkit` 1.14 也没有），WebView 进程的域名解析不对外开放。
> 因此这里用官方唯一可用的 `ProxyController` 通道实现同样效果（单通道，不存在两种覆盖同时启用），
> 并留了 `LocalProxy.NodeSource` 这个抽象——未来若官方提供 DNS 回调可以直接替换实现。

### 系统栏与外观
- 站点 `<meta name="theme-color">` 变化时同步状态栏/导航栏颜色，并按亮度自动切换图标明暗
- 启动页：品牌底色 `#0A0B0C` + 居中站点图标
- UA 追加 ` QiNiaoApp/1.0`；页面可通过 `window.QiNiaoNative.getInfo()` 拿到 `{versionName, foreground, platform, baseUrl}`

## 独立内嵌内核版（旧设备兼容）

常规 APK 使用 Android 系统 WebView；部分旧设备的系统 WebView 版本/实现较旧，可能无法完整加载现代站点资源。`embedded` / `embeddedBundled` 是独立分发 flavor（版本 1.0.1、独立 application ID），构建配置已引入 GeckoView 139 依赖，但当前只初始化 session，尚未接通站点 URL 加载、JS 注入和通知桥（见下方说明）。在补齐并做实机验证前，**不能把按当前源码构建的 embedded 包作为可用的内嵌版发布**，也不要把未验证的 flavor 标称为已内嵌 Chromium；AndroidX WebKit 仅是系统 WebView 的兼容 API，不包含 Chromium 二进制。集成后应复用本工程完整原生功能，包括 CF 节点测速优选、LocalProxy/ProxyController 隧道加速、通知、下载和自动更新；并在目标 Android 版本实机验证。下载配置需将该包作为独立的 Android 链接维护，不能覆盖源端链接。

源端 flavor 只使用系统 WebView，不依赖也不打包 GeckoView：GeckoView 初始化与 `engine_layer.xml` 位于 `app/src/gecko/{java,res}`，只由 `embedded` / `embeddedBundled` 的 `sourceSets` 引入；`source` flavor 使用 `app/src/source/java/.../EmbeddedEngine.java` 的空实现与 `src/main/res/layout/engine_layer.xml` 占位布局。此前 `MainActivity` 无条件引用 GeckoView 导致源端无法编译的问题已由此修正。

> 注意：当前 `embedded` / `embeddedBundled` 源码里的 GeckoView 只初始化了 session，尚未把站点 URL 交给 `GeckoSession` 加载（页面导航、JS 注入、通知桥仍接在 WebView 上）。在补齐这部分并做实机验证前，不要把按当前源码构建的 embedded 包当作可用的内嵌版发布。源端包不受影响。

构建命令：

```powershell
# 源端（系统 WebView；不包含 GeckoView）
& 'C:\Android\tools\gradle-8.9\bin\gradle.bat' -p L:\QiNiao\release\android assembleSourceRelease --console=plain
# 独立端打包目标：版本 1.0.1（当前仅内部产物，运行时未完成）
& 'C:\Android\tools\gradle-8.9\bin\gradle.bat' -p L:\QiNiao\release\android assembleEmbeddedRelease --console=plain
# 标记为内核随包的候选目标（实际集成内核运行时后才可对外称内嵌版）
& 'C:\Android\tools\gradle-8.9\bin\gradle.bat' -p L:\QiNiao\release\android assembleEmbeddedBundledRelease --console=plain
# 注意：assembleRelease 会构建全部 release flavor（含两个 embedded flavor），不是只构建源端。
```

本机环境：JDK 21、Android SDK（platform 34 / build-tools 34.0.0）、Gradle 8.9。

```powershell
node L:\QiNiao\scripts\prepare-client-assets.mjs --build v1.0.7
$env:JAVA_HOME = 'C:\Program Files\Zulu\zulu-21'
# 工程位于 release/android（/release 已被仓库根 .gitignore 忽略，多端产物不进 Git）
& 'C:\Android\tools\gradle-8.9\bin\gradle.bat' -p L:\QiNiao\release\android assembleRelease --console=plain
# 没有独立 gradle 安装时，用 wrapper 缓存里那份：
# & "$env:USERPROFILE\.gradle\wrapper\dists\gradle\1wpsdrqdf67a9f7y5l4sgn4bo\gradle-8.9\bin\gradle.bat" ...
```

- SDK 路径在 `local.properties`（`sdk.dir=C:\Android\sdk`）
- 依赖：`androidx.core:core:1.13.0`、`androidx.webkit:webkit:1.9.0`（document-start 注入 + ProxyController 代理覆盖）
- 构建前运行仓库根目录的 `scripts/prepare-client-assets.mjs`，生成内嵌站点资源和页面返回导航注入器（`qiniao-client-navigation.js`）；`qiniao-bridge.js` 是手工维护的注入脚本，不由该脚本生成 / 覆盖，改动直接随 APK 打包。
- v91 未读总数来自 Web 的 `document.title`：打包源端 / 内嵌 APK 前必须先用最终 Web 代码重新生成 `site-assets`，否则内嵌页面标题仍可能是旧的本地未读（不含公告 / 好友申请总数）。只改原生代码不会自动更新内嵌站点资源。

### 签名

- 密钥库：`keystore/qiniao-release.jks`，别名 `qiniao`，口令见 `keystore.properties`（两者都不入库；换机器请重新生成并同步修改）
- 自签名 APK，安装时若系统提示「未知来源」，按提示允许即可
- 校验：`apksigner verify --print-certs app/build/outputs/apk/source/release/app-source-release.apk`

### 调试

- debug 包（`assembleDebug`，包名带 `.debug` 后缀）开启 WebView 远程调试：Chrome 打开 `chrome://inspect` 即可看到页面
- 页面内设置 `window.QN_DEBUG = true` 后，桥接日志会打印到 logcat（`QiNiaoBridge`）与页面控制台
- 桥接逻辑自测：`node release/android/tools/bridge-test.mjs`（沙箱模拟 DOM/WebSocket，覆盖通知、去重、后台宽限计时与恢复、未读数、主题色、深链、blob 下载、站点更新和客户端更新；当前 262/262 通过）
- 未读通知状态（纯 JVM，不依赖 Android）：
  ```powershell
  javac -encoding UTF-8 -d out app/src/main/java/com/qiniao/ephemeral/MessageNotificationState.java app/src/test/java/com/qiniao/ephemeral/MessageNotificationStateHarness.java
  java -cp out com.qiniao.ephemeral.MessageNotificationStateHarness
  ```
  覆盖总数为权威值、活跃通知 / 聚合通知 / 角标载体状态、划掉后收敛、回前台保留总数与登出清零（当前 48/48 通过）；`MessageSyncPolicyHarness` / `MessageSyncHarness` 同时验证后台角标总数按标题 `99+` 口径夹到 99。
- 真实 Chromium 冒烟：`node release/android/tools/e2e-smoke.mjs --port 9333`（先用 Edge/Chrome 以 `--headless=new --remote-debugging-port=9333` 启动并打开 `about:blank`；可加 `--url http://127.0.0.1:3100/` 对本地站点跑）。它用 CDP 的 `Page.addScriptToEvaluateOnNewDocument` 模拟 document-start 注入，验证注入不受 CSP 影响、WS 钩子、未读角标、theme-color、blob 下载分块、站点更新被接管（preventDefault + 只报一次）、4 秒后的客户端更新检查（当前 22/22 通过）
- 更新版本逻辑（纯 JVM，不依赖 Android）：
  ```powershell
  javac -encoding UTF-8 -d out app/src/main/java/com/qiniao/ephemeral/UpdateVersion.java tools/jvm-harness/src/com/qiniao/ephemeral/UpdateHarness.java
  java -cp out com.qiniao.ephemeral.UpdateHarness
  ```
  覆盖版本规范化/比较（`1.0.10 > 1.0.9`、`1.0 == 1.0.0`）、下载地址白名单（拒绝 `javascript:` / `file:`）、安装包文件名与字节格式化（当前 38/38 通过）
- 桥接脚本版本：`window.__QN_BRIDGE__.version`（当前 `1.3.2`），`features` 会列出已安装的能力（含 `siteUpdate` / `clientUpdate`），排查时可先看它
- 加速状态：页面里 `window.QiNiaoNative.getInfo().accel` 可拿到
  `{mode, ip, port, net, cacheAgeMs, lastMs, probed, reachable, timedOut, pick, tunnelHits, fallbacks}`；
  `mode` 为 `proxy`（覆盖生效）/`pending`（还没装上）/`system`（WebView 不支持，已回退系统解析）/`off`
- 测速与代理的真实网络验收（不依赖 Android，直接跑 JVM）：
  ```powershell
  javac -encoding UTF-8 -d out app/src/main/java/com/qiniao/ephemeral/{Config,AccelConfig,NodeProbe,NodeScanner,LocalProxy,CfNodes,NodePolicy}.java tools/jvm-harness/src/com/qiniao/ephemeral/TunerHarness.java
  java -cp out com.qiniao.ephemeral.TunerHarness app/src/main/assets/cf-nodes.txt
  ```
  会真实测速 + 起本地代理 + 走 HTTPS/POST 验证证书与隧道（当前 16/16 通过）

## 已知限制

- 页面仍使用既有站点消息接口；Android 后台拉取通过原生会话交接和账号作用域游标完成，仅生成系统通知，不向消息服务 ACK，也不写入站点 IndexedDB
- 当前缺少 Firebase 应用配置、令牌注册 API 和服务端发送器，因此不能声称 FCM 端到端可用；客户端现有 token 获取/缓存代码不会将设备令牌注册到服务端
- 无可用 FCM 唤醒时，仅由 WorkManager 网络约束周期任务兜底，最小间隔 15 分钟且为非精确调度；Android、Doze 和厂商省电策略都可能延后执行，系统强行停止后需用户重新打开应用
- 用户登出或切换账号时会清除原生凭据并取消待执行同步；Worker 在网络请求、通知和游标提交前复核当前账号及令牌
- 启动器数字角标取决于 launcher 是否支持；前台不显示静默角标载体（回到应用时按原行为清空会话通知），切后台后由载体恢复当前未读总数。进程被系统回收后，旧进程留下的通知无法重建正文与数字，回到前台会清除，之后的新通知和载体按当前状态工作
- 后台 Worker 的未读计数在服务端支持 `GET /api/unread` 时对齐；旧服务端、接口返回非 JSON 或网络失败时静默退回标题 / 原有计数逻辑，不保证后台实时精确。当前 FCM 仅负责唤醒 Worker，不能端到端使用
- 通知权限被拒绝时同步与游标仍可推进，只是不显示系统通知；应用设置页可由用户主动打开电池优化指引，厂商后台管理需按设备系统设置处理
- 文件选择走系统文件选择器，未额外接「直接拍照」入口（相册/文件仍可选；页面内 `getUserMedia` 拍照可用）
- 备份/历史导出通过 blob 分块落盘，超大文件（>200MB）会被拒绝
- 站点 CSP 的 `connect-src` 不含 `blob:`，所以 blob 下载只能走 `URL.createObjectURL` 缓存这条路径（已实现）；若站点在 Worker/子帧里创建 blob URL 再下载，会退回被 CSP 拦截的 fetch 分支
- 节点优选切换后，**已经建立的连接/WebSocket 仍走旧 IP**，下次重连才生效（不为了换 IP 自动刷新页面，避免打断正在输入的内容）
- 代理覆盖依赖 WebView 的 `PROXY_OVERRIDE` + 反向 bypass（WebView 86+）；更老的 WebView 会整体回退系统解析，功能降级但不影响使用
- 候选节点表是内置的静态列表（Cloudflare 官方网段抽样），极端情况下某些 IP 可能临时不可用——测速会自动跳过它们
- **自动更新依赖站点配置**：`/api/site/download` 里 android 那条必须填 `version` 才会提示；不填 `sha256`/`size` 就只做「下载完直接装」，不做校验
- **「安装未知应用」是系统行为**：Android 8+ 首次安装新版本会跳系统设置页，授权后返回应用才会继续安装；用户拒绝时会提示，可在系统设置里手动开启后再点「更新」
- **更新包是自签名 APK**：与已安装版本签名一致才能覆盖安装；换签名的包会安装失败（需卸载重装，本地聊天记录会丢，重要数据请先导出备份）
- 站点刷新「是 / 不再询问」会清 WebView 的 HTTP 缓存并重载页面（内存里的会话状态会丢，聊天记录在 IndexedDB 里不受影响）

## 分发

- 工程目录：`L:\QiNiao\release\android`（`/release` 已被仓库根 `.gitignore` 忽略，多端产物不进 Git）
- 公开下载（GitHub Release，匿名可下）：
  https://github.com/LinlinMou/EPHEMERAL-releases/releases/download/android-v1.0.4/qiniao-1.0.4.apk
- 发布仓库：https://github.com/LinlinMou/EPHEMERAL-releases （只放安装包，源码仓库保持私有）
- 站点下载页由 `/api/admin/site/download` 配置，把上面的直链填到 `android` 平台即可；**填了 `version`（1.0.4）客户端才会提示更新**，`size` / `sha256` 填了就会被校验

## 验收

- 静态验收与设备 QA 清单见 [docs/qa-checklist.md](docs/qa-checklist.md)（含风险清单与逐项复跑命令）
- 本轮构建产物（2026-12-25）：`qiniao-1.0.11.apk`（4,448,827 B，SHA-256 `dd7f1ebe570cb04ebb8e15e60e30592c34319ecdd69f2008d142a1b0a5aba15f`，versionCode 12，源端已签名）；`qiniao-embedded-1.0.1.apk`（169,707,009 B，SHA-256 `453fc545ee0e250bdc376f160b20f07192c12572fd435ee70fc35f4f79596dd1`，versionCode 101，**仅内部产物**；GeckoView 运行时未完成，不对外发布）
- 测试：桥接单测 262/262；真实 Chromium 冒烟 22/22；更新版本逻辑 JVM 验收 38/38；测速+代理 JVM 验收（含测速进度回调断言；节点选择一项依赖本机到 Cloudflare 边缘的可达性，网络受限时会失败，属环境问题）；未读通知状态 JVM 验收 48/48；`MessageSyncHarness` 552/552（含角标总数 99 上限）
- 没有连接真机（`adb devices` 为空），安装/运行行为仍需按 QA 清单（BG-01~BG-15、UN-01~UN-11）在设备上验证

## 目录结构

```
release/android/
├─ app/src/main/
│  ├─ AndroidManifest.xml
│  ├─ assets/inject/qiniao-bridge.js     # 注入脚本（通知/未读/主题色/blob 下载）
│  ├─ assets/cf-nodes.txt                # Cloudflare 候选节点表
│  ├─ java/com/qiniao/ephemeral/
│  │  ├─ MainActivity.java               # WebView 壳与生命周期
│  │  ├─ NativeBridge.java               # JS 接口 + blob 落盘 + 站点/客户端更新回调
│  │  ├─ UpdateVersion.java              # 更新版本比较 / URL 白名单 / 文件名（纯逻辑，JVM 可测）
│  │  ├─ NotificationCenter.java         # 通知渠道、会话 / 聚合通知与静默角标载体
│  │  ├─ MessageNotificationState.java   # 通知未读总数 / 活跃会话状态（纯逻辑，JVM 可测）
│  │  ├─ QiNiaoMessagingService.java      # FCM data-only 唤醒接收器
│  │  ├─ MessageSyncWorker.java           # 有界、鉴权、游标增量同步
│  │  ├─ SyncCoordinator.java             # 推送串行队列与 15 分钟周期兜底
│  │  ├─ MessageSyncCursor.java           # 同步游标比较与校验
│  │  ├─ MessageSyncPolicy.java           # 超时、页数、重试与宽限期限制
│  │  ├─ SessionTokenVault.java           # Keystore 加密会话
│  │  ├─ SyncStateStore.java              # 账号作用域同步游标
│  │  ├─ PushProvider.java                # 推送提供商抽象
│  │  ├─ FcmPushProvider.java             # 可选 Firebase token 提供商
│  │  ├─ PushTokenStore.java              # 本机推送令牌缓存
│  │  ├─ AppVisibility.java               # 前后台同步互斥标记
│  │  ├─ ShellWebViewClient.java         # 导航/错误/渲染进程回收
│  │  ├─ ShellChromeClient.java          # 文件选择/权限/全屏/弹窗
│  │  ├─ QiNiaoApp.java                  # Application（进程级启动加速）
│  │  ├─ NetworkTuner.java               # 测速调度（启动/换网/每小时/读条）
│  │  ├─ NodeScanner.java                # 一轮并行测速（3s 预算 + 抖动 + 排序）
│  │  ├─ NodeProbe.java                  # 单节点 TCP → TLS(证书) → TTFB
│  │  ├─ NodePolicy.java                 # 换/不换节点判定
│  │  ├─ NodeStore.java                  # 最优节点缓存
│  │  ├─ NodeCatalog.java                # 候选表加载
│  │  ├─ CfNodes.java                    # 候选表解析/轮转
│  │  ├─ NetworkWatcher.java             # 默认网络切换监听
│  │  ├─ LocalProxy.java                 # 本地 CONNECT 代理（域名→优选 IP）
│  │  ├─ ProxyOverrideInstaller.java     # ProxyController 覆盖安装
│  │  ├─ AccelConfig.java                # 加速参数
│  │  └─ Config.java
│  └─ res/                               # 图标、启动页、布局、文案
├─ app/src/gecko/{java,res}/              # 仅 embedded / embeddedBundled 使用的 GeckoView 初始化与布局
├─ app/src/source/java/                   # source flavor 的 EmbeddedEngine 空实现（系统 WebView-only）
├─ tools/bridge-test.mjs
├─ tools/e2e-smoke.mjs
├─ tools/jvm-harness/                    # 测速+代理、更新版本逻辑、同步与未读状态的 JVM 验收
├─ keystore/  keystore.properties
└─ build.gradle  settings.gradle  gradle.properties  local.properties
```