param(
  [string]$Repo = 'LinlinMou/EPHEMERAL-releases',
  [string]$Version = '1.0.3',
  [string]$Tag = 'windows-v1.0.3',
  [string]$Target = 'main'
)

$ErrorActionPreference = 'Stop'
$assets = @(
  (Join-Path $PSScriptRoot "..\dist\qiniao-$Version-portable.exe"),
  (Join-Path $PSScriptRoot "..\dist\qiniao-$Version-setup.exe")
)

function Get-GitHubToken {
  $env:GIT_TERMINAL_PROMPT = '0'
  $env:GCM_INTERACTIVE = 'Never'
  $credential = ("protocol=https`nhost=github.com`n`n" | git credential fill 2>$null)
  $token = $credential |
    Where-Object { $_ -match '^password=' } |
    ForEach-Object { $_ -replace '^password=', '' } |
    Select-Object -First 1
  if (-not $token) { throw '无法从 Windows Credential Manager 取得 GitHub 凭据' }
  return $token
}

function Invoke-GitHubJson {
  param(
    [string]$Method,
    [string]$Uri,
    [hashtable]$Headers,
    [object]$Body = $null
  )
  $requestArgs = @{
    Method = $Method
    Uri = $Uri
    Headers = $Headers
  }
  if ($null -ne $Body) {
    $json = $Body | ConvertTo-Json -Depth 20 -Compress
    $requestArgs.ContentType = 'application/json; charset=utf-8'
    $requestArgs.Body = [System.Text.Encoding]::UTF8.GetBytes($json)
  }
  return Invoke-RestMethod @requestArgs
}

$token = Get-GitHubToken
$headers = @{
  Authorization = "token $token"
  Accept = 'application/vnd.github+json'
  'User-Agent' = 'QiNiao-Release'
}

$portableFile = $assets[0]
$setupFile = $assets[1]
foreach ($file in $assets) {
  if (-not (Test-Path -LiteralPath $file)) { throw "附件不存在：$file" }
}
$portableHash = (Get-FileHash -LiteralPath $portableFile -Algorithm SHA256).Hash
$setupHash = (Get-FileHash -LiteralPath $setupFile -Algorithm SHA256).Hash

$user = Invoke-GitHubJson -Method Get -Uri 'https://api.github.com/user' -Headers $headers
Write-Output ("GitHub 用户：" + $user.login)

