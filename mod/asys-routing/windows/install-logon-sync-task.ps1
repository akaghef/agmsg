# Registers one per-user task per team to start and restore the agmsg sync
# engines on Windows (Git Bash). Run as the target user.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-logon-sync-task.ps1 [-Teams akaghef-system] [-RunNow]
#
# Why a task: an engine started inside an ssh session dies with the session,
# and agmsg only autostarts the engine when an agent session starts
# (scripts/lib/sync-autostart.sh). Priority 4 (normal) because schtasks'
# default 7 (below normal) left Git Bash crawling for tens of minutes.
# `remote.sh sync start` is idempotent: it answers "already running" under the
# team lock, so a second start (task + agent session) is harmless -- but only
# within one Windows session: its pid check uses MSYS pids, which do not cross
# sessions, so never start an engine from session 0 (WMI, services) as well.
# A running engine can keep its task instance alive. Separate tasks let each
# team recover independently without overlapping checks for the same team.
param(
  [string[]]$Teams = @('akaghef-system'),
  [switch]$RunNow
)
$ErrorActionPreference = 'Stop'
$LegacyTaskName = 'agmsg-sync-engine-logon'
$Bash = 'C:\Program Files\Git\bin\bash.exe'
# The current identity, not $env:USERDOMAIN: over ssh that names a domain the SID lookup cannot map.
$User = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
if (-not (Test-Path $Bash)) { throw "Git Bash not found at $Bash" }
foreach ($team in $Teams) {
  if ($team -cnotmatch '^[a-zA-Z0-9._-]+$') { throw "Invalid agmsg team: $team" }
}

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $User
$trigger.Delay = 'PT1M'
$repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval ([TimeSpan]::FromMinutes(5))
$settings = New-ScheduledTaskSettingsSet -Priority 4 -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited

function Backup-ExistingTask([string]$Name) {
  if (Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue) {
    $backupDir = Join-Path $env:USERPROFILE 'agmsg-backups'
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
    $backupFile = Join-Path $backupDir "$Name-$((Get-Date).ToString('yyyyMMddTHHmmssffff')).xml"
    Export-ScheduledTask -TaskName $Name | Set-Content -LiteralPath $backupFile -Encoding Unicode
    "backup: $backupFile"
  }
}

foreach ($team in $Teams) {
  $taskName = "$LegacyTaskName-$team"
  $inner = "{ date; exec bash ~/.agents/skills/agmsg/scripts/remote.sh sync start '$team'; } >> ~/.agents/skills/agmsg/run/logon-sync-start.$team.log 2>&1 < /dev/null"
  # conhost --headless keeps the console window off the desktop.
  $action = New-ScheduledTaskAction -Execute 'conhost.exe' `
    -Argument ('--headless "{0}" -l -c "{1}"' -f $Bash, $inner) `
    -WorkingDirectory $env:USERPROFILE
  Backup-ExistingTask $taskName
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($trigger, $repeat) -Settings $settings `
    -Principal $principal -Description 'Restore agmsg sync engine at logon and every five minutes' -Force | Out-Null
  "registered: $taskName"
  if ($RunNow) { Start-ScheduledTask -TaskName $taskName; "started: $taskName" }
}
