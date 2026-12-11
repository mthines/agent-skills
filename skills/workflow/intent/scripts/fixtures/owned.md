<!-- intent:v1 -->
Done when: a signed-in admin can enable SSO and the next login uses it.
- AC-1 [ui:/settings/sso]{apps/web/settings/sso/**} Admin sees an "Enable SSO" toggle — proof: ui
- AC-2 [api:POST /sso/enable]{apps/api/sso/enable.ts} Returns 403 for non-admins — proof: test
- AC-3 [telemetry:sso.enabled]{apps/api/sso/events.ts} Emits one sso.enabled event per enable — proof: telemetry
- AC-4 [human:design]{apps/web/settings/sso/copy.ts, apps/web/settings/sso/**} Toggle copy approved by design — proof: human
<!-- /intent -->
