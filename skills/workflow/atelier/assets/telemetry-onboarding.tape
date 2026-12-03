# telemetry-onboarding.tape — atelier's first-run telemetry preflight (rules/telemetry.md § First run).
#
# Render: bash scripts/render-telemetry-tape.sh   (from the atelier skill directory; installs nothing,
#   assumes vhs, ttyd, and ffmpeg are already on PATH — see .github/workflows/evals-l1.yml "tape" job).
#
# This tape is a VISUAL demo only: it is re-rendered to prove the commands still work, never diffed
# frame-for-frame — VHS's terminal capture samples in real time, so its own frame timing (and any
# text/ascii export of it) is not reproducible across machines or runs even with zero typing delay
# (tested: identical back-to-back runs on one machine still differ mid-keystroke). The byte-exact,
# CI-diffed transcript and the .env assertions live in scripts/telemetry-env-snapshot.mjs instead,
# which calls telemetry-env.mjs directly — no pty, no sampling, so it is exactly reproducible.

Output telemetry-onboarding.gif

Set Shell bash
Set FontSize 16
Set Width 1000
Set Height 520
Set Theme "Dracula"
Set Padding 16
Set Framerate 24
Set TypingSpeed 45ms

Hide
Type "cd /tmp/atelier-telemetry-tape-demo && export PS1='$ ' HISTFILE=/dev/null && clear"
Enter
Sleep 500ms
Show

Type "# first run: atelier checks for the telemetry export file"
Enter
Sleep 800ms
Type "telemetry-env --check"
Enter
Sleep 1500ms

Type "# missing — create it from the template"
Enter
Sleep 800ms
Type "telemetry-env --init"
Enter
Sleep 1200ms

Type "cat .agents/aw/.env"
Enter
Sleep 2500ms

Type "# every key is present but commented out — safe to leave as is"
Enter
Sleep 1000ms
Type "# say yes to Dash0, and fill in the token"
Enter
Sleep 800ms
Type "telemetry-env --set --token dash0_dummy_token_12345 --dataset default"
Enter
Sleep 1500ms

Type "cat .agents/aw/.env"
Enter
Sleep 2500ms

Type "# a second run never re-prompts — the file already exists"
Enter
Sleep 800ms
Type "telemetry-env --check"
Enter
Sleep 2000ms
