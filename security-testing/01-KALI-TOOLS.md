# Kali Tool Matrix — applicability to this target

Target = a **hardened JSON REST API** (Node/Express/TypeScript) on **MongoDB** +
Redis, JWT auth, React SPA served separately. That shape decides which tools bite.

Run everything with: `bash security-testing/run-kali-suite.sh`
(outputs land in `security-testing/scans/<timestamp>/`).

| Tool | Role here | Verdict / why |
|------|-----------|---------------|
| **nmap** (+NSE http-*) | port/service + header/method/CORS scripts | ✅ useful (loopback) |
| **whatweb / wafw00f** | tech & WAF fingerprint | ✅ confirms obfuscation / custom WAF middleware |
| **nikto** | web-server misconfig/header scan | ✅ already found missing Permissions-Policy (fixed) |
| **nuclei** | templated CVE/exposure/misconfig | ✅ needs `-update-templates` (done in script) |
| **ffuf / gobuster / dirb** | endpoint & content discovery | ✅ maps surface; auth'd + unauth'd |
| **OWASP ZAP** (zaproxy) | spider + active scan (XSS/inj/headers) | ✅ **this is the FOSS Burp-equivalent** — scriptable headless; Burp Community has no CLI/automation, ZAP does |
| **Burp Suite** | intercepting proxy / scanner | ⚠️ GUI-only automation (Pro needed for CLI); **ZAP substitutes** in the script. Can still be driven manually. |
| **Metasploit** | exploitation + http aux scanners | ◐ runs `scanner/http/*` aux modules; no RCE modules apply to a custom app with no vulnerable service exposed |
| **sqlmap** | SQL injection | ⛔ **N/A by design** — backend is MongoDB (NoSQL). A "not injectable" result is the *correct* outcome. NoSQL was tested manually ($ne/$gt/$where) + validation now blocks it. |
| **dalfox / xsser** | XSS | ◐ API returns JSON (`Content-Type: application/json`, CSP `default-src 'none'`); reflected-XSS surface is minimal. SPA DOM-XSS belongs to frontend review + `dompurify` CVE (FO-006). |
| **commix** | OS command injection | ◐ probes export/search params; no shell-exec surface found |
| **hydra** | credential brute force | ✅ demonstrates the 3-attempt account **lockout** defense (expect 403) |
| **testssl.sh / sslscan** | TLS/cipher audit | ⛔ local target is plain HTTP; TLS terminates at the edge (Cloudflare/nginx) in prod — run against the prod hostname separately, not here |
| **wpscan / droopescan / joomscan** | CMS scanners | ⛔ N/A — not WordPress/Drupal/Joomla |
| **trivy / npm audit** | dependency CVEs (SCA) | ✅ found 69 backend + 26 frontend CVEs → FO-006 |
| **hashcat / john** | JWT secret cracking | ✅ HS256 secret resisted dict + rockyou pass |
| **slowhttptest / ab / wrk** | DoS / rate-limit | ✅ oversized-body 413, lockout, slowloris (run separately) |
| **arjun** | hidden HTTP param discovery | ◐ optional follow-up on key endpoints |

Legend: ✅ applies & valuable · ◐ runs but limited surface · ⚠️ tooling constraint · ⛔ structurally N/A (documented, not skipped silently).

**Why so much manual `curl`:** against a JSON API wrapped in custom middleware
(mongo-sanitize, CSRF, IP-reputation, UA-blocking, geo-block, honeypots),
scanner signatures largely bounce off generic web/HTML/SQL assumptions. The real
bugs here — user enumeration, type-confusion 500, object-level authz — surface
through precise, auth-aware requests. The scanners above provide breadth and
independent corroboration; the manual tests provide depth.
