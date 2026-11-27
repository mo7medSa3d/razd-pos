#!/usr/bin/env bash
set -euo pipefail
export PYTHONUTF8=1
cd "$(dirname "$0")/.."

python3 -m pip install --upgrade pip pyinstaller
python3 -m pip install -r requirements.txt

python3 -m PyInstaller --noconfirm --clean --name "RAZD_POS" \
  --add-data "app/static:app/static" \
  --hidden-import "uvicorn.logging" \
  --hidden-import "uvicorn.loops.auto" \
  --hidden-import "uvicorn.protocols.http.auto" \
  --hidden-import "uvicorn.protocols.websockets.auto" \
  --hidden-import "uvicorn.lifespan.on" \
  --hidden-import "uvicorn.lifespan.off" \
  "run_desktop.py"

echo "Built dist/RAZD_POS/RAZD_POS"
