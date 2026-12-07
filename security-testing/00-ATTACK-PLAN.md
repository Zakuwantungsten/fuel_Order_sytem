# Fuel Order — Offensive Security Test Plan & Attack Catalog

> **Scope & authorization.** This is authorized testing of **our own application**, run only
> against a **local, isolated instance** on this Kali machine. We never attack the live
> Firebase-hosted site, MongoDB Atlas, Redis cloud, email providers, or any third party.
> Target DB/cache are throwaway local containers/binaries seeded with fake data.
>
> Target under test:
> - Backend API: `http://127.0.0.1:5000` (Node/Express/TypeScript, JWT auth)
> - Frontend SPA: `http://127.0.0.1:3000` (React/Vite, static) — tested for client-side issues only
> - Data stores: local MongoDB (`127.0.0.1:27017`, db `fuel-order-test`) + local Redis — **isolated**

## How this engagement runs

1. **Stand up** an isolated copy of the stack (never prod data).
2. **Recon & map** the full attack surface (routes, auth model, inputs).
3. **Attack by category** (table below), using Kali tools + hand-crafted requests.
4. **Record every finding** in `findings/` with severity, repro, and evidence.
5. **Fix** in code, **re-test** the same attack, mark resolved. Loop until clean.
6. Track status in `STATUS.md` and per-category result files.

Severity uses CVSS-style buckets: **Critical / High / Medium / Low / Info**.

---

## Attack categories, techniques & Kali tooling

Legend: ✅ installed & planned · ⚙️ via script/curl · 🧪 manual.

### A. Reconnaissance & surface mapping
| # | Technique | Tool(s) |
|---|-----------|---------|
| A1 | Port / service discovery (localhost) | `nmap`, `masscan` ✅ |
| A2 | TLS/cipher audit (if HTTPS term) | `testssl.sh`, `openssl`, `nmap --script ssl-*` ✅ |
| A3 | HTTP fingerprinting, headers, methods | `nmap http-*`, `curl -I`, `nikto` ✅ |
| A4 | Route/endpoint enumeration | source map + `ffuf`, `gobuster`, `dirb` ✅ |
| A5 | Hidden param discovery | `arjun` ✅ |
| A6 | Secrets / info leakage in responses & source maps | `grep`, `nuclei` exposures ✅ |

### B. Authentication & session
| # | Technique | Tool(s) |
|---|-----------|---------|
| B1 | Credential brute force / password spray | `hydra`, `ffuf`, ⚙️ | 
| B2 | Rate-limit / lockout bypass (header spoof, casing, distributed) | ⚙️ curl |
| B3 | JWT attacks: `alg:none`, weak secret, kid/jku, claim tampering | ⚙️ `jwt_tool`-style scripts, `hashcat` |
| B4 | Refresh-token abuse, reuse-after-logout, fixation | 🧪 ⚙️ |
| B5 | Password reset flaws: token entropy, reuse, host-header poisoning | ⚙️ |
| B6 | MFA bypass / brute (TOTP, WebAuthn flows) | ⚙️ 🧪 |
| B7 | "Remember me" / cookie security flags, SameSite, HttpOnly | `curl -I`, 🧪 |
| B8 | User enumeration via timing / distinct error messages | ⚙️ |
| B9 | Session fixation & concurrent-session handling | 🧪 |

### C. Authorization / access control (BOLA/BFLA/IDOR)
| # | Technique | Tool(s) |
|---|-----------|---------|
| C1 | IDOR / BOLA — access other tenants' / users' objects by id | ⚙️ |
| C2 | Vertical privilege escalation (role bypass, admin-only routes) | ⚙️ |
| C3 | Horizontal priv-esc / tenant isolation break | ⚙️ |
| C4 | Mass assignment / over-posting (set `role`, `isAdmin`, flags) | ⚙️ |
| C5 | Forced browsing to admin/security routes unauthenticated | `ffuf`, ⚙️ |
| C6 | HTTP method tampering / verb-based authz bypass | ⚙️ |

