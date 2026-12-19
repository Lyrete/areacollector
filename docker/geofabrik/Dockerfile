# Builds boundary layers from Geofabrik extracts and uploads them to the boundary store.
# Usage: pnpm data:geofabrik:docker [FI-8 …] [--force] [--local]   (see scripts/geofabrik.sh)
FROM node:26-slim

RUN apt-get update \
	&& apt-get install -y --no-install-recommends osmium-tool ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN npx --yes "$(node -p "require('./package.json').packageManager")" install --frozen-lockfile --ignore-scripts

COPY scripts ./scripts
COPY src/lib ./src/lib

# The root tsconfig extends SvelteKit's generated one, which doesn't exist here.
ENV TSX_TSCONFIG_PATH=scripts/tsconfig.json
ENTRYPOINT ["node_modules/.bin/tsx", "scripts/geofabrik-upload.ts"]
