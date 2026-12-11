# AEGIS web service. Build:  docker build -t aegis .
#                    Run:    docker run -p 8000:8000 aegis
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PORT=8000 \
    AEGIS_FORWARDED_ALLOW_IPS="*"

WORKDIR /app

COPY requirements-api.txt .
RUN pip install -r requirements-api.txt

COPY aegis ./aegis

RUN useradd --create-home --uid 10001 aegis
USER aegis

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD python -c "import os,urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ[\"PORT\"]}/healthz', timeout=2)"

CMD ["python", "-m", "aegis.api"]
