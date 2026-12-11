---
targets: ^api:(POST|PUT|PATCH|DELETE) , ^data:
applies-to: apps/api/**/routes/**, apps/api/**/handlers/**
---

# Agent tools (repository example)

Copy this file to `.agents/intent/profiles/agent-tools.md` in a repository whose agent must reach every feature a user can.
It applies when a criterion writes to an API (`api:POST|PUT|PATCH|DELETE …`) or changes stored data (`data:…`), or when a changed file sits under the routes or handlers globs; edit both lines to match the repository's paths.

## Items

- `tool` — for each operation the change adds or changes, the agent has a tool that performs it, registered where the other tools are (name the registry and the nearest existing tool) — proof: test
- `schema` — the tool's input schema matches the operation's validation: same required fields, same limits, so the agent cannot send what the API rejects — proof: test
- `permissions` — the tool runs with the user's permissions, never broader ones: a caller without the permission gets the same 403 through the tool — proof: test
- `discoverable` — the tool's name and description say what it does and when to use it, in the words a user would ask with — proof: human|test

```text
✗ - AC-5 [lib:agent-tools] Agent can manage views — proof: test `true`
✓ - AC-5 [lib:agent-tools]{apps/agent/tools/views.ts} create_view, update_view, and delete_view are registered beside create_dashboard and pass the tool contract test — proof: test `pnpm vitest run apps/agent/tools/views.test.ts`
```

```text
Covers agent-tools: tool=AC-5; schema=AC-6; permissions=AC-7; discoverable=AC-8
```
