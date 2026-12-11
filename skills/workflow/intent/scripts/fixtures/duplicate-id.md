<!-- intent:v1 -->
Done when: SSO works.
- AC-1 [ui:/settings/sso] Admin sees a toggle — proof: ui
- AC-2 [api:POST /sso/enable] Returns 403 for non-admins — proof: test
- AC-2 [api:POST /sso/disable] Returns 403 for non-admins — proof: test
<!-- /intent -->
