# Register one native agmsg engine task per team, under the logged-on user.
param(
  [string[]]$Teams = @('akaghef-system'),
  [switch]$RunNow
)
$ErrorActionPreference = 'Stop'
$LegacyTaskName = 'agmsg-sync-engine-logon'
$Node = (Get-Command node.exe -CommandType Application).Source
$Engine = Join-Path $env:USERPROFILE '.agents\skills\agmsg\scripts\internal\remote-sync.mjs'
$User = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
if (-not (Test-Path -LiteralPath $Engine -PathType Leaf)) { throw "agmsg engine missing at $Engine" }
& $Node --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; new DatabaseSync(':memory:').close()"
if ($LASTEXITCODE -ne 0) { throw 'The agmsg engine requires Node.js with node:sqlite' }
foreach ($team in $Teams) {
  if ($team -cnotmatch '^[a-zA-Z0-9._-]+$' -or $team.Contains('.')) {
    throw "Invalid agmsg team: $team"
  }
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
    $xml = Export-ScheduledTask -TaskName $Name
    $xml | Set-Content -LiteralPath $backupFile -Encoding Unicode
    if ($xml.Trim() -cne (Get-Content -LiteralPath $backupFile -Raw).Trim()) {
      throw "Task backup did not round-trip: $Name"
    }
    "backup: $backupFile"
  }
}

$legacy = Get-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue
if ($legacy -and $legacy.State -ne 'Disabled') {
  Backup-ExistingTask $LegacyTaskName
  Disable-ScheduledTask -TaskName $LegacyTaskName | Out-Null
  "disabled: $LegacyTaskName"
}

foreach ($team in $Teams) {
  $taskName = "$LegacyTaskName-$team"
  # conhost keeps the native Node process attached to its interactive task.
  # The per-team engine lock also covers another launcher or Windows session.
  $action = New-ScheduledTaskAction -Execute 'conhost.exe' `
    -Argument ('--headless "{0}" "{1}" run --team {2}' -f $Node, $Engine, $team) `
    -WorkingDirectory $env:USERPROFILE
  Backup-ExistingTask $taskName
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($trigger, $repeat) -Settings $settings `
    -Principal $principal -Description 'Restore the native agmsg sync engine at logon and every five minutes' -Force | Out-Null
  "registered: $taskName"
  if ($RunNow) { Start-ScheduledTask -TaskName $taskName; "started: $taskName" }
}
