FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    ECHORECALL_ENV=production \
    ECHORECALL_DB_PATH=/tmp/echorecall.db \
    LEXIPULSE_SKIP_WHISPER_WARMUP=1 \
    PORT=8080

WORKDIR /app

COPY requirements-cloud.txt /app/requirements-cloud.txt
RUN pip install --no-cache-dir -r /app/requirements-cloud.txt

COPY server.py /app/server.py
COPY ml /app/ml
COPY static /app/static
COPY data/*.json /app/data/

RUN useradd --create-home --shell /bin/bash appuser \
    && chown -R appuser:appuser /app
USER appuser

EXPOSE 8080

CMD ["sh", "-c", "uvicorn server:app --host 0.0.0.0 --port ${PORT:-8080} --workers 1 --proxy-headers --forwarded-allow-ips='*'"]
