# [Low] Malformed input type on login causes 500 (missing type validation)  (ID: FO-002)
- Category: D1 / I5 (Injection-adjacent / error handling)
- Endpoint: `POST /api/v1/auth/login`
- Status: **FIXED** (verified)
- CVSS (est.): 3.7

## Summary
Login validation checked only `notEmpty()`, not the value *type*. Sending a JSON
object/array for `username`/`password` (e.g. a NoSQL operator object like
`{"$ne":null}`) passed validation; `express-mongo-sanitize` stripped the `$`
keys leaving `{}`, which then reached `bcrypt.compare({})` and threw an
unhandled exception → HTTP 500. No data was exposed (generic error + requestId),
but it is a robustness/validation gap and a weaker first line against NoSQL
operator injection.

## Reproduction
```
POST /api/v1/auth/login  {"username":"viewer","password":{"a":1}}      -> 500
POST /api/v1/auth/login  {"username":{"$ne":null},"password":{"$ne":null}} -> 500/handled
```

## Remediation (applied)
`backend/src/middleware/validation.ts` — login chain now enforces
`body('username').isString().bail()…` and `body('password').isString().bail()…`,
rejecting non-string types with a clean 400 before they reach the DB/bcrypt. This
also blocks NoSQL operator objects at the input boundary (defense in depth with
mongo-sanitize).

## Re-test result
Object/array and `$ne` payloads now return **400 "Validation failed"**. ✅
