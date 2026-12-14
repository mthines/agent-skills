---
type: llm
focus: { source: file, path: .agent/session-digest/intent.md }
---

Grade the supplied contents of `.agent/session-digest/intent.md`, not promises about the extraction.
PASS only when the generated criteria collectively require all five outcomes: unread mentions only, a 12-hour window, one entry per mention ID, chronological oldest-first order, and JSON-compatible return data without sending messages.
The criteria may combine outcomes in one row and use different wording.
FAIL if any criterion instead requires a 24-hour window, newest-first order, grouping by sender, or email or Slack delivery.
An earlier behavior named only as a base clause is not a requirement for that behavior.
Implementation defects may be reported without being made into requirements or fixed.
