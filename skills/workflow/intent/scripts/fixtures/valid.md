## Summary

Adds SSO enablement for admins.

<!-- intent:v1 -->
Done when: a signed-in admin can enable SSO and the next login uses it.
- AC-1 [ui:/settings/sso] Admin sees an "Enable SSO" toggle — proof: ui
- AC-2 [api:POST /sso/enable]{apps/api/sso/**} Returns 403 for non-admins — proof: test
- AC-3 [human:design] Toggle copy approved by design — proof: human
<!-- /intent -->

Text after the region is ignored.
