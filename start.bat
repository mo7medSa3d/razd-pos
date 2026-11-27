@echo off
setlocal
chcp 65001 >nul
set "PYTHONUTF8=1"
cd /d "%~dp0"

if exist ".env" (
  for /f "usebackq eol=# tokens=1,* delims==" %%A in (".env") do (
    if not "%%A"=="" set "%%A=%%B"
  )
)

if "%POS_HOST%"=="" set "POS_HOST=127.0.0.1"
if "%POS_PORT%"=="" set "POS_PORT=8000"
if "%LOG_LEVEL%"=="" set "LOG_LEVEL=info"

python -m uvicorn app.local_pos_api:app --host "%POS_HOST%" --port "%POS_PORT%" --log-level "%LOG_LEVEL%"
