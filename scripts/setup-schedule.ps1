param(
  [switch]$Uninstall,
  [int]$IntervalHours = 2
)

$ErrorActionPreference = "Stop"
$TaskName = "FindFootball-AutoCrawl"
$ScriptPath = Join-Path $PSScriptRoot "sync-local.ps1"

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "Da go bo Scheduled Task: $TaskName"
  exit 0
}

$Action = New-ScheduledTaskAction `
  -Execute "powershell.exe" `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$ScriptPath`""

# Chay lap lai moi N gio (trong 3650 ngay) + khi user hien tai dang nhap (khong can quyen Admin)
$TriggerRepeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Hours $IntervalHours) -RepetitionDuration (New-TimeSpan -Days 3650)
$TriggerLogon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME

$Settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $Action `
  -Trigger @($TriggerRepeat, $TriggerLogon) `
  -Settings $Settings `
  -Description "Backup auto-crawl FindFootball tu laptop va push len GitHub cho Render" `
  -Force | Out-Null

Write-Output "Da dang ky Scheduled Task '$TaskName' (chay moi $IntervalHours gio va khi dang nhap)."
