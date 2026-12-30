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

# Chay lenh native (git/node) an toan tren PowerShell 5.1:
# stderr cua git KHONG duoc coi la exception terminating; tra ve exit code + text.
function Invoke-Native {
  param(
    [Parameter(Mandatory)][string]$FilePath,
    [Parameter(Mandatory)][string[]]$CmdArgs
  )
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $out = & $FilePath @CmdArgs 2>&1 | ForEach-Object {
      if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { "$_" }
    }
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prev
  }
  $text = (($out | ForEach-Object { "$_" }) -join [Environment]::NewLine).Trim()
  return [pscustomobject]@{ Code = $code; Text = $text }
}

Set-Location $RepoDir
$env:GIT_TERMINAL_PROMPT = "0"
Write-Log "=== Bat dau auto-crawl backup ==="

try {
  # Dong bo code moi nhat truoc khi crawl (loi mang/khong pull duoc van tiep tuc crawl)
  $pull = Invoke-Native -FilePath "git" -CmdArgs @("pull", "--rebase", "--autostash", "origin", "main")
  if ($pull.Code -ne 0) {
    Write-Log "WARN git pull (exit $($pull.Code)): $($pull.Text)"
  } elseif ($pull.Text) {
    Write-Log "git pull: $($pull.Text)"
  }

  # Chay crawl tu mang laptop (tranh Cloudflare datacenter)
  $crawl = Invoke-Native -FilePath "node" -CmdArgs @("crawler.js")
  if ($crawl.Text) { Write-Log $crawl.Text }
  if ($crawl.Code -ne 0) {
    Write-Log "ERROR crawl failed (exit $($crawl.Code))"
    exit $crawl.Code
  }

  # Kiem tra xem co thay doi o matches.json / sources.js / discovered.json khong
  $st = Invoke-Native -FilePath "git" -CmdArgs @("status", "--porcelain", "--", "matches.json", "sources.js", "discovered.json")
  if (-not $st.Text) {
    Write-Log "Khong co thay doi moi -> bo qua push."
    exit 0
  }

  $add = Invoke-Native -FilePath "git" -CmdArgs @("add", "--", "matches.json", "sources.js", "discovered.json")
  if ($add.Code -ne 0) { Write-Log "WARN git add: $($add.Text)" }

  $nowStr = Get-Date -Format "yyyy-MM-dd HH:mm"
  $commit = Invoke-Native -FilePath "git" -CmdArgs @("commit", "-m", "sync: auto-crawl laptop $nowStr")
  if ($commit.Code -ne 0) {
    Write-Log "ERROR git commit (exit $($commit.Code)): $($commit.Text)"
    exit 1
  }
  Write-Log "git commit: $($commit.Text)"

  $push = Invoke-Native -FilePath "git" -CmdArgs @("push", "origin", "main")
  if ($push.Code -ne 0) {
    Write-Log "WARN push lan 1 fail: $($push.Text)"
    Write-Log "Thu pull --rebase roi push lai..."
    $rebase = Invoke-Native -FilePath "git" -CmdArgs @("pull", "--rebase", "--autostash", "origin", "main")
    if ($rebase.Code -ne 0) {
      Write-Log "ERROR git pull --rebase: $($rebase.Text)"
      exit 1
    }
    $push = Invoke-Native -FilePath "git" -CmdArgs @("push", "origin", "main")
  }
  if ($push.Code -ne 0) {
    Write-Log "ERROR git push: $($push.Text)"
    exit 1
  }
  Write-Log "Push thanh cong len origin/main!"
} catch {
  Write-Log "EXCEPTION: $($_.Exception.Message)"
  exit 1
}
