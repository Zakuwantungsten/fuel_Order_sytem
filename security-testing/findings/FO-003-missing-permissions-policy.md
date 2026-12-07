# [Low] Missing Permissions-Policy response header  (ID: FO-003)
- Category: E6 (Security headers)
- Component: global middleware (`backend/src/server.ts`)
- Status: **FIXED** (verified)
- CVSS (est.): 2.0 (hardening)

## Summary
All other modern security headers were present (CSP, HSTS, XFO=DENY, nosniff,
COOP/CORP, Referrer-Policy) but `Permissions-Policy` was absent (Helmet v5+ no
longer sets it by default). Flagged by nikto.

## Remediation (applied)
Added an explicit `Permissions-Policy` header after the helmet block denying all
powerful browser features (camera, microphone, geolocation, payment, usb, etc.)
— appropriate since this is a headless REST API.

## Re-test result
`Permissions-Policy: accelerometer=(), …, usb=(), interest-cohort=()` now served
on every response. ✅
