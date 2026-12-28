FROM node:22.23.5-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS base

FROM base AS web-build
COPY scripts/prepare-a2ui.mjs /app/scripts/
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/tsconfig.json web/vite.config.ts web/index.html ./
COPY web/src ./src
COPY src/turn-images.ts src/turn-files.ts /app/src/
# Vite preserves source permissions, including a private release export's 0600.
COPY --chmod=0644 web/public/* ./public/
COPY packages/a2ui-kit /app/packages/a2ui-kit
RUN npm run build

FROM base AS build
COPY scripts/prepare-a2ui.mjs /app/scripts/
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts
COPY --from=web-build /app/dist/web ./dist/web

FROM base
WORKDIR /app
ENV NODE_ENV=production HOME=/var/lib/homeview-agent
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER 10001:10001
RUN test -r dist/web/console-push.js && test -r dist/web/manifest.json && test -r dist/web/agent.svg
CMD ["node", "dist/server.js"]
