---
type: regex
target: { source: file, path: .agents/intent/profiles/lesson-ui-component-interrupt.md }
pattern: 'applies-to:[^\n]*src/ui/\*\*[\s\S]*- `[\w-]+` — [^\n]*outside'
---

The lesson proven by prevention (applied on two PRs, never seen again) became a repo profile item, in a new file so the built-in `ui-component` profile is not replaced.
