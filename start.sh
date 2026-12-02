#!/usr/bin/env bash
# AssppWeb launcher for Linux / macOS.
#
#   ./start.sh                  start on :8080
#   ./start.sh --port 9000      another port
#   ./start.sh --rebuild        force a fresh build
#   HTTPS_PROXY=... ./start.sh  proxy for ipatool (Apple endpoints)
#
# Requires: Node.js >= 20. Apple Root CA must be trusted; the script tells you
# the exact command when it is missing.
set -euo pipefail

root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
port=8080
rebuild=0

while [ $# -gt 0 ]; do
  case "$1" in
    --port) port="$2"; shift 2 ;;
    --rebuild) rebuild=1; shift ;;
    *) echo "[asspp] unknown argument: $1" >&2; exit 1 ;;
  esac
done

command -v node >/dev/null 2>&1 || { echo "[asspp] ERROR: Node.js not found" >&2; exit 1; }
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 20 ] || { echo "[asspp] ERROR: Node.js $major is too old (need 20+)" >&2; exit 1; }

info() { echo "[asspp] $*"; }
warn() { echo "[asspp] $*" >&2; }

[ -d "$root/backend/node_modules" ] || { info "installing backend deps"; npm --prefix "$root/backend" install --no-audit --no-fund; }
[ -d "$root/frontend/node_modules" ] || { info "installing frontend deps"; npm --prefix "$root/frontend" install --no-audit --no-fund; }

if [ ! -x "$root/backend/bin/ipatool" ]; then
  warn "backend/bin/ipatool is missing: only browser-only mode will work"
fi

if [ -x "$root/backend/bin/ipatool" ] && ! "$root/backend/scripts/install-apple-root.sh" >/dev/null 2>&1; then
  if command -v openssl >/dev/null 2>&1; then
    info "Apple Root CA may be untrusted; run: sudo $root/backend/scripts/install-apple-root.sh"
  fi
fi

if [ "$rebuild" -eq 1 ] || [ ! -f "$root/backend/dist/index.js" ] || [ ! -f "$root/backend/public/index.html" ]; then
  info "building backend"
  npm --prefix "$root/backend" run build
  info "building frontend"
  npm --prefix "$root/frontend" run build
  info "publishing frontend"
  rm -rf "$root/backend/public"
  cp -r "$root/frontend/dist" "$root/backend/public"
fi

if [ -n "${HTTPS_PROXY:-${https_proxy:-}}" ]; then
  info "using proxy ${HTTPS_PROXY:-$https_proxy}"
else
  warn "no HTTPS_PROXY set; if Apple endpoints time out, export HTTPS_PROXY first"
fi

info "starting on http://localhost:$port"
cd "$root/backend"
PORT="$port" exec node dist/index.js
