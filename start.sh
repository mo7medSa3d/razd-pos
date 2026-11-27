#!/usr/bin/env bash
set -euo pipefail
export PYTHONUTF8=1
cd "$(dirname "$0")"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

POS_HOST="${POS_HOST:-127.0.0.1}"
POS_PORT="${POS_PORT:-8000}"
LOG_LEVEL="${LOG_LEVEL:-info}"

exec python3 -m uvicorn app.local_pos_api:app \
  --host "$POS_HOST" \
  --port "$POS_PORT" \
  --log-level "$LOG_LEVEL"
