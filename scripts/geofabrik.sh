#!/bin/sh
# Runs scripts/geofabrik-upload.ts in Docker (Node + osmium, nothing to install locally).
#   pnpm data:geofabrik:docker [FI-8 SE-7 …] [--force] [--local]
#   pnpm data:geofabrik:docker --delete [--hard] FI-10 …   (asks first; --yes skips the question)
# The Blob token comes from .env.local (BLOB_READ_WRITE_TOKEN=…, quoted or not). Downloads are cached in data/geofabrik/.
set -eu
cd "$(dirname "$0")/.."
IMAGE=areacollector-geofabrik
# Quiet unless the build fails (Docker's legacy builder also prints a deprecation notice).
echo 'Building the geofabrik image…' >&2
if ! BUILD_LOG=$(docker build --quiet -f docker/geofabrik/Dockerfile -t "$IMAGE" . 2>&1); then
	printf '%s\n' "$BUILD_LOG" >&2
	exit 1
fi
mkdir -p data
# Mounted rather than passed with --env-file, which would keep quotes around values.
ENV_FILE=""
if [ -f .env.local ]; then ENV_FILE="-v $PWD/.env.local:/app/.env.local:ro"; fi
TTY=""
if [ -t 1 ]; then TTY="-t"; fi # progress bar in terminals, plain lines otherwise
if [ -t 0 ]; then TTY="$TTY -i"; fi # so --delete can ask
# shellcheck disable=SC2086 # ENV_FILE and TTY are intentionally split / dropped when empty
exec docker run --rm $TTY \
	--user "$(id -u):$(id -g)" \
	-v "$PWD/data:/app/data" \
	$ENV_FILE \
	${BOUNDARY_STORE_DIR:+-e BOUNDARY_STORE_DIR="$BOUNDARY_STORE_DIR"} \
	${GEOFABRIK_URL:+-e GEOFABRIK_URL="$GEOFABRIK_URL"} \
	"$IMAGE" "$@"
