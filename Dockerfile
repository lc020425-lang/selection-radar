# 单镜像：后端 + 看板静态文件 + 内置 Patchright 反指纹内核 (Chrome/Chromium + Xvfb 虚拟屏) + 商业 API / 影刀调度
FROM node:22-bookworm-slim AS build
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV COREPACK_NPM_REGISTRY=$NPM_REGISTRY \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /src
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/domain/package.json packages/domain/
COPY packages/adapters/package.json packages/adapters/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN pnpm install --no-frozen-lockfile --registry="$NPM_REGISTRY"
COPY tsconfig.base.json ./
COPY packages packages
COPY apps apps
RUN pnpm --filter @radar/web build \
 && pnpm --filter @radar/server build \
 && pnpm --filter @radar/server deploy --prod --legacy /out --registry="$NPM_REGISTRY"

FROM node:22-bookworm-slim AS hub
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/* && echo '{"type":"module"}' > package.json
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3380 PUBLIC_DIR=/app/public RADAR_HUB=true DISABLE_LOCAL_SCRAPER=true DISABLE_LEGACY_WORKER=true
COPY --from=build /out/node_modules ./node_modules
COPY --from=build --chown=node:node /src/apps/server/dist ./dist
COPY --from=build --chown=node:node /src/apps/web/dist ./public
USER node
EXPOSE 3380
HEALTHCHECK --interval=10s --timeout=4s --retries=6 CMD curl -fsS http://127.0.0.1:3380/api/health || exit 1
CMD ["node", "dist/main.js"]

# 运行时基础层：预先装好 Xvfb 与浏览器，业务代码更新时命中缓存（重建仅需十余秒）
FROM node:22-bookworm-slim AS runtime-base
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates gzip fonts-noto-cjk xvfb xauth \
 && (curl -fsSL https://github.com/MetaCubeX/mihomo/releases/download/v1.19.15/mihomo-linux-amd64-compatible-v1.19.15.gz | gunzip > /usr/local/bin/mihomo && chmod +x /usr/local/bin/mihomo || true) \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/node_modules ./node_modules
RUN ./node_modules/.bin/patchright install --with-deps chromium \
 && (./node_modules/.bin/patchright install --with-deps chrome || true) \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /app/data/profiles \
 && chown -R node:node /app /ms-playwright \
 && echo '{"type":"module"}' > package.json

FROM runtime-base AS full
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3380 \
    PUBLIC_DIR=/app/public \
    SCRAPER_PROFILES_DIR=/app/data/profiles
COPY --from=build --chown=node:node /src/apps/server/dist ./dist
COPY --from=build --chown=node:node /src/apps/web/dist ./public
USER node
EXPOSE 3380
HEALTHCHECK --interval=10s --timeout=4s --retries=6 CMD curl -fsS http://127.0.0.1:3380/api/health || exit 1
CMD ["sh", "-c", "rm -f /tmp/.X99-lock && Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp >/dev/null 2>&1 & export DISPLAY=:99 && exec node dist/main.js"]
