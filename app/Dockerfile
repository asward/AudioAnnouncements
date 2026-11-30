FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    WEB_DIR=/app/web \
    DATA_DIR=/data \
    ROOMS_CONFIG=/config/rooms.toml

WORKDIR /app
COPY pyproject.toml ./
COPY announcer ./announcer
RUN pip install . && rm -rf build announcer.egg-info
COPY web ./web

RUN useradd --uid 1000 --create-home announcer && mkdir -p /data && chown announcer /data
USER announcer

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=2)"
CMD ["uvicorn", "announcer.main:create_app", "--factory", "--host", "0.0.0.0", "--port", "8080"]
