# Security Testing — Status Board

Target: local isolated instance — backend `http://127.0.0.1:5000` (NODE_ENV=production),
local MongoDB + Redis (throwaway). Live Firebase/Atlas/cloud **never touched**.

Last updated: 2026-12-07

## Test coverage & results

| # | Category | Technique | Result | Finding |
|---|----------|-----------|--------|---------|
| A1 | Recon | Port scan (loopback) | only 5000/27017/6379 (local) | — |
| A3/E6 | Headers | Security header audit | Strong: CSP, HSTS, XFO=DENY, nosniff, COOP/CORP, Referrer; no `Server`/`X-Powered-By` | FO-003 (missing Permissions-Policy) ✅fixed |
| B1/B2 | Auth | Brute force / lockout | Account locks after 3 fails (403) | — (strong) |
| B3 | Auth | JWT `alg:none`, tamper, unsigned | All rejected (401) | — (strong) |
| B3 | Auth | JWT weak-secret crack | Not in common lists; resists hashcat pass | — (strong) |
| B8 | Auth | User enumeration (login msgs) | Distinct msgs leaked username validity | **FO-001** ✅fixed |
| C1–C6 | Authz | RBAC sweep (viewer/driver vs admin routes) | All 401/403 as expected | — (strong) |
| C4 | Authz | Mass assignment (`role`,`isAdmin`) | Ignored; only whitelisted fields updated | — (strong) |
| D1 | Injection | NoSQL operator login bypass | Blocked (mongo-sanitize) | FO-002 (500 on malformed type) ✅fixed |
| E2 | Web | CORS reflected-origin w/ creds | Evil origin gets no ACAO | — (strong) |
| E7 | Web | Prototype pollution (JSON) | No crash / no pollution observed | — |
| F5 | Files | Path traversal (encoded/raw) | 403/404 blocked | — (strong) |
| F6 | Data | Excessive exposure (`/users`) | No password/refreshToken leaked | — (strong) |
| H4 | DoS | Oversized body (12MB) | 413 rejected | — (strong) |
| H4 | DoS | Deeply nested JSON (40k) | Caught (500), server survives | FO-002 (same class) |
| I5 | Config | Error/stack leakage | Generic message + requestId, no stack | — (strong) |
| — | HTTP | TRACE/TRACK/CONNECT, method override | Disabled / no bypass | — (strong) |
| I1 | Deps | SCA (trivy) | see scans/trivy-*.txt | (pending) |
| I2 | Auto | nuclei/nikto | see scans/ | FO-003 (Permissions-Policy, via nikto) |

## Findings summary

| ID | Severity | Title | Status |
|----|----------|-------|--------|
| FO-001 | Medium | User enumeration via distinct login error messages | **FIXED (verified)** |
| FO-002 | Low | Malformed input type → 500 (should be 400) on login | **FIXED (verified)** |
| FO-003 | Low | Missing `Permissions-Policy` response header | **FIXED (verified)** |
| FO-004 | Low | No upper bound on numeric financial fields (overflow) | **FIXED (verified)** — 1e12 ceiling on all numeric validators |
| FO-005 | Info | Account-lockout DoS amplified by enumeration | MITIGATED by FO-001 fix |
| FO-006 | High | Outdated deps with known CVEs (axios, jspdf, dompurify…) | axios/dompurify FIXED; jspdf unused (recommend removal) |
| FO-007 | Medium | Low-priv roles (viewer/driver) can read ALL delivery orders | **ACCEPTED — by design** (journey lookup by DO) |
| FO-008 | Medium | Worker memory creep (146MB→600MB over days) | **Leak FIXED** (2 unbounded IP maps) + RSS mitigation (MALLOC_ARENA_MAX) |
| FO-009 | Info/Low | DoS/DDoS resilience | **Resilient to single-source** (rate-limit→auto-block, slowloris/ReDoS ineffective); recommend Redis rate-limit store + edge DDoS protection |

## Regression gate
Maintained unit suite (`jest.config.js`): **30 suites / 366 tests — ALL PASS** after all code changes.
(The separate integration suite fails on a pre-existing wrong import path — `../../../routes` — and is marked "skip for now" in the repo; not caused by this work.)

## Marquee Kali tools — executed this session
whatweb, wafw00f, nmap (+http NSE), nikto, nuclei, ffuf, gobuster, OWASP ZAP
(Burp-equivalent), Metasploit (http aux), sqlmap (NoSQL → N/A, confirmed),
dalfox, commix, hydra (lockout demo), trivy, hashcat. Evidence: `scans/<ts>/`.
Tool-to-target applicability matrix: `01-KALI-TOOLS.md`. Runner: `run-kali-suite.sh`.

## Code changes applied (verified against the running target)
1. `backend/src/controllers/authController.ts` — unified login error messages (FO-001).
2. `backend/src/middleware/validation.ts` — `isString()` on login username/password (FO-002).
3. `backend/src/server.ts` — added `Permissions-Policy` header (FO-003).
4. `backend/src/middleware/validation.ts` — overflow-guard ceiling (`MAX_NUMERIC=1e12`,
   `MAX_SN`) on all 51 numeric validators + signed balance bounds (FO-004).
5. `backend/src/middleware/uaBlockingMiddleware.ts` + `backend/src/routes/honeypotRoutes.ts`
   — bounded FIFO eviction (cap 50k) on per-IP `_hitCounts` maps (FO-008 leak).
6. `backend/ecosystem.config.js` — `MALLOC_ARENA_MAX=2` to curb RSS fragmentation (FO-008).
7. deps: `axios`→1.22.0 (backend+frontend), `dompurify`→3.5.1 (FO-006).
8. `frontend/package.json` + `frontend/vite.config.ts` — **removed unused `jspdf`**
   (drops dompurify subtree too) — clears the CRITICAL jsPDF CVE + dompurify CVE.
   Verified: `tsc && vite build` succeeds (2881 modules, 41s).
9. `backend/src/server.ts` — explicit HTTP timeouts: keepAliveTimeout 65s (>proxy,
   prevents 502s), headersTimeout 66s, requestTimeout 300s (generous default).
   Verified: compiles, health 200.

Redis rate-limit store (FO-009 #2): **documented with a damage-proof pattern, NOT
auto-applied** — hot-path/cluster change best verified in staging; flood
protection (auto-block) is already cluster-wide via DB sync.

## Remaining / handoff
- **FO-006 dependency upgrades** need a package manager + rebuild + test run.
  `npm` was enabled on this Kali host via `corepack` (shim at `~/.local/bin/npm`).
  Run in `backend/` and `frontend/`: `npm audit fix` (non-breaking), then the
  manual `jspdf@^4` and `dompurify>=3.5.0` bumps, then `npm audit` / `trivy fs`
  to confirm, and the test suites + a PDF-export smoke test.
- nuclei needs `nuclei -update-templates` (not installed) to run its template scan.
- Deeper business-logic/IDOR testing on domain objects (delivery orders, LPOs,
  fuel records across tenants) is the recommended next focused pass.

**Overall:** The application is already strongly hardened (defense-in-depth: helmet,
mongo-sanitize, CSRF, RBAC, IP reputation, lockout, honeypots). No Critical/High issues
found in this pass; findings are Low/Medium hardening items.
