FROM python:3.11.11-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    POS_DB_PATH=/app/data/local_pos.db \
    RAZD_BACKUP_DIR=/app/backups

WORKDIR /app

RUN groupadd --system --gid 10001 razd \
    && useradd --system --uid 10001 --gid razd --create-home razd

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app/ ./app/
COPY core/ ./core/
COPY scripts/ ./scripts/

RUN mkdir -p /app/data /app/backups \
    && chown -R razd:razd /app

USER razd

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/ready', timeout=3)" || exit 1

# Local POS server (default).
# For the Cloud Sync & Licensing service, override CMD at runtime:
#   docker run -e CLOUD_ADMIN_KEY=... -p 8100:8100 <image> \
#     uvicorn app.cloud_sync_api:app --host 0.0.0.0 --port 8100
CMD ["uvicorn", "app.local_pos_api:app", "--host", "0.0.0.0", "--port", "8000"]
