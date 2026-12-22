param(
  [string]$Repo = 'LinlinMou/EPHEMERAL-releases',
  [string]$Version = '1.0.3',
  [string]$Tag = 'linux-v1.0.3',
  [string]$Target = 'main'
)

$ErrorActionPreference = 'Stop'
$assets = @(
  (Join-Path $PSScriptRoot "..\dist\qiniao-$Version-linux-x64.tar.gz"),
  (Join-Path $PSScriptRoot "..\dist\qiniao-$Version-linux-x64.deb")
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

$tarFile = $assets[0]
$debFile = $assets[1]
foreach ($file in $assets) {
  if (-not (Test-Path -LiteralPath $file)) { throw "附件不存在：$file" }
}
$tarHash = (Get-FileHash -LiteralPath $tarFile -Algorithm SHA256).Hash
$debHash = (Get-FileHash -LiteralPath $debFile -Algorithm SHA256).Hash
$tarName = [System.IO.Path]::GetFileName($tarFile)
$debName = [System.IO.Path]::GetFileName($debFile)

$user = Invoke-GitHubJson -Method Get -Uri 'https://api.github.com/user' -Headers $headers
Write-Output ("GitHub 用户：" + $user.login)

$release = $null
try {
  $release = Invoke-GitHubJson -Method Get -Uri "https://api.github.com/repos/$Repo/releases/tags/$Tag" -Headers $headers
  Write-Output ("复用已有 Release：" + $release.html_url)
} catch {
  if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 404) {
    $body = @(
      "栖鸟 Linux 桌面客户端 $Version（x64）。",
      '',
      '把 https://qiniao.us.ci/chat 装进 Linux 桌面壳：启动先做 Cloudflare 边缘节点测速，选综合最低节点，仅对本应用 Session 应用本地 CONNECT 代理，再加载聊天页。',
      '',
      '## 本次发布',
      '',
      '- 首个 Linux x64 套壳，与 Windows 1.0.3 同源（Electron 45.6.1）；',
      '- 提供 `tar.gz` 解压即用版和 Debian/Ubuntu `.deb` 安装包；',
      '- Linux 托盘（StatusNotifier / AppIndicator）、独立桥窗口、系统通知、单实例唤醒、关闭确认全部保留；',
      '- 启动器自动处理 Chromium setuid sandbox：deb 安装使用沙箱，tar.gz 解压版自动回退 `--no-sandbox`；',
      '- 不修改系统 hosts / DNS / 系统代理，不提权，代理只作用于本应用 Session。',
      '',
      '## 下载',
      '',
      "- ``$tarName``：解压后执行 ``./qiniao``；需要菜单入口可运行 ``./install-desktop.sh``",
      "- ``$debName``：``sudo apt install ./$debName``，安装后命令 ``qiniao``",
      '',
      '## 功能',
      '',
      '- 启动独立测速窗口：进度条、当前最低节点、任务栏进度',
      '- 最优 IP 应用到应用内 Session，不修改系统 hosts/DNS，不提权',
      '- 主窗口加载 /chat；站外链接交给系统浏览器',
      '- 托盘：显示主窗口 / 重新测速 / 退出',
      '- 首次关闭确认（最小化到托盘 / 退出 / 不再询问）',
      '- Linux 桌面通知 + 点击唤起（依赖 libnotify / 通知守护进程）',
      '- 桥接页 /bridge/{botId} 在独立窗口打开，主窗口保持 /chat',
      '- 窗口尺寸/位置、退出偏好、最优节点缓存写入 ~/.config/栖鸟/qiniao-desktop.json',
      '',
      '## Linux 说明',
      '',
      '- 需要 x64 glibc 桌面发行版；Electron 常规运行库（GTK3、NSS、GBM、ALSA 等）；',
      '- GNOME 托盘图标需要 AppIndicator / KStatusNotifierItem 扩展；',
      '- 未做代码签名；tar.gz 解压版没有系统菜单/卸载记录，deb 版由 apt 管理；',
      '- 当前不提供 AppImage / arm64。',
      '',
      '## SHA-256',
      '',
      "- tar.gz：``$tarHash``",
      "- deb：``$debHash``"
    ) -join "`n"
    $release = Invoke-GitHubJson -Method Post -Uri "https://api.github.com/repos/$Repo/releases" -Headers $headers -Body @{
      tag_name = $Tag
      target_commitish = $Target
      name = "栖鸟 Linux $Version · 首个 x64 套壳"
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