Example:

<!-- intent:v1 -->
Done when: example.
- AC-1 [ui:/x] Example — proof: ui
<!-- /intent -->

<!-- intent:v1 -->
Done when: SSO works.
- AC-1 [ui:/settings/sso] Admin sees a toggle — proof: ui
- AC-2 [api:POST /sso/enable] Returns 403 — proof: test
<!-- /intent -->
