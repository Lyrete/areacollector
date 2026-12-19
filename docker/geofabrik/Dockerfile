# Builds boundary layers from Geofabrik extracts and uploads them to the boundary store.
# Usage: pnpm data:geofabrik:docker [FI-8 …] [--force] [--local]   (see scripts/geofabrik.sh)
#
# Two stages: the script is bundled with its dependencies into one file, so the image carries
# that instead of the app's whole node_modules (≈700 MB). That keeps the image small, which is
# what makes a cached build fast in GitHub Actions (less to fetch from the cache and to load).

FROM node:26-slim AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN npx --yes "$(node -p "require('./package.json').packageManager")" install --frozen-lockfile --ignore-scripts
COPY scripts ./scripts
COPY src/lib ./src/lib
# The banner gives bundled CommonJS dependencies a `require` (for Node built-ins).
RUN node_modules/.bin/esbuild scripts/geofabrik-upload.ts --bundle --platform=node --format=esm \
	--target=node26 --tsconfig=scripts/tsconfig.json --log-level=warning --outfile=dist/geofabrik.mjs \
	"--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"

FROM node:26-slim
RUN apt-get update \
	&& apt-get install -y --no-install-recommends osmium-tool ca-certificates \
	&& rm -rf /var/lib/apt/lists/*
# .env.local is mounted here (scripts/geofabrik.sh), and data/ below it.
WORKDIR /app
COPY --from=build /app/dist/geofabrik.mjs ./geofabrik.mjs
ENTRYPOINT ["node", "geofabrik.mjs"]
