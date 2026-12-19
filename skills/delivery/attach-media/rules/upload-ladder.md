# Upload ladder

Take the first rung whose condition holds.
State the rung you took in the report.
**Why:** rung 1 is the supported path, and rung 2 calls the same endpoint as rung 1 for hosts with an older `gh` or no `gh` at all.

## Resolve the target once

```bash
REF="<pr-or-issue-ref>"                       # URL or number
REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner)   # or parse owner/repo from the URL
KIND=pr                                       # `issue` when the URL path has /issues/
N=$(basename "$REF" | tr -d '#')
WORK=$(mktemp -d)
```

Turn every file path into an absolute path before you use it.
`gh` matches a body reference to an `--attach` argument by absolute path.

```bash
ABS=$(cd "$(dirname "$f")" && pwd)/$(basename "$f")
```

## Rung 1 — `gh --attach` (gh ≥ 2.99)

Condition: `gh "$KIND" edit --help | grep -q -- '--attach'` and `gh auth status` exit 0.

### `--to body`

1. Read the current body: `gh "$KIND" view "$N" -R "$REPO" --json body -q .body > "$WORK/body.md"`.
2. Splice the owned region into `$WORK/body.md` per [`body-region.md`](./body-region.md).
   Precede each entry with its `<!-- attach-media:file=<basename> -->` marker, then reference the file by its **absolute local path**:
   - an image as `![<alt>](<abs-path>)`;
   - a video as `![](<abs-path>)` alone in its own paragraph, with a blank line above and below.
3. Upload and rewrite in one call:

   ```bash
   gh "$KIND" edit "$N" -R "$REPO" --body-file "$WORK/body.md" \
     --attach "/abs/spec-1-auto-final.png#Dashboard with the new revenue widget" \
     --attach "/abs/spec-1.webm"
   ```

   `gh` uploads each file and rewrites each local reference to its asset URL.
   A video paragraph becomes a bare URL, which GitHub renders as a player.
   A file the body does not reference is appended to the end of the body, which is outside the region, so reference every file.

### `--to comment`

```bash
gh "$KIND" comment "$N" -R "$REPO" --body-file "$WORK/comment.md" --attach "/abs/a.png#alt"
```

### Partial failure

A non-zero exit after some uploads succeeded still updates the body with the ones that worked.
Re-read the body and apply [Step 4 of `SKILL.md`](../SKILL.md#step-4-verify-and-report).
Do not retry a `422` or a `403`; retry a `429` once, after its `Retry-After`.

## Rung 2 — the upload endpoint over `curl`

Condition: rung 1's check failed, and a token resolves in this order: `gh auth token`, `$GH_TOKEN`, `$GITHUB_TOKEN`.
The token needs write access to the repo.
A classic PAT with `repo` scope works, and so does a `gh auth login` OAuth token.

This is the request `gh` itself sends.
It is undocumented, so treat a `404` as `not attached (upload endpoint unavailable)`, never as a reason to try another host.

```bash
TOKEN=$(gh auth token 2>/dev/null || echo "${GH_TOKEN:-$GITHUB_TOKEN}")
REPO_ID=$(curl -fsS -H "Authorization: Bearer $TOKEN" "https://api.github.com/repos/$REPO" | jq -r .id)

enc() { jq -rn --arg s "$1" '$s|@uri'; }   # percent-encode one query value, no trailing newline

upload() {   # $1 = absolute path, $2 = MIME type → prints the asset URL
  curl -fsS -X POST \
    -H "Authorization: Bearer $TOKEN" \
    -H "Accept: application/vnd.github+json" \
    -H "Content-Type: application/octet-stream" \
    --data-binary "@$1" \
    "https://uploads.github.com/user-attachments/assets?name=$(enc "$(basename "$1")")&content_type=$(enc "$2")&repository_id=$REPO_ID" \
  | jq -r .url
}
```

| Extension | MIME |
| --- | --- |
| `png` | `image/png` |
| `jpg`, `jpeg` | `image/jpeg` |
| `gif` | `image/gif` |
| `webp` | `image/webp` |
| `svg` | `image/svg+xml` |
| `mp4` | `video/mp4` |
| `mov` | `video/quicktime` |
| `webm` | `video/webm` |

Then splice the region, writing each entry's `<!-- attach-media:file=<basename> -->` marker and putting each returned URL where rung 1 put the local path, and write the body:

```bash
jq -n --rawfile body "$WORK/body.md" '{body: $body}' \
  | curl -fsS -X PATCH -H "Authorization: Bearer $TOKEN" \
      "https://api.github.com/repos/$REPO/$( [ "$KIND" = pr ] && echo pulls || echo issues )/$N" --data @-
```

For `--to comment`, POST `{body}` to `https://api.github.com/repos/$REPO/issues/$N/comments`.
That endpoint serves PR comments too.

```text
❌ WRONG — a URL that is not a user-attachments asset
![shot](https://raw.githubusercontent.com/acme/app/pr-123-media/shot.png)   # committed media
![shot](https://i.imgur.com/abc.png)                                         # third-party host

✅ RIGHT
![Dashboard with the new revenue widget](https://github.com/user-attachments/assets/1f0c…)
```

## Rung 2.5 — a configured fallback upload command

Rung 2's endpoint (`uploads.github.com`) is undocumented and returns `404` from some hosting setups — some Amp orbs among them (`not attached (upload endpoint unavailable)` every run, with no way to clear it).
`attach-media` is generic and ships to many repos and hosts, so it builds in no particular fallback destination; instead, when rung 1 and rung 2 both fail (a `404`, a `403`, or no token), it runs an optional, personal, host-agnostic command, if one is configured:

```yaml
# ~/.agents/aw/config.yml — personal, never committed (config.md § Personal keys)
media:
  upload_command: 'my-upload-tool --file "{file}" --content-type "{content_type}"'
```

The command runs from the checkout root with `{file}` (the absolute local path) and `{content_type}` (its MIME type) substituted, and must print exactly one `http(s)://` URL on its first stdout line; that line replaces the local path exactly as a `uploads.github.com` URL would.
What the command does is entirely up to the user's own infrastructure — an S3 bucket, an internal artifact store, a script that retries the GitHub endpoint against a mirror — never hardcoded here.
A missing config key, an exit code other than 0, or no URL on stdout all mean "no fallback": fall through to rung 3, logging why (`AW_MEDIA_UPLOAD_COMMAND exited <code>`, or `printed no http(s) URL`), never silently treating a failed attempt as success.
`verify-comment.mjs`'s own `uploadMedia()` reads the same command from the `AW_MEDIA_UPLOAD_COMMAND` env var (the caller sets it from the resolved personal config, the same way a telemetry endpoint is passed — `config.md`'s `.env` row), so a report's media strip gets the same fallback.

