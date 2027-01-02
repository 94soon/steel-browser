ARG NODE_VERSION=22.23.4
# An image to take Chrome from, made from the "chrome" stage below. See manager/update-chrome.sh.
ARG CHROME_IMAGE=chrome

FROM node:${NODE_VERSION}-slim AS base

WORKDIR /app

ENV NODE_ENV="production" \
    PUPPETEER_CACHE_DIR=/app/.cache \
    DISPLAY=:10 \
    PATH="/usr/bin:/app/selenium/driver:${PATH}" \
    CHROME_BIN=/usr/bin/chromium \
    CHROME_PATH=/usr/bin/chromium

LABEL org.opencontainers.image.source="https://github.com/steel-dev/steel-browser"

# The newest security fixes. This image's apt already deletes the packages that it downloads.
RUN apt-get update -qq && \
    DEBIAN_FRONTEND=noninteractive apt-get -yq dist-upgrade && \
    rm -rf /var/lib/apt/lists/*

# What the server needs to run. The package files alone decide this, so a change to the code reuses
# it. No package needs its install script.
FROM node:${NODE_VERSION}-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY api/package.json ./api/
RUN npm ci --omit=dev --workspace=api --ignore-scripts && \
    # For Alpine Linux. npm can't tell that this image isn't.
    rm -rf node_modules/@napi-rs/canvas-linux-*-musl && \
    mkdir -p api/node_modules

FROM node:${NODE_VERSION}-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY api/package.json ./api/
COPY api/extensions/recorder/package.json api/extensions/recorder/package-lock.json ./api/extensions/recorder/
RUN npm ci --include=dev --workspace=api --ignore-scripts & api=$!; \
    npm ci --include=dev --prefix api/extensions/recorder --ignore-scripts && wait $api
COPY api/ ./api/
RUN npm run build --prefix api/extensions/recorder & recorder=$!; \
    npm run build -w api && wait $recorder && \
    rm -rf api/extensions/recorder/node_modules

FROM base AS chrome
# No recommended packages: they bring LLVM, GPU drivers and a printer setup, which Chrome without a
# screen or a GPU never uses.
RUN apt-get update -qq && \
    DEBIAN_FRONTEND=noninteractive apt-get install -yq --no-install-recommends \
    ca-certificates \
    curl \
    dbus \
    fonts-freefont-ttf \
    fonts-ipafont-gothic \
    fonts-kacst \
    fonts-liberation \
    fonts-thai-tlwg \
    fonts-wqy-zenhei \
    nginx \
    procps \
    tini && \
    rm -rf /var/lib/apt/lists/*

# Install Chrome and ChromeDriver. Without another value here, a build reuses an old layer with an
# old Chrome.
ARG CHROME_REFRESH=
RUN apt-get update -qq && \
    DEBIAN_FRONTEND=noninteractive apt-get install -yq --no-install-recommends \
    chromium \
    chromium-driver && \
    rm -rf /var/lib/apt/lists/*

RUN mkdir -p /etc/chromium/policies/managed /etc/opt/chrome/policies/managed \
    && echo '{"URLBlocklist":["file://*"]}' \
    | tee /etc/chromium/policies/managed/00_policy.json > /etc/opt/chrome/policies/managed/00_policy.json

FROM ${CHROME_IMAGE} AS production

RUN mkdir -p /files

# Lets the container run as the unprivileged "node" user, which Chrome's sandbox needs.
RUN touch /run/nginx.pid && \
    chown -R node:node /files /run/nginx.pid /var/lib/nginx /var/log/nginx

EXPOSE 3000 9223

ENV HOST_IP=localhost \
    DBUS_SESSION_BUS_ADDRESS=autolaunch:

# Tini runs as PID 1 to forward signals and reap zombies (like compose `init: true`)
ENTRYPOINT ["/usr/bin/tini", "--", "/app/api/entrypoint.sh"]

# From what changes least to what changes most, so that an update replaces little.
COPY api/selenium ./api/selenium
COPY --from=dependencies /app ./
COPY --chmod=755 api/entrypoint.sh ./api/
COPY api/nginx.conf ./api/
COPY --from=build /app/api/extensions ./api/extensions
COPY --from=build /app/api/build ./api/build

# Node.js keeps the code that it has compiled here, which makes every later start faster. Only the
# user who wrote it can read it.
ENV NODE_COMPILE_CACHE=/var/cache/steel-browser
RUN install -d -o node "$NODE_COMPILE_CACHE"
USER node
RUN LAUNCH_ON_START=false ENABLE_COMMANDS_API=true node api/build/index.js >/tmp/start.log & server=$!; \
    until curl -fs -o /dev/null http://localhost:3000/v1/health; do \
      kill -0 $server || { cat /tmp/start.log; exit 1; }; sleep 0.1; \
    done; \
    kill $server && wait $server && rm /tmp/start.log
USER root
