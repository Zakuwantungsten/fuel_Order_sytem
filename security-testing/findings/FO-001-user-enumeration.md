# [Medium] User enumeration via distinct login error messages  (ID: FO-001)
- Category: B8 (Authentication)
- Endpoint: `POST /api/v1/auth/login`
- Status: **FIXED** (verified)
- CVSS (est.): 5.3 (AV:N/AC:L/PR:N/UI:N/S:U/C:L/I:N/A:N)

## Summary
The login endpoint returned different messages for an unknown username
("Invalid username…") versus a valid username with a wrong password
("Invalid password…"). This lets an unauthenticated attacker enumerate valid
usernames, which also amplifies the per-account lockout into a targeted
denial-of-service (lock out every known user with 3 bad attempts each).

## Reproduction
```
POST /api/v1/auth/login  {"username":"zzz_nobody","password":"x"}
  -> "Invalid username. Please check your credentials and try again."
POST /api/v1/auth/login  {"username":"driver1","password":"wrongpw"}
  -> "Invalid password. Please check your credentials and try again."
```
Distinct messages ⇒ username validity oracle.

## Impact
Account/username enumeration → targeted brute force, credential stuffing, and
lockout-based DoS of known accounts.

## Remediation (applied)
`backend/src/controllers/authController.ts` — both the unknown-username branch
and the wrong-password branch now return the identical generic message:
`"Invalid username or password. Please check your credentials and try again."`
(This also matches the behavior the integration tests already asserted.)

## Re-test result
Both cases now return the identical generic message. Oracle removed. ✅