$release = $null
try {
  $release = Invoke-GitHubJson -Method Get -Uri "https://api.github.com/repos/$Repo/releases/tags/$Tag" -Headers $headers
  Write-Output ("复用已有 Release：" + $release.html_url)
} catch {
  if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 404) {
    $body = @(
      "栖鸟 Windows 桌面客户端 $Version。",
      '',
      '把 https://qiniao.us.ci/chat 装进 Windows 桌面壳：启动先做 Cloudflare 边缘节点测速，选综合最低节点，仅对本应用 Session 应用本地 CONNECT 代理，再加载聊天页。',
      '',
      '## 本次更新',
      '',
      '- 修复关闭主窗口后“托盘图标消失、进程却还在运行”：不再在 BrowserWindow 的 close 事件栈内同步调用 app.quit()，而是延后到下一轮事件循环，确保 before-quit → will-quit 完整走完；',
      '- 托盘图标改为在 will-quit 阶段才销毁，进程还活着时托盘一定还在，不再出现状态不一致；',
      '- 保留 1.0.2 的托盘高对比图标、单实例唤醒、独立桥窗口和安装向导。',
      '',
      '### 1.0.2',
      '',
      '- 托盘图标改用 32×32 透明 PNG（亮绿底白色叶子），修复深色任务栏下图标不可见；',
      '- 托盘左键/双击都显示主窗口；',
      '- 单实例：服务运行中再次双击 exe 直接唤醒已有实例，第二实例不再初始化 Chromium 缓存/报错；',
      '- 桥接页（/bridge/{botId}）改为独立桥接窗口：主窗口保持 /chat，桥窗口单独出现在任务栏；',
      '- 修复桥接页 beforeunload 导致窗口无法关闭：主进程用 will-prevent-unload 接管，确认后正常关闭/刷新；',
      '- 桥窗口使用 backgroundThrottling:false，切后台/最小化时心跳不被节流；',
      '- 安装包改为 assisted NSIS 向导：许可协议 → 安装范围 → 安装路径 → 完成页可选桌面快捷方式；',
      '- 安装目录内提供 Uninstall 栖鸟.exe，开始菜单增加“卸载栖鸟”，卸载时清理快捷方式。',
      '',
      '## 附件',
      '',
      "- ``qiniao-$Version-portable.exe``：免安装单文件，双击直接运行（每次启动需自解压，较慢）",
      "- ``qiniao-$Version-setup.exe``：单文件 NSIS 安装向导，安装后启动更快，推荐日常使用",
      '',
      '## 功能',
      '',
      '- 启动独立测速窗口：进度条、当前最低节点、任务栏进度',
      '- 最优 IP 应用到应用内 Session，不修改系统 hosts/DNS，不提权',
      '- 主窗口加载 /chat；站外链接交给系统浏览器',
      '- 托盘：显示主窗口 / 重新测速 / 退出',
      '- 首次关闭确认（最小化到托盘 / 退出 / 不再询问）',
      '- Windows Toast 通知 + 点击唤起 + 任务栏闪烁',
      '- 窗口尺寸/位置、退出偏好、最优节点缓存写入 userData',
      '',
      '## SHA-256',
      '',
      "- portable：``$portableHash``",
      "- setup：``$setupHash``"
    ) -join "`n"
    $release = Invoke-GitHubJson -Method Post -Uri "https://api.github.com/repos/$Repo/releases" -Headers $headers -Body @{
      tag_name = $Tag
      target_commitish = $Target
      name = "栖鸟 Windows $Version · 修复关闭后进程残留"
      body = $body
      draft = $false
      prerelease = $false
    }
    Write-Output ("已创建 Release：" + $release.html_url)
  } else {
    throw
  }
}

[System.Net.ServicePointManager]::Expect100Continue = $false
Add-Type -AssemblyName System.Net.Http

$client = New-Object System.Net.Http.HttpClient
$client.Timeout = [TimeSpan]::FromHours(2)
$client.DefaultRequestHeaders.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('token', $token)
$client.DefaultRequestHeaders.UserAgent.ParseAdd('QiNiao-Release')
$client.DefaultRequestHeaders.ExpectContinue = $false

$existing = @{}
foreach ($asset in $release.assets) { $existing[$asset.name] = $asset }

foreach ($file in $assets) {
  if (-not (Test-Path -LiteralPath $file)) { throw "附件不存在：$file" }
  $name = [System.IO.Path]::GetFileName($file)
  if ($existing.ContainsKey($name)) {
    Write-Output ("跳过已存在附件：" + $name)
    continue
  }
  $size = (Get-Item -LiteralPath $file).Length
  Write-Output ("上传 " + $name + "（" + $size + " B）…")
  $stream = [System.IO.File]::OpenRead($file)
  try {
    $content = New-Object System.Net.Http.StreamContent($stream)
    $content.Headers.ContentType = New-Object System.Net.Http.Headers.MediaTypeHeaderValue('application/octet-stream')
    $url = "https://uploads.github.com/repos/$Repo/releases/$($release.id)/assets?name=$([Uri]::EscapeDataString($name))"
    $response = $client.PostAsync($url, $content).GetAwaiter().GetResult()
    $text = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    if (-not $response.IsSuccessStatusCode) {
      throw ("上传失败 HTTP " + [int]$response.StatusCode + "：" + $text)
    }
    $asset = $text | ConvertFrom-Json
    Write-Output ("已上传：" + $asset.browser_download_url)
  } finally {
    if ($content) { $content.Dispose() }
    $stream.Dispose()
  }
}

$final = Invoke-GitHubJson -Method Get -Uri "https://api.github.com/repos/$Repo/releases/tags/$Tag" -Headers $headers
Write-Output ("Release：" + $final.html_url)
Write-Output ("附件数：" + $final.assets.Count)
foreach ($asset in $final.assets) {
  Write-Output (" - " + $asset.name + " · " + $asset.size + " B · " + $asset.browser_download_url)
}
$client.Dispose()