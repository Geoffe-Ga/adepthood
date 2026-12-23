#!/usr/bin/env bash
# Ask a running web image for what production needs from it, and exit 1 on the
# first wrong answer. Used by .github/workflows/web-image.yml, which builds
# frontend/Dockerfile; no other gate runs the real nginx or its rendered conf.
# Usage: scripts/frontend/web-image-smoke.sh <base-url> <api-origin>
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: $(basename "$0") <base-url> <api-origin>" >&2
  exit 2
fi
base="${1%/}"
api_origin="$2"
work="$(mktemp -d)"
trap 'rm -r -- "$work"' EXIT

fail() {
  echo "web-image-smoke: $*" >&2
  exit 1
}

# fetch <path> <expected status>: leaves the reply in $work/head and $work/body.
fetch() {
  local status
  status="$(curl -sS --max-time 10 -D "$work/head" -o "$work/body" -w '%{http_code}' "$base$1")" \
    || fail "$1 did not answer"
  [[ "$status" == "$2" ]] || fail "$1 answered $status, expected $2"
}

header() {
  grep -i "^$1:" "$work/head" | tr -d '\r' || true
}

fetch / 200
grep -q '<div id="root"' "$work/body" || fail "/ is not the app's index.html"
[[ "$(header X-Frame-Options)" == *DENY* ]] || fail "/ lost X-Frame-Options"
policy="$(header Content-Security-Policy)"
[[ "$policy" == *"connect-src 'self' $api_origin "* ]] || fail "/ policy does not name $api_origin"
[[ "$policy" != *__BUILD_* ]] || fail "/ policy still holds its build placeholder"

script="$(grep -oE 'src="/[^"]+\.js"' "$work/body" | head -n 1 | cut -d'"' -f2)" || true
[[ -n "$script" ]] || fail "index.html names no script"
fetch "$script" 200
[[ "$(header Content-Type)" == *javascript* ]] || fail "$script is not served as JavaScript"
[[ "$(header Cache-Control)" == *immutable* ]] || fail "$script is not cached as immutable"

# A deep link reaches the app; a scanner probe does not.
fetch /journal/today 200
grep -q '<div id="root"' "$work/body" || fail "a deep link does not fall back to index.html"
fetch /wp-admin/setup.php 404

echo "web-image-smoke: the image serves the app, its policy, its scripts and its 404s"
