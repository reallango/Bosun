# ============================================================
# Stage 1: Build the Next.js application
# ============================================================
FROM node:20-alpine AS builder

# openssl: the node-to-node TLS tests run it (as the rqlite start script does at runtime).
RUN apk add --no-cache openssl

WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

# Install dependencies (cached unless the lockfile changes)
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# Copy source, test and build
COPY . .
# sharp arrives as an optional dependency of Next 15 (the image optimizer's native code). Bosun renders no
# next/image and sets images.unoptimized, so the optimizer never loads it; the builder is musl (alpine) while the
# runtime is glibc (slim), so a native binary from here would be the wrong libc anyway. Drop it from the tree we ship.
RUN npx vitest run && npm run build && npm prune --omit=dev && rm -rf node_modules/sharp node_modules/@img


# ============================================================
# Stage 2: Production runtime
# ============================================================
FROM node:20-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    wget xz-utils ca-certificates openssl openssh-client procps nginx \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /etc/nginx/sites-enabled/default

# s6-overlay for multi-process supervision
ARG S6_OVERLAY_VERSION=3.1.6.2
ADD https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-noarch.tar.xz /tmp
ADD https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-x86_64.tar.xz /tmp
# Checksums from the s6-overlay release (*.tar.xz.sha256); update them together with the version.
ARG S6_NOARCH_SHA256=05af2536ec4fb23f087a43ce305f8962512890d7c71572ed88852ab91d1434e3
ARG S6_X86_64_SHA256=95081f11c56e5a351e9ccab4e70c2b1c3d7d056d82b72502b942762112c03d1c
RUN echo "${S6_NOARCH_SHA256}  /tmp/s6-overlay-noarch.tar.xz" | sha256sum -c - && \
    echo "${S6_X86_64_SHA256}  /tmp/s6-overlay-x86_64.tar.xz" | sha256sum -c - && \
    tar -C / -Jxpf /tmp/s6-overlay-noarch.tar.xz && \
    tar -C / -Jxpf /tmp/s6-overlay-x86_64.tar.xz && \
    rm -f /tmp/s6-overlay-*.tar.xz

# rqlite. 9.x is the first release that enforces client certificates on the
# node-to-node port (-node-verify-client); 8.x accepted the flag but ignored it.
ARG RQLITE_VERSION=9.4.5
ADD https://github.com/rqlite/rqlite/releases/download/v${RQLITE_VERSION}/rqlite-v${RQLITE_VERSION}-linux-amd64.tar.gz /tmp
# SHA-256 of the official release archive (rqlite publishes none); update it together with the version.
ARG RQLITE_SHA256=96c82652929085af49d1ebc8d14891a02105d063be7eee25a9bb90af4e5f9f3b
RUN echo "${RQLITE_SHA256}  /tmp/rqlite-v${RQLITE_VERSION}-linux-amd64.tar.gz" | sha256sum -c - && \
    tar -C /tmp -xzf /tmp/rqlite-v${RQLITE_VERSION}-linux-amd64.tar.gz && \
    mv /tmp/rqlite-v${RQLITE_VERSION}-linux-amd64/rqlited /usr/local/bin/ && \
    mv /tmp/rqlite-v${RQLITE_VERSION}-linux-amd64/rqlite /usr/local/bin/ && \
    rm -rf /tmp/rqlite-*

RUN mkdir -p /data/rqlite && chown -R node:node /data

WORKDIR /app

