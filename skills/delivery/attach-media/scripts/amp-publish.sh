#!/bin/bash
# amp-publish.sh — an opt-in `media.upload_command` for rung 2.5 of the upload ladder
# (rules/upload-ladder.md § Rung 2.5), for repos whose checkout runs in an Amp orb.
#
# Rung 2's endpoint, uploads.github.com, returns 404 from every Amp orb — there is no
# token or `gh` version that fixes that, so it is never retried. An Amp orb's own CLI
# can still publish a file to a public URL with no extra secrets: the orb is already an
# authenticated Amp session. This script asks a fresh `amp -x` turn to call the
# `thread_file_url` tool (`public: true`) on the file and prints the URL it returns.
#
# Usage: amp-publish.sh <file> [content_type]
#   <file>          Required. A local path to an existing, non-empty file.
#   [content_type]  Accepted for the upload_command contract's {content_type}
#                   substitution but unused: thread_file_url reads the file's own
#                   bytes and infers its type, so passing the wrong one changes nothing.
#
# Prints exactly one https:// URL on its first (and only) stdout line, or exits non-zero
# with a reason on stderr — never a made-up URL.
#
# Pair it with `media.delete_command: 'amp files delete "{url}"'`: that one is a direct
# CLI call and needs no wrapper.
#
# Requires: the `amp` CLI on PATH and signed in — true by construction in every Amp orb,
# so this script takes no credential of its own.
set -euo pipefail

FILE=${1:?"usage: amp-publish.sh <file> [content_type]"}

if [ ! -f "$FILE" ] || [ ! -s "$FILE" ]; then
  echo "amp-publish.sh: not a file, or empty: $FILE" >&2
  exit 1
fi

if ! command -v amp >/dev/null 2>&1; then
  echo "amp-publish.sh: amp CLI not found on PATH (not running in an Amp orb?)" >&2
  exit 1
fi

ABS="$(cd "$(dirname "$FILE")" && pwd)/$(basename "$FILE")"

# A fresh, local, non-interactive turn: no new thread is created in the user's workspace,
# and no network beyond Amp's own API is needed. --executor local keeps it on this host
# instead of spawning another orb.
OUT=$(amp -x "Use code_exec to import thread_file_url from \"amp\" and call it exactly once with path set to \"$ABS\" and public set to true. Then output ONLY the resulting https:// URL on its own line — no markdown, no explanation, nothing before or after it." --executor local 2>/dev/null) || {
  echo "amp-publish.sh: amp -x failed" >&2
  exit 1
}

URL=$(printf '%s\n' "$OUT" | grep -oE 'https://[^[:space:])"]+' | head -1 || true)

if [ -z "$URL" ]; then
  echo "amp-publish.sh: amp -x printed no https:// URL" >&2
  exit 1
fi

printf '%s\n' "$URL"
