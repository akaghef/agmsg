# Registers a per-user logon task that starts the agmsg sync engine for the
# given teams on Windows (Git Bash). Run as the target user; no admin needed.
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
# The engine stays a child of this task, so the task has no time limit.
param(
  [string[]]$Teams = @('akaghef-system'),
  [switch]$RunNow
)
$ErrorActionPreference = 'Stop'
$TaskName = 'agmsg-sync-engine-logon'
$Bash = 'C:\Program Files\Git\bin\bash.exe'
# The current identity, not $env:USERDOMAIN: over ssh that names a domain the SID lookup cannot map.
$User = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
if (-not (Test-Path $Bash)) { throw "Git Bash not found at $Bash" }

$starts = ($Teams | ForEach-Object { "bash ~/.agents/skills/agmsg/scripts/remote.sh sync start '$_'" }) -join '; '
$inner = "{ date; $starts; } >> ~/.agents/skills/agmsg/run/logon-sync-start.log 2>&1 < /dev/null"
# conhost --headless keeps the console window off the desktop.
$action = New-ScheduledTaskAction -Execute 'conhost.exe' `
  -Argument ('--headless "{0}" -l -c "{1}"' -f $Bash, $inner) `
  -WorkingDirectory $env:USERPROFILE
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $User
$trigger.Delay = 'PT1M'
$settings = New-ScheduledTaskSettingsSet -Priority 4 -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -Principal $principal -Description 'Start agmsg sync engines at logon (Akaghef-System tools/agmsg-routing/windows)' -Force | Out-Null
"registered: $TaskName teams=$($Teams -join ',')"
if ($RunNow) { Start-ScheduledTask -TaskName $TaskName; "started: $TaskName" }
