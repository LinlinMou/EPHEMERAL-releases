param(
  [Parameter(Mandatory = $true)][string]$Tag,
  [Parameter(Mandatory = $true)][string]$File
)

$ErrorActionPreference = 'Stop'
$Repo = 'LinlinMou/EPHEMERAL-releases'
if (-not (Test-Path -LiteralPath $File)) { throw "文件不存在：$File" }
$name = [IO.Path]::GetFileName($File)
$size = (Get-Item -LiteralPath $File).Length

$env:GIT_TERMINAL_PROMPT = '0'
$raw = ("protocol=https`nhost=github.com`n`n" | git credential fill 2>$null | Out-String)
$token = ($raw -split "`n" | Where-Object { $_ -match '^password=' } | ForEach-Object { $_ -replace '^password=', '' } | Select-Object -First 1)
if (-not $token) { throw '无法取得 GitHub 凭据' }
$headers = @{ Authorization = "token $token"; Accept = 'application/vnd.github+json'; 'User-Agent' = 'QiNiao-Bridge-Release' }

$release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/tags/$Tag" -Headers $headers
$existing = @($release.assets | ForEach-Object { $_.name })
if ($existing -contains $name) { Write-Output "SKIP $name (already uploaded)"; exit 0 }

$url = "https://uploads.github.com/repos/$Repo/releases/$($release.id)/assets?name=$([Uri]::EscapeDataString($name))"
$attempt = 0
while ($true) {
  $attempt++
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try {
    $resp = Invoke-WebRequest -Uri $url -Method Post -InFile $File -ContentType 'application/octet-stream' -Headers $headers -UseBasicParsing -TimeoutSec 7200
    $sw.Stop()
    $asset = $resp.Content | ConvertFrom-Json
    Write-Output ("OK " + $asset.browser_download_url + " (" + [math]::Round($sw.Elapsed.TotalSeconds) + "s)")
    exit 0
  } catch {
    $sw.Stop()
    if ($attempt -ge 5) { throw ("FAIL " + $name + " after " + $attempt + " attempts: " + $_.Exception.Message) }
    Write-Warning ("retry " + $attempt + " for " + $name + " after " + [math]::Round($sw.Elapsed.TotalSeconds) + "s: " + $_.Exception.Message)
    Start-Sleep -Seconds 8
  }
}