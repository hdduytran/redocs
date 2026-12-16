# syntax=docker/dockerfile:1
# ReDocs hub: one container, one volume (/data). Build from the repository root, because the hub
# imports ../skill/redocs/lib at runtime:
#   docker build -f hub/Dockerfile -t redocs-hub .
#   docker run -v hub-data:/data -v ./hub.yaml:/etc/redocs-hub/hub.yaml:ro -p 8080:8080 \
#     -e REDOCS_HUB_ENTRA_CLIENT_SECRET=... redocs-hub
FROM node:24-slim

ENV NODE_ENV=production \
    REDOCS_HUB_CONFIG=/etc/redocs-hub/hub.yaml
WORKDIR /app

# Dependencies first, so source edits do not reinstall them.
COPY skill/redocs/package.json skill/redocs/package-lock.json skill/redocs/
RUN cd skill/redocs && npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY hub/package.json hub/package-lock.json hub/
RUN cd hub && npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY skill/redocs skill/redocs
COPY hub hub

# Non-root at runtime; the data volume belongs to the node user (uid 1000).
RUN mkdir -p /data /etc/redocs-hub && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080

# /healthz checks the database. Assumes the default listen.port 8080.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "hub/bin/redocs-hub.mjs", "serve"]
