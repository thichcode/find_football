$ErrorActionPreference = "Stop"
$RepoDir = Split-Path -Parent $PSScriptRoot
$LogFile = Join-Path $RepoDir "sync-local.log"

function Write-Log($msg) {
  $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
  $line = "[$ts] $msg"
  Add-Content -Path $LogFile -Value $line -Encoding UTF8
  Write-Output $line
}

# Giu file log gon (< 500 KB)
if (Test-Path $LogFile) {
  if ((Get-Item $LogFile).Length -gt 512000) {
    $tail = Get-Content $LogFile -Tail 200
    Set-Content -Path $LogFile -Value $tail -Encoding UTF8
  }
}

Set-Location $RepoDir
Write-Log "=== Bat dau auto-crawl backup ==="

try {
  # Dong bo code moi nhat truoc khi crawl
  $pullOut = & git pull --rebase --autostash origin main 2>&1
  if ($LASTEXITCODE -ne 0) {
    Write-Log "WARN git pull: $pullOut"
  }

  # Chay crawl tu mang laptop (tranh Cloudflare datacenter)
  $crawlOut = & node crawler.js 2>&1
  $crawlExit = $LASTEXITCODE
  $crawlOut | ForEach-Object { Add-Content -Path $LogFile -Value $_ -Encoding UTF8 }
  if ($crawlExit -ne 0) {
    Write-Log "ERROR crawl failed (exit $crawlExit)"
    exit $crawlExit
  }

  # Kiem tra xem co thay doi o matches.json / sources.js / discovered.json khong
  $changed = & git status --porcelain matches.json sources.js discovered.json 2>&1
  if (-not $changed) {
    Write-Log "Khong co thay doi moi -> bo qua push."
    exit 0
  }

  & git add matches.json sources.js discovered.json
  $nowStr = Get-Date -Format "yyyy-MM-dd HH:mm"
  $commitOut = & git commit -m "sync: auto-crawl laptop $nowStr" 2>&1
  Write-Log "git commit: $commitOut"

  $pushOut = & git push origin main 2>&1
  if ($LASTEXITCODE -ne 0) {
    Write-Log "WARN push lan 1 fail, thu pull --rebase roi push lai..."
    & git pull --rebase origin main 2>&1 | Out-Null
    $pushOut = & git push origin main 2>&1
  }
  if ($LASTEXITCODE -ne 0) {
    Write-Log "ERROR git push: $pushOut"
    exit 1
  }
  Write-Log "Push thanh cong len origin/main!"
} catch {
  Write-Log "EXCEPTION: $($_.Exception.Message)"
  exit 1
}
