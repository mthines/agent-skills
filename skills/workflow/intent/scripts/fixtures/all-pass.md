<!-- intent:v1 -->
Done when: a signed-in admin can enable SSO and the next login uses it.
- AC-1 [ui:/settings/sso]{apps/web/settings/sso/**} Admin sees an "Enable SSO" toggle — proof: ui
- AC-2 [api:POST /sso/enable]{apps/api/sso/enable.ts} Returns 403 for non-admins — proof: test
- AC-3 [telemetry:sso.enabled] Emits one sso.enabled event per enable — proof: telemetry
- AC-4 [human:design]{apps/web/settings/sso/copy.ts} Toggle copy approved by design — proof: human
<!-- /intent -->

<!-- intent-report:v1 -->
- AC-1 pass @aaaaaaa — evidence: verify-report#ac-1 — files: apps/web/settings/sso/Toggle.tsx
- AC-2 pass @aaaaaaa — evidence: ci:test-api — files: apps/api/sso/enable.ts
- AC-3 pass @aaaaaaa — evidence: telemetry-verify#ac-3 — files: apps/api/sso/events.ts
- AC-4 pass @aaaaaaa — evidence: review by @design — files: none
<!-- /intent-report -->
