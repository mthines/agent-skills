---
applies-to: "lib/**"
---

# Lesson: consumer contract breaks in lib/ — Review Lens

## Trigger

Every change under `lib/`. Promoted from the fast lane: `reviewer::consumer-impact:contract-break@lib/**` (missed in #8, #15, #22).

## Checklist

- [ ] A changed return value, `null` result, or thrown error of a `lib/` export is checked against every caller in `services/`, including callers the diff does not touch.
