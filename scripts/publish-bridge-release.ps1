param(
  [string]$Repo = 'LinlinMou/EPHEMERAL-releases',
  [string]$Version = '1.4.6',
  [switch]$DesktopOnly,
  [switch]$WindowsOnly
)

$ErrorActionPreference = 'Stop'
$releaseRoot = Split-Path $PSScriptRoot -Parent
$manifestPath = Join-Path $PSScriptRoot 'bridge-release-manifest.json'
$uploadScript = Join-Path $PSScriptRoot 'upload-asset.mjs'
$verifyScript = Join-Path $PSScriptRoot 'verify-bridge-package.mjs'

$targets = @(
  @{
    Platform = 'win'
    Tag = "bridge-windows-v$Version"
    Name = "栖鸟桥 Windows $Version"
    Files = @(
      (Join-Path $releaseRoot "windows-bridge\dist-v$Version\qiniao-bridge-$Version-win-portable.exe"),
      (Join-Path $releaseRoot "windows-bridge\dist-v$Version\qiniao-bridge-$Version-win-setup.exe")
    )
    Notes = @(
      '栖鸟桥 Windows 客户端：本机运行，把 OneBot WS 接入栖鸟平台。',
      '',
      '- 修复 Windows 任务栏仍显示 Electron 默认图标、右键名称仍为“Electron”：exe 嵌入栖鸟叶子图标，并为窗口显式写入任务栏身份（应用 ID、图标、名称、重启命令）',
      '- 修复启动依赖：保留运行时 ws@8.18.3；发布前验证 app.asar 的 require()；',
      '- **100 MiB 文件**：客户端与服务端支持最高 144 MiB 的完整文本帧，容纳 base64 编码及 JSON。',
      '- **反向**：本机连 AstrBot 的反向 WS 服务端（默认 ws://127.0.0.1:8780/ws）【例如：AstrBot】',
      '- **正向**：本机监听端口，等 MaiBot 这类正向 WS 客户端连入【例如：MaiBot】',
      '- Cloudflare 优选加速（只替换 wss:// 平台域名的解析 IP，TLS/SNI 不变）',
      '- 托盘常驻 / 开机自启（默认关）',
      '- **关闭按钮行为可设置**：每次询问 / 隐藏到托盘 / 退出栖鸟桥',
      '- **应用内卸载**：清理程序文件、开机自启、协议注册，可选删除本地配置与配对',
      '- 撤销配对时通知服务端删除设备记录',
      '- 桥页面可通过 qiniao-bridge:// 深链拉起客户端',
      '- 断线自动重连，状态与日志回传桥页面',
      '- 状态上报覆盖 DNS、连接及响应读取的总时限；重新配对会忽略旧令牌的迟到结果',
      '- **自动更新**：检查新版本，下载后校验 SHA-256，Windows 静默安装并重启',
      '',
      '安装版推荐日常使用；portable 免安装，双击即用。'
    )
  },
  @{
    Platform = 'linux'
    Tag = "bridge-linux-v$Version"
    Name = "栖鸟桥 Linux $Version"
    Files = @(
      (Join-Path $releaseRoot "linux-bridge\dist-v$Version\qiniao-bridge-$Version-linux-x64.tar.gz")
    )
    Notes = @(
      '栖鸟桥 Linux x64 客户端（Electron）。',
      '',
      '支持 100 MiB 实际文件经 base64 与 JSON 的 144 MiB 文本帧预算转发。',
      '解压后运行 `qiniao-bridge`（或 `./qiniao-bridge`）；首次运行注册 qiniao-bridge:// 协议。',
      '需要图形会话与 libgtk；无托盘环境时窗口内提供全部操作。',
      '- 状态上报覆盖 DNS、连接及响应读取的总时限；重新配对会忽略旧令牌的迟到结果',
      '- **自动更新**：检查新版本，下载后校验 SHA-256；deb 交给系统安装器，tar.gz 尝试替换并重启'
    )
  },
  @{
    Platform = 'android'
    Tag = "bridge-android-v$Version"
    Name = "栖鸟桥 Android $Version"
    Files = @(
      (Join-Path $releaseRoot "android-bridge\app\build\outputs\apk\release\qiniao-bridge-$Version-android.apk")
    )
    Notes = @(
      '栖鸟桥 Android 客户端（Android 7.0+）。',
      '',
      '支持 100 MiB 实际文件经 base64 与 JSON 的 144 MiB 文本帧预算转发。',
      '保留平台与反向 WebSocket 腿的 TLS 证书校验、断线重连和安全存储。',
      'APK 使用与 v1.3.0 相同的签名证书，可覆盖升级并保留配对。'
    )
  }
)

