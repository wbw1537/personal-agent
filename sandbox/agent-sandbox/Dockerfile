FROM node:22.23.5-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee

RUN apt-get update \
    && apt-get install -y --no-install-recommends bash python3 python3-httpx python3-bs4 python3-yaml \
       curl jq ripgrep git sqlite3 ca-certificates unzip poppler-utils file python3-openpyxl \
    && python3 -c 'import openpyxl' \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0755 /app \
    && install -d -o 10003 -g 10003 -m 0700 /workspace

WORKDIR /workspace
COPY --chmod=0444 server.mjs memory.mjs attachments.mjs /app/
USER 10003:10003
EXPOSE 4183
CMD ["node", "/app/server.mjs"]
