# Plan: rename a saved view in place

## Requirements

1. A view can be renamed in place — [user-stated] — "let me rename a view without recreating it"
2. The new name survives a reload — [inferred] — a rename nobody can find again is not a rename

## Guardrails

- Keep unchanged: the order of the views list — the ticket

## Acceptance Criteria (Definition of Done)

- [ ] AC-1 (covers: R1) [ui:/views] — When the user presses Enter in a view's name field, the list shall show the new name without a page reload.
- [ ] AC-2 (covers: R1) [ui:/views] — When the user presses Escape while renaming, the list shall keep the old name and send no request.
- [ ] AC-3 (covers: R1) [ui:/views] — When the user saves an empty name, the field shall show an inline error and the old name shall stay.
- [ ] AC-4 (covers: R2) [api:PUT /api/views/:id] — When a rename is saved, `PUT /api/views/:id` shall return 200 with the stored name.
- [ ] AC-5 (covers: R2) [ui:/views] — When the page is reloaded after a rename, the list shall show the new name.