# Built application. poller.js and ws-server.js load the shared collectors
# from src/lib/collect at runtime.
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/public ./public
COPY --from=builder /app/next.config.mjs ./next.config.mjs
COPY --from=builder /app/ws-server.js ./ws-server.js
COPY --from=builder /app/poller.js ./poller.js
COPY --from=builder /app/src/lib/collect ./src/lib/collect
# OS packages (os/<id>/os.json) and the CommonJS runtime that loads them, shared by the web app, poller and ws-server.
COPY --from=builder /app/os ./os
COPY --from=builder /app/src/lib/os/adapter.js /app/src/lib/os/registry.js /app/src/lib/os/loader.js /app/src/lib/os/api-level.js ./src/lib/os/
COPY --from=builder /app/src/lib/os/manifest-detect-power.js /app/src/lib/os/detect-output.js ./src/lib/os/
COPY --from=builder /app/src/lib/os/db-source.js ./src/lib/os/db-source.js
COPY --from=builder /app/src/lib/os/manifest-source-rules.js ./src/lib/os/manifest-source-rules.js
COPY --from=builder /app/src/lib/os/manifest-collector.js /app/src/lib/os/collection-mode.js /app/src/lib/os/shadow.js ./src/lib/os/
COPY --from=builder /app/src/lib/os/normalizers ./src/lib/os/normalizers
COPY --from=builder /app/src/lib/os/manifest-provisioning.js ./src/lib/os/
COPY --from=builder /app/src/lib/secrets.js ./src/lib/secrets.js
# Phone push (poller.js): settings parsing, ntfy publish and the delivery cursor.
COPY --from=builder /app/src/lib/notifications/ntfy.js ./src/lib/notifications/ntfy.js
# Client address resolution (trusted proxies), shared with the web app.
COPY --from=builder /app/src/lib/net/client-ip.js ./src/lib/net/client-ip.js
# API terminal (ws-server.js): session handler, pure helpers and the shell-account checks.
COPY --from=builder /app/src/lib/terminal ./src/lib/terminal
# Remote display (ws-server.js): the browser-to-SSH bridge for graphical consoles.
COPY --from=builder /app/src/lib/display ./src/lib/display
COPY --from=builder /app/src/lib/ssh/shell-account.js /app/src/lib/ssh/windows-shell-account.js ./src/lib/ssh/
# Package widget data shaping and host script running, shared by the web app and the poller.
# The ownership scan and reconcile the poller runs for packages that declare an ownership scan.
COPY --from=builder /app/src/lib/widgets/ownership/scan.js /app/src/lib/widgets/ownership/reconcile.js /app/src/lib/widgets/ownership/orphans.js ./src/lib/widgets/ownership/
COPY --from=builder /app/src/lib/widgets/runtime/data.js /app/src/lib/widgets/runtime/script-run.js /app/src/lib/widgets/runtime/script-compose.js /app/src/lib/widgets/runtime/cond.js /app/src/lib/widgets/runtime/password-hash.js /app/src/lib/widgets/runtime/legacy-keys.js /app/src/lib/widgets/runtime/platform-chain.js /app/src/lib/widgets/runtime/platform-ids.js ./src/lib/widgets/runtime/
# Widget packages installed by default (see widgets/bundled.json).
COPY --from=builder /app/widgets ./widgets
# Cluster settings + the start-time helper used by the rqlite service (and its node-to-node TLS files).
COPY --from=builder /app/src/lib/cluster/config.js /app/src/lib/cluster/boot.js /app/src/lib/cluster/node-tls.js ./src/lib/cluster/
# Next writes its cache under .next at runtime; services run as `node`.
RUN chown -R node:node /app/.next

# s6 service definitions (normalise line endings / shebangs, make executable)
COPY s6-overlay/ /etc/s6-overlay/
RUN sed -i 's/\r$//' /etc/s6-overlay/s6-rc.d/*/run && \
    sed -i 's|#!/usr/bin/with-contenv|#!/command/with-contenv|g' /etc/s6-overlay/s6-rc.d/*/run && \
    chmod +x /etc/s6-overlay/s6-rc.d/*/run
COPY nginx/nginx.conf /etc/nginx/nginx.conf

COPY scripts/ /app/scripts/
RUN sed -i 's/\r$//' /app/scripts/*.sh && chmod +x /app/scripts/*.sh

ENV NODE_ENV=production \
    PORT=3000 \
    RQLITE_HTTP_PORT=4001 \
    RQLITE_RAFT_PORT=4002 \
    RQLITE_DATA_DIR=/data/rqlite \
    NEXT_TELEMETRY_DISABLED=1 \
    S6_KILL_GRACETIME=10000

# The commit and branch this image was built from (set by the image workflow; "local" for a build on the host).
# Shown by /api/health and used by self-update to tell which version each node runs.
ARG BOSUN_COMMIT=unknown
ARG BOSUN_CHANNEL=local
# The release version from package.json. The image workflow reads it and passes it; a local build keeps the default.
ARG BOSUN_VERSION=unknown
# The widget API level of this build (WIDGET_API_LEVEL in src/lib/widgets/api-level.ts). The image workflow reads it
# from the source and passes it; a local build keeps the default. A rollback reads it to know which packages the older
# build can run, and the rollout record is the primary source (see lib/update/rollout.ts).
ARG WIDGET_API_LEVEL=1
# The newest database schema this build can open (SCHEMA_VERSION in src/lib/db/migrations/index.ts). The image workflow
# reads it from the source and passes it. A rollback compares it with the database's current version, and a failed
# update checks it before putting an older container back (see lib/update/rollback.ts and lib/update/self-container.ts).
ARG SCHEMA_VERSION=1
ENV BOSUN_COMMIT=${BOSUN_COMMIT} BOSUN_CHANNEL=${BOSUN_CHANNEL} BOSUN_VERSION=${BOSUN_VERSION}
LABEL org.opencontainers.image.source="https://github.com/reallango/Bosun" \
      org.opencontainers.image.revision="${BOSUN_COMMIT}" \
      org.opencontainers.image.version="${BOSUN_VERSION}" \
      org.bosun.widget-api-level="${WIDGET_API_LEVEL}" \
      org.bosun.schema-version="${SCHEMA_VERSION}"

EXPOSE 3042 4001 4002

VOLUME ["/data/rqlite"]

HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:3000/api/health || exit 1

ENTRYPOINT ["/init"]
