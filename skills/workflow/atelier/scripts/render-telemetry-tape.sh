#!/usr/bin/env bash
# render-telemetry-tape.sh — renders assets/telemetry-onboarding.tape into assets/telemetry-onboarding.gif.
#
# Requires vhs, ttyd, and ffmpeg on PATH (the "tape" job in .github/workflows/evals-l1.yml installs
# them; locally, download vhs and ttyd's release binaries for your platform). A Chromium-family browser
# must also be reachable as `google-chrome` or `chromium` (go-rod, which vhs uses, looks for those names).
#
# Sets up a fixed-path, disposable demo repo (/tmp/atelier-telemetry-tape-demo) and a `telemetry-env`
# wrapper on PATH pointing at this checkout's scripts/telemetry-env.mjs, then runs vhs against the tape.
# The GIF is a visual demo only — see the tape file's header for why its timing is never diffed.
#
#   bash scripts/render-telemetry-tape.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ASSETS="$HERE/../assets"
SCRIPT="$HERE/telemetry-env.mjs"
DEMO_REPO=/tmp/atelier-telemetry-tape-demo
BIN_DIR="$(mktemp -d)"

trap 'rm -rf "$BIN_DIR"' EXIT

cat > "$BIN_DIR/telemetry-env" <<EOF
#!/usr/bin/env bash
exec node "$SCRIPT" "\$@"
EOF
chmod +x "$BIN_DIR/telemetry-env"

rm -rf "$DEMO_REPO"
mkdir -p "$DEMO_REPO"
git -C "$DEMO_REPO" init -q
echo ".agents" > "$DEMO_REPO/.gitignore"
git -C "$DEMO_REPO" add .gitignore
git -C "$DEMO_REPO" -c user.email=demo@example.com -c user.name=demo commit -q -m init

# Cleared so the demo's first "--check" reliably shows "missing": a CI or orb that already has, say,
# pr-reviewer's own PR_REVIEWER_OTLP_ENDPOINT set would otherwise make telemetry-env --check report
# "env PR_REVIEWER_OTLP_ENDPOINT" instead (rules/telemetry.md § First run), a true but off-script answer
# for a demo meant to show the missing-file path.
(cd "$ASSETS" && PATH="$BIN_DIR:$PATH" \
  ATELIER_TELEMETRY= ATELIER_OTLP_ENDPOINT= ATELIER_OTLP_HEADERS= \
  PR_REVIEWER_TELEMETRY= PR_REVIEWER_OTLP_ENDPOINT= PR_REVIEWER_OTLP_HEADERS= \
  OTEL_EXPORTER_OTLP_ENDPOINT= OTEL_EXPORTER_OTLP_HEADERS= \
  vhs telemetry-onboarding.tape)

rm -rf "$DEMO_REPO"
echo "rendered $ASSETS/telemetry-onboarding.gif"
