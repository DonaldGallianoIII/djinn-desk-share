# Djinn Desk installer shim for Windows. It only finds Python 3.10+ and hands off to install.py,
# which does the work and records every change for uninstall. No admin rights needed.
# Usage: powershell -ExecutionPolicy Bypass -File install.ps1 [--yes] [--git-guard]
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$candidates = @(@('py', '-3'), @('python'), @('python3'))
foreach ($c in $candidates) {
  $exe = $c[0]
  if (-not (Get-Command $exe -ErrorAction SilentlyContinue)) { continue }
  $pre = @($c | Select-Object -Skip 1)
  & $exe @pre -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>$null
  if ($LASTEXITCODE -eq 0) {
    & $exe @pre (Join-Path $here 'install.py') install @args
    exit $LASTEXITCODE
  }
}
Write-Host 'Djinn Desk needs Python 3.10 or newer. Nothing was changed.'
Write-Host '  winget install Python.Python.3.12   (then open a new terminal and run this again)'
exit 1
