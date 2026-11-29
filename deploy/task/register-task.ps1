# Registers the foreground endpoint task; each invocation resolves the selected package.
param(
    [ValidateSet('Register','Unregister','Status')][string]$Action = 'Register',
    [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string]$HostRoot
)
$ErrorActionPreference = 'Stop'
$TaskName = 'GarnetEndpoint'
$PowerShell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$RegLog = $null
function RLog([string]$Message, [string]$OnError = 'Stop') {
    Add-Content -LiteralPath $RegLog -Value ((Get-Date -Format 'HH:mm:ss') + ' ' + $Message) -ErrorAction $OnError
}
function QuoteLiteral([string]$Value) {
    "'" + $Value.Replace("'", "''") + "'"
}
function EncodeCommand([string]$Command) {
    [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Command))
}
try {
    if ($HostRoot -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+(?:[\\/]|$))') {
        throw 'task_host_root_absolute_required'
    }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        $command = '& {0} -Action {1} -HostRoot {2}; exit $LASTEXITCODE' -f `
            (QuoteLiteral $PSCommandPath), (QuoteLiteral $Action), (QuoteLiteral $HostRoot)
        $child = Start-Process -FilePath $PowerShell -Verb RunAs -Wait -PassThru -ArgumentList `
            '-NoLogo','-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand',(EncodeCommand $command)
        exit $child.ExitCode
    }
    $HostRoot = (Get-Item -LiteralPath $HostRoot).FullName
    $logDir = Join-Path $HostRoot 'logs'
    [void][IO.Directory]::CreateDirectory($logDir)
    $RegLog = Join-Path $logDir 'register-task.log'
    RLog ('action=' + $Action + ' elevated-run-start')
    if ($Action -eq 'Status') {
        Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Format-List TaskName,State
        Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue | Format-List LastRunTime,LastTaskResult,NumberOfMissedRuns,NextRunTime
        exit 0
    }
    if ($Action -eq 'Unregister') {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
        RLog 'UNREGISTERED'
        exit 0
    }
    $configPath = Join-Path $HostRoot 'config\endpoint.json'
    $node = (Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json).programs.node
    if ($node -isnot [string] -or [string]::IsNullOrWhiteSpace($node)) {
        throw 'task_node_required'
    }
    $run = @'
trap {{exit 2}}
$root = {0}
$c=(Get-Content -LiteralPath (Join-Path $root 'control\deployment.json') -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop).current
& {1} (Join-Path (Join-Path $root 'packages') ($c+'\endpoint.mjs')) deploy run --root $root
exit $LASTEXITCODE
'@ -f (QuoteLiteral $HostRoot), (QuoteLiteral $node)
    $arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + (EncodeCommand $run)
    $taskAction = New-ScheduledTaskAction -Execute $PowerShell -Argument $arguments
    $triggerBoot = New-ScheduledTaskTrigger -AtStartup
    $triggerBeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
    $taskPrincipal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
    $taskSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $TaskName -Action $taskAction -Trigger $triggerBoot,$triggerBeat -Principal $taskPrincipal -Settings $taskSettings -Force | Out-Null
    RLog 'REGISTERED'
    Start-ScheduledTask -TaskName $TaskName
    RLog 'STARTED'
    exit 0
} catch {
    $code = $_.Exception.Message
    if ($code -notmatch '^task_[a-z_]+$') { $code = 'task_operation_failed' }
    if ($RegLog) { RLog ('FAILED: ' + $code) 'Continue' }
    else { [Console]::Error.WriteLine($code) }
    exit 2
}