if ($WindowsOnly) { $targets = @($targets | Where-Object { $_.Platform -eq 'win' }) }
if ($DesktopOnly) { $targets = @($targets | Where-Object { $_.Platform -ne 'android' }) }
if ($targets.Count -eq 0) { throw '没有匹配的发布目标' }

function Get-GitHubToken {
  $env:GIT_TERMINAL_PROMPT = '0'
  $env:GCM_INTERACTIVE = 'Never'
  $raw = ("protocol=https`nhost=github.com`n`n" | git credential fill 2>$null | Out-String)
  $line = ($raw -split "`n" | Where-Object { $_ -match '^password=' } | Select-Object -First 1)
  $token = if ($line) { $line.Substring(9).Trim() } else { '' }
  $raw = $null
  $line = $null
  if (-not $token) { throw '无法从 Windows Credential Manager 取得 GitHub 凭据' }
  return $token
}

function Invoke-GitHubJson {
  param([string]$Method, [string]$Uri, [hashtable]$Headers, [object]$Body = $null)
  $request = @{ Method = $Method; Uri = $Uri; Headers = $Headers; TimeoutSec = 60; ErrorAction = 'Stop' }
  if ($null -ne $Body) {
    $request.ContentType = 'application/json; charset=utf-8'
    $request.Body = [System.Text.Encoding]::UTF8.GetBytes(($Body | ConvertTo-Json -Depth 20 -Compress))
  }
  return Invoke-RestMethod @request
}

function Get-ApiStatus {
  param($ErrorRecord)
  try {
    if ($ErrorRecord.Exception.Response -and $ErrorRecord.Exception.Response.StatusCode) {
      return [int]$ErrorRecord.Exception.Response.StatusCode
    }
  } catch { }
  return 0
}

function Get-ReleaseByTag {
  param([string]$Tag, [string]$Name, [hashtable]$Headers)
  $page = 1
  do {
    $releases = Invoke-GitHubJson -Method Get -Uri "https://api.github.com/repos/$Repo/releases?per_page=100&page=$page" -Headers $Headers
    $tagMatches = @()
    foreach ($candidate in $releases) {
      $isTargetTag = $candidate.tag_name -eq $Tag
      $isEmptyOrphan = $candidate.draft -and $candidate.name -eq $Name -and $candidate.tag_name -like 'untagged-*' -and @($candidate.assets).Count -eq 0
      if ($isTargetTag -or $isEmptyOrphan) { $tagMatches += $candidate }
    }
    if ($tagMatches.Count -gt 1) { throw ("找到重复的 Release 标签或空草稿：" + $Tag) }
    if ($tagMatches.Count -eq 1) { return $tagMatches[0] }
    $page += 1
  } while ($releases.Count -ge 100)
  return $null
}

function Get-AssetFileInfo {
  param([string]$Path)
  $item = Get-Item -LiteralPath $Path -ErrorAction Stop
  return [pscustomobject]@{
    Path = $Path
    Name = $item.Name
    Size = [long]$item.Length
    Sha256 = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
  }
}

function New-ReleaseBody {
  param([object]$Target, [object[]]$AssetFiles)
  $lines = @($Target.Notes)
  $lines += ''
  $lines += '## 附件与 SHA-256'
  $lines += ''
  foreach ($asset in $AssetFiles) {
    $lines += ('- `' + $asset.Name + '` — ' + $asset.Size + ' bytes — SHA-256: `' + $asset.Sha256 + '`')
  }
  return ($lines -join "`n")
}

function Assert-UploadedAsset {
  param([object]$Remote, [object]$Local)
  if ($Remote.state -ne 'uploaded') {
    throw ("附件状态不是 uploaded：" + $Local.Name + "（" + $Remote.state + "）")
  }
  if ([long]$Remote.size -ne [long]$Local.Size) {
    throw ("远端附件大小不匹配：" + $Local.Name)
  }
  $expectedDigest = 'sha256:' + $Local.Sha256
  if (-not $Remote.digest -or -not [string]::Equals([string]$Remote.digest, $expectedDigest, [StringComparison]::OrdinalIgnoreCase)) {
    throw ("远端附件 SHA-256 不匹配或 API 未返回 digest：" + $Local.Name)
  }
}

