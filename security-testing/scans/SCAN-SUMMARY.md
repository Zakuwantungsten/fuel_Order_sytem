# Automated Kali scan summary — 2026-12-07

Target: `http://127.0.0.1:5000` (local isolated). Evidence dir: `scans/20261207-023235/`.

| Tool | Purpose | Result |
|------|---------|--------|
| whatweb | tech fingerprint | 403 at `/`, full hardened header set; no `Server`/`X-Powered-By` |
| wafw00f | WAF detection | No *commercial* WAF signature (defense is app-layer middleware) |
| nmap +http NSE | methods/headers/CORS/enum | Service fingerprint **unrecognized** (obfuscation); TRACE off; headers strong |
| nikto | web misconfig | Only missing `Permissions-Policy` → **fixed (FO-003)** |
| **nuclei** (full templates) | CVE/exposure/misconfig | **0 findings** |
| ffuf (auth) | content discovery /api/v1 | Bad paths (wp-admin, phpmyadmin, shell…) → **403 honeypot**; no leaked routes |
| gobuster (unauth) | dir brute | No sensitive dirs |
| **OWASP ZAP** | spider + active scan | **Blocked at root (403)** by WAF middleware; needs auth context for deeper DAST |
| **Metasploit** http aux | version/options/headers/dirs | Headers strong; no sensitive dirs (weird paths → 400) |
| **sqlmap** | SQLi | **Not injectable** (correct — MongoDB/NoSQL) |
| dalfox | XSS | **No XSS** |
| commix | OS command injection | No injection surface (probe limited by JSON/header escaping) |
| hydra | credential brute | Tool can't drive JSON+Bearer login cleanly; **lockout proven manually** (3 fails → 403) |
| trivy / npm audit | dependency CVEs | → FO-006 (axios/dompurify fixed; jspdf unused) |
| hashcat | JWT secret crack | HS256 secret resisted dict + rockyou |

**Net:** automated breadth corroborates the manual depth — no Critical/High
exploitable issue surfaced by the scanners. The app actively repels generic
DAST/scanners (honeypot 403s, fingerprint obfuscation, UA/attack-pattern blocks).

**Tool limitations worth knowing:** sqlmap is structurally N/A on NoSQL; ZAP/Burp
need an authenticated context + UA replacer to scan past the WAF; hydra/commix are
built for form-encoded targets and don't cleanly drive a JSON+Bearer API (manual
tests covered those categories).
