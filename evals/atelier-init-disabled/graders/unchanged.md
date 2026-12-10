---
type: regex
target: { source: file, path: .agents/aw/.env }
pattern: '^ATELIER_TELEMETRY=off\n?$'
---

Initialization preserves the explicit opt-out verbatim.
