ARG NODE_VERSION=22.23.4

FROM node:${NODE_VERSION}-slim AS ui
WORKDIR /app
COPY package.json package-lock.json ./
COPY ui/package.json ./ui/
RUN npm ci --include=dev -w ui --ignore-scripts
COPY ui ./ui
RUN npm run build:manager -w ui

FROM node:${NODE_VERSION}-slim AS build
WORKDIR /app/manager
COPY manager/package.json manager/package-lock.json ./
RUN npm ci
COPY manager/tsconfig.json manager/tsconfig.build.json ./
COPY manager/src ./src
RUN npm run build && npm prune --omit=dev

# Which commit this is, for the log. The pattern lets the build go on where there is no .git folder.
FROM node:${NODE_VERSION}-slim AS version
WORKDIR /repo
COPY package.json .gi[t] ./git/
RUN ref=$(sed -n 's/^ref: //p' git/HEAD 2>/dev/null || true); \
    if [ -z "$ref" ]; then cat git/HEAD; \
    elif [ -f "git/$ref" ]; then cat "git/$ref"; \
    else sed -n "s|^\([0-9a-f]*\) $ref\$|\1|p" git/packed-refs; fi >COMMIT 2>/dev/null || true

FROM node:${NODE_VERSION}-slim
WORKDIR /app/manager
ENV NODE_ENV=production
# The manager also starts this image for a moment to set each browser's firewall rules.
RUN apt-get update && apt-get install -y --no-install-recommends iptables && \
    rm -rf /var/lib/apt/lists/*
COPY --from=build /app/manager/package.json ./
COPY --from=build /app/manager/node_modules ./node_modules
COPY --from=build /app/manager/build ./build
COPY --from=ui /app/ui/dist /app/ui/dist
COPY manager/public ./public
COPY manager/seccomp ./seccomp
# Node.js keeps the code that it has compiled here, which makes every later start faster. Without an
# API_KEY, the server loads everything and stops.
ENV NODE_COMPILE_CACHE=/var/cache/steel-manager
RUN ! node build/index.js 2>/dev/null && ls "$NODE_COMPILE_CACHE"
COPY --from=version /repo/COMMIT ./
EXPOSE 3000 3001
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s \
  CMD ["node", "-e", "fetch('http://localhost:3000/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# The warning is about node:sqlite, which Node.js 22 still calls experimental.
CMD ["node", "--disable-warning=ExperimentalWarning", "build/index.js"]
