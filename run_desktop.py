"""One-click desktop launcher for RAZD POS (stores SQLite DB in user home/AppData and opens browser)."""
from __future__ import annotations

import os
from pathlib import Path
import socket
import sys
import threading
import urllib.error
import urllib.request
import webbrowser

import uvicorn


def _pick_port(host: str, preferred: int, max_tries: int = 20) -> int:
    """Return preferred port if bindable, else the next open port in range (or an ephemeral port)."""
    bind_host = host or "127.0.0.1"
    for candidate in range(preferred, min(preferred + max_tries, 65536)):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind((bind_host, candidate))
                return candidate
            except OSError:
                continue
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((bind_host, 0))
        return int(sock.getsockname()[1])


def _wait_and_open_browser(url: str, ready_url: str, stop_event: threading.Event, timeout_s: float = 15.0) -> None:
    """Poll /api/ready until the server accepts connections, then open the browser."""
    deadline = timeout_s
    step = 0.25
    elapsed = 0.0
    while elapsed < deadline and not stop_event.is_set():
        try:
            with urllib.request.urlopen(ready_url, timeout=1.0) as resp:
                if resp.status == 200:
                    webbrowser.open(url)
                    return
        except (urllib.error.URLError, OSError):
            pass
        stop_event.wait(step)
        elapsed += step


def main() -> None:
    data_dir = Path(os.getenv("LOCALAPPDATA") or Path.home()) / ".razd-pos"
    data_dir.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("POS_DB_PATH", str(data_dir / "local_pos.db"))
    os.environ.setdefault("RAZD_BACKUP_DIR", str(data_dir / "backups"))
    os.environ.setdefault("RAZD_ENV", "production")

    host = os.getenv("POS_HOST", "127.0.0.1").strip() or "127.0.0.1"
    requested_port = int(os.getenv("POS_PORT", "8000").strip() or "8000")
    port = _pick_port(host, requested_port)
    os.environ["POS_PORT"] = str(port)

    # Import after setting env vars so create_local_app() uses desktop paths; also ensures PyInstaller bundles app.
    import app.local_pos_api as local_pos_api

    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        bundled_static = Path(meipass) / "app" / "static"
        if bundled_static.is_dir():
            local_pos_api.STATIC_DIR = bundled_static

    browse_host = "127.0.0.1" if host in ("0.0.0.0", "::", "") else host
    base_url = f"http://{browse_host}:{port}"
    stop_event = threading.Event()
    threading.Thread(
        target=_wait_and_open_browser,
        args=(base_url, f"{base_url}/api/ready", stop_event),
        daemon=True,
    ).start()

    try:
        uvicorn.run(
            local_pos_api.app,
            host=host,
            port=port,
            log_level=os.getenv("LOG_LEVEL", "info").strip().lower() or "info",
        )
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()


if __name__ == "__main__":
    main()
