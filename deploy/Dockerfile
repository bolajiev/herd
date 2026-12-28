# Herd runtime image. Build from the repository root:
#   docker build -f deploy/Dockerfile -t herd .
#   docker run --rm -p 127.0.0.1:7777:7777 \
#     -e VIRTAX_API=https://api.example.com -e VIRTAX_API_KEY=... \
#     -e HERD_HOST=0.0.0.0 -e HERD_DEFAULT_API_KEY=... -v herd-data:/data herd
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    HERD_HOST=0.0.0.0 \
    HERD_PORT=7777 \
    HERD_DATA_DIR=/data \
    HERD_CONSOLE_DIR=/opt/herd/console

WORKDIR /opt/herd

# Only the runtime dependency is installed. Node 22.18+ runs the TypeScript sources directly.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY tsconfig.json README.md LICENSE ./
COPY src ./src
COPY console ./console
COPY bin ./bin

RUN useradd --system --uid 10001 --home-dir /data --shell /usr/sbin/nologin herd \
    && mkdir -p /data && chown herd:herd /data
USER herd

VOLUME ["/data"]
EXPOSE 7777
CMD ["node", "--no-warnings=ExperimentalWarning", "src/main.ts"]