### D. Injection
| # | Technique | Tool(s) |
|---|-----------|---------|
| D1 | NoSQL injection (Mongo operators `$ne/$gt/$where/$regex`) | `nosqlmap`-style ⚙️, `sqlmap` |
| D2 | Server-side JS / `$where` / aggregation injection | ⚙️ |
| D3 | OS command injection (export, puppeteer, file ops) | `commix`, ⚙️ |
| D4 | SSTI / template injection (emails, reports) | ⚙️ |
| D5 | Log injection / forging audit entries | ⚙️ |
| D6 | Header/CRLF injection, response splitting | ⚙️ |
| D7 | LDAP/XPath (if any) | ⚙️ |

### E. Client-side / web
| # | Technique | Tool(s) |
|---|-----------|---------|
| E1 | Reflected/Stored/DOM XSS | `dalfox`, `xsser`, ⚙️ |
| E2 | CORS misconfiguration (reflected origin, null, creds) | ⚙️ |
| E3 | CSRF on state-changing routes | 🧪 ⚙️ |
| E4 | Clickjacking (frame-ability) | `curl -I` (XFO/CSP) |
| E5 | Open redirect (reset links, next= params) | ⚙️ |
| E6 | Security headers audit (CSP, HSTS, XFO, nosniff, Referrer) | `nikto`, ⚙️ |
| E7 | Prototype pollution via JSON body | ⚙️ |

### F. Injection-adjacent / data exfil
| # | Technique | Tool(s) |
|---|-----------|---------|
| F1 | SSRF (webhooks, geolocation provider, import-from-URL) | ⚙️ + listener |
| F2 | XXE (any XML parsing) | ⚙️ |
| F3 | Insecure deserialization | ⚙️ |
| F4 | File upload abuse (type, path traversal, zip-slip, polyglot) | ⚙️ |
| F5 | Path traversal / LFI on file-serving & export routes | `ffuf`, ⚙️ |
| F6 | Excessive data exposure in API responses (PII, secrets) | ⚙️ |
| F7 | GraphQL (if present) introspection/abuse | n/a unless found |

### G. Business logic & API
| # | Technique | Tool(s) |
|---|-----------|---------|
| G1 | Bulk-operation abuse (bulk DO update, mass delete) | ⚙️ |
| G2 | Race conditions / TOCTOU (double-spend, approvals) | ⚙️ parallel curl |
| G3 | Numeric / quantity tampering (negative amounts, overflow) | ⚙️ |
| G4 | Workflow/state-machine bypass (skip approval) | 🧪 |
| G5 | API token / webhook signature abuse | ⚙️ |

### H. Availability & resource
| # | Technique | Tool(s) |
|---|-----------|---------|
| H1 | Slowloris / slow-body/-read | `slowhttptest` ✅ |
| H2 | Request flood / rate-limit validation | `ab`, `wrk`, `hping3` ✅ |
| H3 | ReDoS (catastrophic regex in inputs) | ⚙️ |
| H4 | Large-payload / JSON depth / zip-bomb DoS | ⚙️ |
| H5 | Unbounded query / pagination abuse | ⚙️ |

### I. Infra / config / dependencies
| # | Technique | Tool(s) |
|---|-----------|---------|
| I1 | Dependency CVEs | `npm audit`, `nuclei`, `osv-scanner` |
| I2 | Known-CVE templates against endpoints | `nuclei` ✅ |
| I3 | Secret sprawl in repo / responses / source maps | `grep`, `gitleaks` |
| I4 | Docker/compose hardening (non-root, caps, exposed ports) | 🧪 review |
| I5 | Error handling / stack-trace leakage / debug endpoints | ⚙️ |
| I6 | Redis exposure / auth (RediShell CVE-2025-49844 context) | ⚙️ `nmap redis-*` |

---

## Evidence & reporting convention

- Raw tool output → `security-testing/scans/<tool>-<target>-<date>.txt`
- Each finding → `security-testing/findings/<ID>-<slug>.md` using the template below.
- Running summary → `security-testing/STATUS.md`.

### Finding template
```
# [SEV] <Title>  (ID: FO-###)
- Category: <A–I / #>
- Endpoint / component:
- Status: OPEN | FIXED | WONT-FIX | NOT-VULNERABLE
- CVSS (est.):
## Summary
## Reproduction (exact request/command)
## Evidence
## Impact
## Remediation
## Re-test result
```
