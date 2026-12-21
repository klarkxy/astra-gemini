#!/bin/sh
set -e

umask 077
export ASTRA_MODE="${ASTRA_MODE:-docker}"
DATA=$(node /app/src/data-root.mjs)
case "$DATA" in /*) ;; *) exit 1 ;; esac
export ASTRA_BRIDGE_ROOT="$DATA"
unset ASTRA_MIGRATE_FROM

gen_hex() {
  node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
}

if [ -z "$ASTRA_TOKEN" ]; then
  [ -f "$DATA/token.txt" ] || gen_hex > "$DATA/token.txt"
  ASTRA_TOKEN=$(cat "$DATA/token.txt")
fi
export ASTRA_TOKEN

if [ -z "$ASTRA_JOIN_TOKEN" ]; then
  [ -f "$DATA/join-token.txt" ] || gen_hex > "$DATA/join-token.txt"
  ASTRA_JOIN_TOKEN=$(cat "$DATA/join-token.txt")
fi
export ASTRA_JOIN_TOKEN

if [ -z "$ASTRA_ADMIN_KEY" ]; then
  [ -f "$DATA/admin-key.txt" ] || gen_hex > "$DATA/admin-key.txt"
  ASTRA_ADMIN_KEY=$(cat "$DATA/admin-key.txt")
fi
export ASTRA_ADMIN_KEY

if [ -z "$ASTRA_MCP_PATH_TOKEN" ]; then
  [ -f "$DATA/mcp-path.txt" ] || gen_hex > "$DATA/mcp-path.txt"
  ASTRA_MCP_PATH_TOKEN=$(cat "$DATA/mcp-path.txt")
fi
export ASTRA_MCP_PATH_TOKEN

if [ ! -f "$DATA/projects.json" ]; then
  cp /app/docker/projects.default.json "$DATA/projects.json"
fi

node /app/docker/settings-init.mjs

exec node /app/src/server.mjs