function Assert-ReleaseNotes {
  param([object]$Release, [object[]]$AssetFiles)
  $notes = ([string]$Release.body).Replace("`r`n", "`n").Replace("`r", "`n")
  foreach ($asset in $AssetFiles) {
    $expectedLine = '- `' + $asset.Name + '` — ' + $asset.Size + ' bytes — SHA-256: `' + $asset.Sha256 + '`'
    if (-not $notes.Contains($expectedLine)) {
      throw ("Release notes 缺少准确的附件 SHA-256 记录：" + $asset.Name)
    }
  }
}

$token = Get-GitHubToken
$headers = @{
  Authorization = "token $token"
  Accept = 'application/vnd.github+json'
  'User-Agent' = 'QiNiao-Bridge-Release'
  'X-GitHub-Api-Version' = '2022-11-28'
}
$token = $null

if (-not (Test-Path -LiteralPath $uploadScript -PathType Leaf)) { throw '缺少附件上传脚本' }
if (-not (Test-Path -LiteralPath $verifyScript -PathType Leaf)) { throw '缺少 app.asar 依赖验证脚本' }
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw '缺少现有 Release 清单，拒绝覆盖创建' }

$previousJson = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$previousManifest = @()
foreach ($previousAsset in $previousJson) { $previousManifest += $previousAsset }
$manifest = @()
foreach ($target in $targets) {
  $appAsarPath = if ($target.Platform -eq 'win') {
    Join-Path $releaseRoot "windows-bridge\dist-v$Version\win-unpacked\resources\app.asar"
  } else {
    Join-Path $releaseRoot "linux-bridge\dist-v$Version\linux-unpacked\resources\app.asar"
  }
  if (-not (Test-Path -LiteralPath $appAsarPath -PathType Leaf)) { throw ("缺少待验证的 app.asar：" + $appAsarPath) }
  & node $verifyScript $appAsarPath
  if ($LASTEXITCODE -ne 0) { throw ("app.asar 运行依赖验证失败：" + $target.Platform) }

  $assetFiles = @()
  foreach ($path in $target.Files) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw ("缺少必须发布的产物：" + $path) }
    $assetFiles += Get-AssetFileInfo -Path $path
  }

  $body = New-ReleaseBody -Target $target -AssetFiles $assetFiles
  $release = Get-ReleaseByTag -Tag $target.Tag -Name $target.Name -Headers $headers
  if ($null -eq $release) {
    $release = Invoke-GitHubJson -Method Post -Uri "https://api.github.com/repos/$Repo/releases" -Headers $headers -Body @{
      tag_name = $target.Tag
      target_commitish = 'main'
      name = $target.Name
      body = $body
      draft = $true
      prerelease = $false
    }
    Write-Output ("已创建 Release 草稿：" + $release.html_url)
  } else {
    $isEmptyRecoveryDraft = $release.draft -and $release.name -eq $target.Name -and $release.tag_name -like 'untagged-*' -and @($release.assets).Count -eq 0
    if ($release.tag_name -ne $target.Tag -and -not $isEmptyRecoveryDraft) { throw ("Release 标签不匹配：" + $target.Tag) }
    if (-not $release.draft) {
      Assert-ReleaseNotes -Release $release -AssetFiles $assetFiles
      foreach ($asset in $assetFiles) {
        $assetMatches = @($release.assets | Where-Object { $_.name -eq $asset.Name })
        if ($assetMatches.Count -ne 1) { throw ("公开 Release 附件缺失或重复：" + $asset.Name) }
        Assert-UploadedAsset -Remote $assetMatches[0] -Local $asset
        $manifest += [pscustomobject]@{
          tag = $target.Tag
          name = $asset.Name
          size = $asset.Size
          sha256 = $asset.Sha256
          url = "https://github.com/$Repo/releases/download/$($target.Tag)/$($asset.Name)"
          proxy = "https://v4.gh-proxy.org/https://github.com/$Repo/releases/download/$($target.Tag)/$($asset.Name)"
        }
      }
      Write-Output ("已校验并复用公开 Release：" + $release.html_url)
      continue
    }
    $release = Invoke-GitHubJson -Method Patch -Uri "https://api.github.com/repos/$Repo/releases/$($release.id)" -Headers $headers -Body @{ tag_name = $target.Tag; target_commitish = 'main'; name = $target.Name; body = $body }
    if ($release.tag_name -ne $target.Tag) { throw ("更新草稿后标签仍不匹配：" + $target.Tag) }
    Write-Output ("更新已有 Release 草稿：" + $release.html_url)
  }

  foreach ($asset in $assetFiles) {
    $assetMatches = @($release.assets | Where-Object { $_.name -eq $asset.Name })
    if ($assetMatches.Count -gt 1) { throw ("Release 中存在重复附件名：" + $asset.Name) }
    if ($assetMatches.Count -eq 1) { Assert-UploadedAsset -Remote $assetMatches[0] -Local $asset }
    else {
      Write-Output ("上传 " + $asset.Name + "（" + $asset.Size + " B，SHA-256 " + $asset.Sha256 + "）…")
      & node $uploadScript --tag $target.Tag --release-id $release.id --file $asset.Path --repo $Repo
      if ($LASTEXITCODE -ne 0) { throw ("上传失败：" + $asset.Name) }
    }
  }

  $verified = $null
  for ($attempt = 1; $attempt -le 5; $attempt++) {
    $verified = Get-ReleaseByTag -Tag $target.Tag -Name $target.Name -Headers $headers
    if ($verified -and @($verified.assets).Count -ge $assetFiles.Count) { break }
    Start-Sleep -Seconds 2
  }
  if ($null -eq $verified) { throw ("上传后无法读取 Release：" + $target.Tag) }
  if (-not $verified.draft) { throw ("Release 草稿意外变为公开：" + $target.Tag) }
  foreach ($asset in $assetFiles) {
    $assetMatches = @($verified.assets | Where-Object { $_.name -eq $asset.Name })
    if ($assetMatches.Count -ne 1) { throw ("上传后附件缺失或重复：" + $asset.Name) }
    Assert-UploadedAsset -Remote $assetMatches[0] -Local $asset
  }
  Assert-ReleaseNotes -Release $verified -AssetFiles $assetFiles
  Write-Output ("草稿附件校验通过：" + $target.Tag)

  $release = Invoke-GitHubJson -Method Patch -Uri "https://api.github.com/repos/$Repo/releases/$($verified.id)" -Headers $headers -Body @{ draft = $false; tag_name = $target.Tag; target_commitish = 'main' }
  if ($release.draft) { throw ("Release 未成功公开：" + $target.Tag) }
  $published = Get-ReleaseByTag -Tag $target.Tag -Name $target.Name -Headers $headers
  if ($null -eq $published -or $published.draft) { throw ("正式发布后的 Release 校验失败：" + $target.Tag) }
  Assert-ReleaseNotes -Release $published -AssetFiles $assetFiles
  foreach ($asset in $assetFiles) {
    $assetMatches = @($published.assets | Where-Object { $_.name -eq $asset.Name })
    if ($assetMatches.Count -ne 1) { throw ("正式发布后附件缺失或重复：" + $asset.Name) }
    Assert-UploadedAsset -Remote $assetMatches[0] -Local $asset
    $manifest += [pscustomobject]@{
      tag = $target.Tag
      name = $asset.Name
      size = $asset.Size
      sha256 = $asset.Sha256
      url = "https://github.com/$Repo/releases/download/$($target.Tag)/$($asset.Name)"
      proxy = "https://v4.gh-proxy.org/https://github.com/$Repo/releases/download/$($target.Tag)/$($asset.Name)"
    }
  }
  Write-Output ("已正式发布并复核：" + $published.html_url)
}

$replacementKeys = @{}
foreach ($asset in $manifest) { $replacementKeys["$($asset.tag)|$($asset.name)"] = $true }
foreach ($previousAsset in $previousManifest) {
  $key = "$($previousAsset.tag)|$($previousAsset.name)"
  if (-not $replacementKeys.ContainsKey($key)) { $manifest += $previousAsset }
}
$manifest | ConvertTo-Json -Depth 5 | ForEach-Object {
  [System.IO.File]::WriteAllText($manifestPath, $_ + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))
}
Write-Output ("清单已更新并保留历史产物：" + $manifestPath)
$manifest | Format-Table tag, name, size, sha256, proxy -AutoSize | Out-String | Write-Output
