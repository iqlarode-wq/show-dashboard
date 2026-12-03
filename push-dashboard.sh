#!/bin/bash
# Deploy Dashboard
# Usage: bash ~/show-dashboard-test/push-dashboard.sh
#
# Architecture (since 2026-06-10 PM): the dashboard is SERVED BY CLOUDFLARE
# at https://fuse-dashboard-proxy.iqlarodework.workers.dev/ (worker + static
# asset). Data is fetched live from Airtable through the same worker, so this
# script is only needed when the PAGE or WORKER code changes — never for data.
# GitHub remains as a code backup only (its Pages deploys are unreliable).

REPO_DIR="$HOME/show-dashboard-test"
FILE="$REPO_DIR/index.html"

cd "$REPO_DIR" || exit 1

# ══════════════════════════════════════════════════════
# PRE-DEPLOY VALIDATION
# ══════════════════════════════════════════════════════
echo "🔍 Validating dashboard before deploy..."

ERRORS=0

BYTES=$(wc -c < "$FILE" 2>/dev/null)
if [ -z "$BYTES" ] || [ "$BYTES" -lt 15000 ]; then
    echo "❌ FAIL: index.html is too small ($BYTES bytes). Core code may be missing."
    ERRORS=$((ERRORS + 1))
fi
if [ -n "$BYTES" ] && [ "$BYTES" -gt 300000 ]; then
    echo "❌ FAIL: index.html is huge ($BYTES bytes) — looks like baked-in data crept back in."
    ERRORS=$((ERRORS + 1))
fi

for TOKEN in "fuse-dashboard-proxy" "async function loadAll" "function renderDetail" "function renderList" "function buildModel" "function computeRadar" "async function toggleMail" "function tryPin" "pinGate" "dash_pin" "viwT3CcaSHtTVAZBi"; do
    if ! grep -q "$TOKEN" "$FILE"; then
        echo "❌ FAIL: Missing critical piece: $TOKEN"
        ERRORS=$((ERRORS + 1))
    fi
done

if grep -q 'Updated: [A-Z][a-z]* [0-9]' "$FILE"; then
    echo "❌ FAIL: Found a hardcoded 'Updated:' date — data must come live from Airtable."
    ERRORS=$((ERRORS + 1))
fi

if command -v node >/dev/null 2>&1; then
    awk '/<script>/{f=1;next} /<\/script>/{f=0} f' "$FILE" > /tmp/dash-check.js
    if ! node --check /tmp/dash-check.js 2>/tmp/dash-check-err; then
        echo "❌ FAIL: JavaScript syntax error:"
        cat /tmp/dash-check-err
        ERRORS=$((ERRORS + 1))
    fi
fi

# Show Hours page (time.html) — same rules: sane size, key pieces present, script parses.
TIME_FILE="$REPO_DIR/time.html"
TBYTES=$(wc -c < "$TIME_FILE" 2>/dev/null)
if [ -z "$TBYTES" ] || [ "$TBYTES" -lt 15000 ] || [ "$TBYTES" -gt 300000 ]; then
    echo "❌ FAIL: time.html is missing or an unexpected size ($TBYTES bytes)."
    ERRORS=$((ERRORS + 1))
fi
for TOKEN in "fuse-dashboard-proxy" "tbl3IbfS8Elvlkddx" "function countHours" "function wallToUtc" "async function doPush" "function renderDay" "function renderReview" "function renderOt" "/timedrafts" "dash_pin"; do
    if ! grep -q "$TOKEN" "$TIME_FILE"; then
        echo "❌ FAIL: time.html is missing a critical piece: $TOKEN"
        ERRORS=$((ERRORS + 1))
    fi
done
if command -v node >/dev/null 2>&1; then
    awk '/<script>/{f=1;next} /<\/script>/{f=0} f' "$TIME_FILE" > /tmp/time-check.js
    if ! node --check /tmp/time-check.js 2>/tmp/time-check-err; then
        echo "❌ FAIL: JavaScript syntax error in time.html:"
        cat /tmp/time-check-err
        ERRORS=$((ERRORS + 1))
    fi
    cp "$REPO_DIR/worker.js" /tmp/worker-check.mjs   # .mjs so older Node versions read it as a module
    if ! node --check /tmp/worker-check.mjs 2>/tmp/worker-check-err; then
        echo "❌ FAIL: JavaScript syntax error in worker.js:"
        cat /tmp/worker-check-err
        ERRORS=$((ERRORS + 1))
    fi
