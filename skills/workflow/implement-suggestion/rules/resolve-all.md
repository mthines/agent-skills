# `--resolve-all` modifier

Loaded only when `--resolve-all` is in `$ARGUMENTS`.
Without it, non-fix comments are reported and their threads stay open.
`review-loop` passes it so the loop can converge a PR to zero open threads.
It composes with `--watch`; free-text mode ignores it.

## Dispositions

Every fetched thread gets one disposition, and the worker closes each one it can honestly close:

| Disposition | Thread action |
| --- | --- |
| Fix applied (`apply`) | reply `Addressed in <sha>` + resolve (the worker's step 6) |
| `question` | reply with the answer + resolve |
| `discussion`, a `decline` from Phase 4, or a gate `skip` | reply with the rationale + resolve |
| `praise` | dropped, no thread action |
| Human-judgment flag: a Phase 4 `surface` (a Must-fix, a score in the surface band, a gate failure, or a flag against a sealed `AC-<n>`) | reply noting why it is flagged + **leave open** |

The last row is the safety valve: a live finding is never force-resolved.

## Per-phase changes

| Phase | Change under `--resolve-all` |
| --- | --- |
| 3 — Classify | `discussion` and `question` carry into the pack as reply-only entries instead of being only reported. |
| 5 — Pack | Set `resolve-all: true` and write the `## Reply-only` section: one entry per question, discussion, decline, skip, and flag, with its `disposition` (`answer` / `discussion` / `decline` / `flag`), thread ID, and the exact reply text. |
| 6 — Apply | After the push and the fix-thread resolves, the worker's step 7 posts every reply-only entry and resolves it, except a `flag`, which stays open. |
| 7 — Report | Add an `Answered` column: threads closed with a reply and no commit. `Surfaced` then counts only the flags left open; `Surfaced` = `0` means the PR has zero open threads, which is what `review-loop` converges on. List each open flag on its own line. |

## Hard rule

Resolving a thread to make a loop terminate is forbidden: close only a thread whose fix landed, whose question was answered, whose discussion was taken, or whose change was declined with a written rationale.
