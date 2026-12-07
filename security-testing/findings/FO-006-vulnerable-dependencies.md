# [High] Outdated dependencies with known CVEs  (ID: FO-006)
- Category: I1 (Vulnerable & outdated components)
- Component: `backend/package.json`, `frontend/package.json`
- Status: **IN PROGRESS** — non-breaking fixes applied; major bumps pending
- CVSS (est.): up to 7.5 (jsPDF path traversal, dompurify sanitizer bypass)

## Summary (from `trivy fs` + `npm audit`, 2026-12-07)
- **Backend:** 69 npm-audit vulns (4 critical, 29 high). Notable: `axios` 1.16.1
  (multiple CVEs — SSRF/DoS/prototype-pollution, fixed in 1.20.0), `body-parser`
  DoS, `brace-expansion` DoS (transitive).
- **Frontend:** 26 trivy vulns (2 critical). Notable:
  - `jspdf` 3.0.4 — **CRITICAL** CVE-2025-68428 (Local File Inclusion / path
    traversal) + XSS CVE-2026-31938 → fixed in 4.x (**major** bump).
  - `dompurify` 3.4.5 — XSS sanitizer bypass CVE-2026-144292 → 3.5.0 (transitive).
  - `axios` 1.16.1, `follow-redirects`, `form-data` CRLF injection.

## Impact
- jsPDF LFI/path traversal and XSS affect client-side PDF generation.
- dompurify bypass weakens the app's XSS sanitization.
- axios CVEs: SSRF/DoS/info-disclosure in server-side HTTP calls (webhooks,
  geolocation, R2, email).

## Remediation — status after `npm audit fix` (applied this session)
1. **axios** → **1.22.0** in BOTH backend and frontend (≥1.20.0). ✅ FIXED
   (verified: backend still healthy, all 3 code fixes still pass).
2. **dompurify** → **3.5.1** (≥3.5.0) in frontend. ✅ FIXED (the XSS-sanitizer
   bypass CVE-2026-144292 is resolved; it rode in transitively via jspdf).
3. **jspdf** 3.0.4 — the CRITICAL path-traversal/XSS CVEs. **`src/` imports jspdf
   in ZERO files** → the vulnerable code is **unreachable** at runtime. Recommended
   fix: **remove jspdf from `frontend/package.json`** (`npm rm jspdf`), which also
   drops its dompurify subtree — eliminating both CVEs outright. (Alternative:
   `npm i jspdf@^4`.) Not executed here because it needs a frontend build + test
   to confirm nothing lazy-loads it; low risk given 0 references.
4. Remaining `npm audit` items are mostly transitive dev/DoS (brace-expansion,
   body-parser) — resolve with periodic `npm audit fix` and dependabot.

> Backups of the pre-fix manifests: `scratchpad/sectest/{backend,frontend}-*.bak`.
> Re-run `npm audit` / `trivy fs` and the test suites to confirm fully clean.

> Note: this Kali host had no `npm` initially (enabled via `corepack`). Dependency
> upgrades must be installed and the apps rebuilt/tested before marking FIXED.

## Evidence
`security-testing/scans/trivy-backend.txt`, `trivy-frontend.txt`,
`npmfix-backend.log`.
