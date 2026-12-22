<#
.SYNOPSIS
  本番に反映し(scripts\deploy.ps1)、デスクトップアプリ(リポジトリから動かしている Electron)を起動し直す。

.DESCRIPTION
  デーモンを再起動すると、CC Hub から起動したセッション(このスクリプトを呼んだ Claude を含む)も
  いったん止まる。そのため、呼ぶ側は WMI(Win32_Process Create)で切り離して起動すること:

    Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"<repo>\scripts\deploy-restart.ps1`"" }

  記録は %TEMP%\cc-hub-deploy-restart.log。最後に DONE と出れば終わり。
#>
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$log = Join-Path $env:TEMP 'cc-hub-deploy-restart.log'
Start-Transcript -Path $log -Force | Out-Null
try {
    & (Join-Path $PSScriptRoot 'deploy.ps1')
    Write-Host "deploy exit: $LASTEXITCODE"

    # デスクトップアプリ(本番の Electron)を終了して起動し直す。検証用(remote-debugging)は触らない
    $exe = Join-Path $root 'node_modules\electron\dist\electron.exe'
    $app = Join-Path $root 'packages\desktop'
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'electron.exe'" | Where-Object { $_.CommandLine -match [regex]::Escape($app) -and $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'remote-debugging' }
    foreach ($p in $procs) {
        Write-Host "Electron を終了: PID $($p.ProcessId)"
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 3
    # Claude Code から受け継いだ環境変数を消してから起動する
    Get-ChildItem Env: | Where-Object { $_.Name -match '^(CLAUDE|NO_COLOR$|CC_HUB_DATA_DIR$)' } | ForEach-Object { Remove-Item "Env:$($_.Name)" }
    Write-Host 'Electron を起動します'
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "`"$exe`" `"$app`""; CurrentDirectory = $root }
    Write-Host "起動: ret=$($r.ReturnValue) pid=$($r.ProcessId)"
    Start-Sleep -Seconds 5
    $now = Get-CimInstance Win32_Process -Filter "Name = 'electron.exe'" | Where-Object { $_.CommandLine -match [regex]::Escape($app) -and $_.CommandLine -notmatch '--type=' }
    Write-Host "Electron 起動後: $(@($now).Count) 個 (PID $(($now | ForEach-Object ProcessId) -join ', '))"
    Write-Host 'DONE'
} finally {
    Stop-Transcript | Out-Null
}