fi

# Offline copy (sw.js) and the hosted font — both pages depend on them since r16 / t1.4.
FONT_FILE="$REPO_DIR/fonts/dm-sans-latin-wght-normal.woff2"
FBYTES=$(wc -c < "$FONT_FILE" 2>/dev/null)
if [ -z "$FBYTES" ] || [ "$FBYTES" -lt 10000 ]; then
    echo "❌ FAIL: the font file is missing or truncated ($FONT_FILE)."
    ERRORS=$((ERRORS + 1))
fi
if [ ! -s "$REPO_DIR/sw.js" ] || ! grep -q "showops-shell-" "$REPO_DIR/sw.js"; then
    echo "❌ FAIL: sw.js (the offline copy script) is missing or not the expected file."
    ERRORS=$((ERRORS + 1))
elif command -v node >/dev/null 2>&1 && ! node --check "$REPO_DIR/sw.js" 2>/tmp/sw-check-err; then
    echo "❌ FAIL: JavaScript syntax error in sw.js:"
    cat /tmp/sw-check-err
    ERRORS=$((ERRORS + 1))
fi

if [ "$ERRORS" -gt 0 ]; then
    echo ""
    echo "🚫 BLOCKED: $ERRORS validation error(s). Fix the issues before deploying."
    exit 1
fi

echo "✅ All validations passed."
echo ""

# ══════════════════════════════════════════════════════
# DEPLOY TO CLOUDFLARE (the real publish)
# ══════════════════════════════════════════════════════
mkdir -p "$REPO_DIR/public"
cp "$FILE" "$REPO_DIR/public/index.html"
cp "$TIME_FILE" "$REPO_DIR/public/time.html"
[ -f "$REPO_DIR/pull.html" ] && cp "$REPO_DIR/pull.html" "$REPO_DIR/public/pull.html"   # Pull Status page (/pull), added 2026-12-03. Optional: without the file the deploy goes ahead as before.
cp "$REPO_DIR/sw.js" "$REPO_DIR/public/sw.js"
mkdir -p "$REPO_DIR/public/fonts"
cp "$FONT_FILE" "$REPO_DIR/public/fonts/"
[ -f "$REPO_DIR/_headers" ] && cp "$REPO_DIR/_headers" "$REPO_DIR/public/_headers"

echo "☁️  Deploying to Cloudflare..."
npx wrangler deploy
if [ $? -ne 0 ]; then
    echo "❌ Cloudflare deploy failed. If it asked you to log in, run: npx wrangler login"
    exit 1
fi

echo ""
echo "✅ Dashboard live at:"
echo "   https://fuse-dashboard-proxy.iqlarodework.workers.dev/"
echo "   https://fuse-dashboard-proxy.iqlarodework.workers.dev/time   (Show Hours)"
echo ""

# ══════════════════════════════════════════════════════
# GITHUB BACKUP (best-effort; failures here don't matter)
# ══════════════════════════════════════════════════════
git config user.email "iqlarode@gmail.com" 2>/dev/null
git config user.name "Iq" 2>/dev/null

git add index.html public/index.html time.html public/time.html sw.js public/sw.js _headers public/_headers fonts public/fonts public/manifest.json worker.js push-dashboard.sh wrangler.toml SETUP.md 2>/dev/null
git add pull.html public/pull.html 2>/dev/null   # Pull Status page, added 2026-12-03
if ! git diff --cached --quiet 2>/dev/null; then
    git commit -m "Update dashboard $(date '+%Y-%m-%d %H:%M')"
fi
# GIT_TERMINAL_PROMPT=0: if credentials are missing, fail fast instead of hanging at a username prompt (bit us 2026-07-29)
GIT_TERMINAL_PROMPT=0 git push origin main 2>/dev/null && echo "📦 GitHub backup pushed." || echo "⚠️  GitHub backup push failed (non-critical — Cloudflare is live). To retry by hand: git -C ~/show-dashboard-test push origin main"
