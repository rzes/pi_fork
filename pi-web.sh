#!/usr/bin/env bash
# Launch the Pi Web Frontend.
#
# Starts the Node.js web backend (web/server.mjs) which in turn spawns a Pi
# agent child process in RPC mode directly from source (via tsx), exactly like
# pi-test.sh. No build step required.
#
# Usage:
#   ./pi-web.sh                 # default port 8765, initial cwd = pi repo root
#   ./pi-web.sh 8080            # custom port
#   ./pi-web.sh 8080 /some/path # custom port + initial working directory
#   PI_PROVIDER=anthropic PI_MODEL=claude-sonnet-4-20250514 ./pi-web.sh
#
# Environment:
#   PI_PROVIDER / PI_MODEL  default provider + model passed to the agent
#   ANTHROPIC_API_KEY / OPENAI_API_KEY / ...  whatever your provider needs
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

PORT="${1:-8765}"
CWD="${2:-$SCRIPT_DIR}"

# Forward optional provider/model selection to the agent via env.
export PI_PROVIDER="${PI_PROVIDER:-}"
export PI_MODEL="${PI_MODEL:-}"

exec node "$SCRIPT_DIR/web/server.mjs" --port "$PORT" --pi-root "$SCRIPT_DIR" --cwd "$CWD"
