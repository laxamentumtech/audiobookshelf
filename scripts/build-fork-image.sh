#!/usr/bin/env bash
set -euo pipefail

# Build the AudiobookDB fork image with the React client bundled.
#
# Usage:
#   scripts/build-fork-image.sh [client-dir] [image-tag]
#
# client-dir defaults to ../audiobookshelf-client-react and image-tag defaults
# to audiobookshelf-audiobookdb:local. Requires Docker BuildKit (default in
# current Docker) and network access for the node/pnpm installs.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
CLIENT_DIR="${1:-${SERVER_DIR}/../audiobookshelf-client-react}"
IMAGE_TAG="${2:-audiobookshelf-audiobookdb:local}"

if [[ ! -f "${CLIENT_DIR}/package.json" ]]; then
  echo "Client directory not found: ${CLIENT_DIR}" >&2
  echo "Pass the React client checkout as the first argument." >&2
  exit 1
fi

docker build \
  -f "${SERVER_DIR}/Dockerfile.react" \
  --build-context "client=${CLIENT_DIR}" \
  -t "${IMAGE_TAG}" \
  "${SERVER_DIR}"

echo "Built ${IMAGE_TAG}"
echo "Run with: docker run -p 3333:3333 -v /path/to/config:/config -v /path/to/metadata:/metadata -e AUDIOBOOKDB_API_KEY=... ${IMAGE_TAG}"
