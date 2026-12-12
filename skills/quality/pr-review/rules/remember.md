---
title: remember — propose a review-config filter
impact: HIGH
tags:
  - pr-review
  - review-config
---

# `remember` — propose a review-config filter

`/pr-review remember <fact>` turns a maintainer's "stop flagging this" into one `filters:` entry in `.agents/review/config.yaml`, and prints it as a diff for the maintainer to commit.
It writes no memory, edits no file, dispatches nothing, and runs no review.
The entry takes effect on the next review of any PR whose checkout contains it ([`review-config.md` § Filters](../../../../agents/shared/rules/review-config.md#filters)).

## Contents

- [What `remember` accepts](#what-remember-accepts)
- [Build the entry](#build-the-entry)
- [Print the diff](#print-the-diff)
- [What `remember` cannot do](#what-remember-cannot-do)

## What `remember` accepts

Only a suppression: "don't flag …", "stop flagging …", "we don't care about …".
An amplify request ("always check …", "watch for …") is not a filter; answer with the two places that do it, a `REVIEW.md` note or a lens in `.agents/review/lenses/` ([`SKILL.md` § Repo knowledge](../SKILL.md#repo-knowledge-the-reviewer-reads)), and write nothing.

## Build the entry

The entry is `finder:defect-class@glob`.

1. Resolve `$AGENT_SUPPORT` per [`SKILL.md` § Locating the support tree](../SKILL.md#locating-the-support-tree).
2. Infer the finder, the defect class, and the path glob from the fact.
3. Validate the finder and class against the enums with the fingerprint builder, in the same Bash call:

   ```bash
   node "$AGENT_SUPPORT/pr-reviewer/scripts/fingerprint.mjs" build \
     --finder <finder> --defect-class <class> --symbol - --path <a path the glob matches>
   ```

   A non-zero exit names the known values.
4. When the finder, the class, or the path is missing, ask for it in one question that lists the candidates from `FINDERS` and `DEFECT_CLASSES` in `fingerprint.mjs`.

Never invent an entry to make the request succeed: an entry that matches no finding class looks like success and suppresses nothing.

```text
✅ RIGHT
/pr-review remember don't flag maintainability in scripts/eval/golden/
→ quality:maintainability@scripts/eval/golden/**

❌ WRONG
/pr-review remember stop being so picky
→ no finder, no class, no path. Ask which finder and where; never write `stop-being-so-picky`.
```

## Print the diff

Read `.agents/review/config.yaml` in the current checkout.
Print a unified diff that adds the entry under `filters:`, creating the key (or the file) when it is absent, followed by one line:

```diff
--- a/.agents/review/config.yaml
+++ b/.agents/review/config.yaml
@@
 filters:
   - naming-nits
+  - quality:maintainability@scripts/eval/golden/**   # remembered: "don't flag maintainability in scripts/eval/golden/"
```

```text
/pr-review remember: commit this change; the filter applies to the next review of a PR that contains it.
```

## What `remember` cannot do

- Filter a `(blocking)` finding or a `standards` finding: the reviewer never filters either. Say so and write nothing.
- Apply before the entry is committed: the reviewer reads `filters:` from the reviewed checkout, never from this conversation.
