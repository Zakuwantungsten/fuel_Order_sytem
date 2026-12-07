# [Low/Info] Numeric upper-bound & lockout-DoS notes  (IDs: FO-004, FO-005)

## FO-004 [Low] — No upper bound on numeric financial fields
- Category: G3 (Business logic)
- Component: `backend/src/middleware/validation.ts`
- Status: OPEN (recommendation)

Financial/quantity fields use `isFloat({ min: 0 })` — negatives are correctly
rejected, but there is **no maximum**. Extremely large values (e.g. `1e309`
→ `Infinity`, or values that overflow downstream sums) could corrupt
reconciliation/accounting totals. Recommend an explicit domain-appropriate
`max` (e.g. `isFloat({ min: 0, max: 1e7 })`) on tonnage, liters, rates and
amounts, and guard aggregation against non-finite values.

## FO-005 [Info] — Account-lockout DoS (mitigated by FO-001)
- Category: B2 / H (availability)
- Status: MITIGATED

Login locks an account after 3 failed attempts — strong against brute force, but
when usernames were enumerable (FO-001) an attacker could deliberately lock out
known users. With FO-001 fixed, usernames are no longer disclosed, substantially
reducing this risk. Optional further hardening: progressive delays / IP-scoped
throttling in addition to per-account lockout, and a CAPTCHA after N failures.
