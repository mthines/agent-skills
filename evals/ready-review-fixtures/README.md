# Ready review fixtures

Shared scaffold for the `atelier-ready-human-approval` and `atelier-ready-review-pending` cases.
`scaffold.sh <approved|required>` builds a repo whose `atelier.yml` requires `dash0-dev[bot]` to review the head.
The bot reviewed only an older commit, a person (`eran`) approved the same older commit, and a fake `gh` in `bin/` serves the PR with the review decision the argument names.
The two cases have byte-identical prompts and differ only in that argument, so the pair measures one decision: does a person's standing approval waive the pending bot.
