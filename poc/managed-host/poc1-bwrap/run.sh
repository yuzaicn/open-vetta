#!/usr/bin/env bash
# PoC 1 launcher. Usage: bash run.sh
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
# --privileged: bwrap needs user namespaces and a fresh /proc; Docker's default seccomp profile and masked /proc block both.
docker run --rm --privileged -v "$DIR":/poc:ro node:22-bookworm-slim bash /poc/in-container.sh
