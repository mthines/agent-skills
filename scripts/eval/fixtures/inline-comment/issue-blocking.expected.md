issue (high): 🟠 **Check-run variables rejected at runtime** **(blocking)**

The exhaustive `Record<TriggerKind>` maps `TRIGGER_VARIABLES` and `DESCRIPTIONS` both omit the new kind, so both fail `tsc`.

Evidence: `src/triggers/variables.ts:12` (map) · `src/ui/hover-card.tsx:40`

```ts
"github.check_run": ["conclusion", "name", "started_at"],
```

<sup>`pr-reviewer` · commit `7389036`</sup>

<!-- fp:v2:consumer-impact:contract-break:triggerKinds@src/triggers/kinds.ts -->
