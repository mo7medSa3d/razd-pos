# RAZD POS & ERP v7.3.0 — 1-Click Windows .exe Build Script (PyInstaller + Inno Setup)
# Run on Windows 10/11: powershell -ExecutionPolicy Bypass -File packaging\build_windows.ps1
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$env:PYTHONUTF8 = "1"

Set-Location (Split-Path -Parent $PSScriptRoot)

python -m pip install --upgrade pip pyinstaller
python -m pip install -r requirements.txt

python -m PyInstaller --noconfirm --clean --name "RAZD_POS" `
  --add-data "app\static;app\static" `
  --hidden-import "uvicorn.logging" `
  --hidden-import "uvicorn.loops.auto" `
  --hidden-import "uvicorn.protocols.http.auto" `
  --hidden-import "uvicorn.protocols.websockets.auto" `
  --hidden-import "uvicorn.lifespan.on" `
  --hidden-import "uvicorn.lifespan.off" `
  "run_desktop.py"

if (Get-Command "iscc" -ErrorAction SilentlyContinue) {
  iscc "packaging\razd_installer.iss"
  Write-Host "Built installer in packaging\Output\RAZD_POS_Setup_7.3.0.exe"
} else {
  Write-Host "Built dist\RAZD_POS\RAZD_POS.exe (install Inno Setup to compile .exe installer)."
}