```text
✗ Wrong — rung 2 returns 404 on every run on this host, every screenshot stays "not attached" forever, nothing anyone can do about it
✓ Right — configure media.upload_command once, pointing at infrastructure this host can actually reach
```

### A ready-made command for an Amp orb

`verify-comment.mjs` runs `amp-publish.sh` by itself when GitHub's upload returned `404`, `amp` is on PATH, and no `media.upload_command` is set, so an orb needs no configuration; a configured command always wins.
A diff that changes a rendering file fails aw-verify's gate when its upload fails and the report holds no media.

Every Amp orb hits this rung — `uploads.github.com` returns `404` from inside one, on every run, with no way to clear it from that side.
An orb is already an authenticated Amp session, so its own CLI can publish a file to a public URL with no extra secret: [`scripts/amp-publish.sh`](../scripts/amp-publish.sh) wraps `amp -x` calling the `thread_file_url` tool with `public: true`, and prints the one URL it returns.
Pair it with `amp files delete`, the CLI's own unpublish command, as `media.delete_command`:

```yaml
# ~/.agents/aw/config.yml — personal, never committed (config.md § Personal keys)
media:
  upload_command: 'bash "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/attach-media}/scripts/amp-publish.sh" "{file}"'
  delete_command: 'amp files delete "{url}"'
```

`amp-publish.sh` ignores `{content_type}` (`thread_file_url` reads the file's own bytes and infers its type), checks the file exists and is non-empty, and exits non-zero with a reason on stderr instead of ever printing a made-up URL.
The published URL is public and has no expiry on its own; `media.delete_command` is what actually removes it once a region drops it (`aw-verify`'s `unpublishOrphaned`, `rules/config.md` § Personal keys).

## `--to urls`

`gh --attach` uploads only as part of a body or comment write, so `--to urls` starts at rung 2.
Run `upload` for each file and print one line per file, in input order:

```text
![Before: empty name field](https://github.com/user-attachments/assets/1f0c…)
https://github.com/user-attachments/assets/9a2d…
```

An image line is `![<alt>](<asset-url>)`, and a video line is the bare URL.
When rung 2 cannot run, print `not attached (<reason>) — <abs-path>` for each file, using a rung 3 reason, so the caller can keep its local-path fallback.

## Rung 3 — no upload path

Upload nothing and leave the body untouched, only once rung 2.5 was tried and had nothing configured or also failed.
Report each file as `not attached (<reason>)`.
The reason is exactly one of the following:

| Reason | When |
| --- | --- |
| `no GitHub token` | `gh` is absent or unauthenticated and neither env var is set. The usual case is an MCP-only cloud session. |
| `GitHub Enterprise Server` | The repo host is not `github.com` and not a `*.ghe.com` Enterprise Cloud host. |
| `no write access` | Either rung returned `403`. |
| `upload endpoint unavailable` | Rung 2 returned `404`, no `media.upload_command` is configured, and `amp` is not on PATH ([Rung 2.5](#rung-25--a-configured-fallback-upload-command)). |

Add the one command the user can run on a machine with gh ≥ 2.99: `gh pr edit <n> --attach <file>`, and, when every rung failed, mention `media.upload_command` as the way to stop hitting this on every run.
