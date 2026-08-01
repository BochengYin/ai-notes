#!/usr/bin/env bash
# Screenshot a built page at a given width, so layout changes get looked at
# rather than reasoned about.
#
#   scripts/shot.sh ai-engineering/loop-vs-graph 1900
#   scripts/shot.sh "" 480                        # the index page
#
# The site builds with base: /ai-notes/, so serving dist/ at the server root
# makes every /ai-notes/_astro/*.css request 404 and the page renders unstyled.
# This symlinks dist/ to ai-notes/ inside a temp root and serves that instead.
set -euo pipefail

PAGE="${1:-}"
WIDTH="${2:-1900}"
HEIGHT="${3:-1100}"
PORT="${PORT:-8899}"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${OUT:-/tmp/ai-notes-shots}"

[ -d "$ROOT/dist" ] || { echo "no dist/ — run npm run build first" >&2; exit 1; }
[ -x "$CHROME" ] || { echo "Chrome not found at $CHROME (override with CHROME=)" >&2; exit 1; }

SERVE="$(mktemp -d)"
ln -s "$ROOT/dist" "$SERVE/ai-notes"
mkdir -p "$OUT"

python3 -m http.server "$PORT" --directory "$SERVE" >/dev/null 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; rm -rf "$SERVE"' EXIT
sleep 1

URL="http://localhost:$PORT/ai-notes/${PAGE:+$PAGE/}"
NAME="$(echo "${PAGE:-index}" | tr '/' '-')-${WIDTH}.png"

"$CHROME" --headless --disable-gpu --hide-scrollbars \
  --window-size="$WIDTH,$HEIGHT" \
  --screenshot="$OUT/$NAME" "$URL" >/dev/null 2>&1

echo "$OUT/$NAME"
