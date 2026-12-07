# [Medium] Broken function-level authorization on domain reads  (ID: FO-007)
- Category: C2/C3 (OWASP API1/API5 — BOLA/BFLA), F6 (excessive data exposure)
- Endpoints: `GET /api/v1/delivery-orders`, `GET /api/v1/delivery-orders/:id`,
  `GET /api/v1/delivery-orders/:id/history` (and likely fuel-records / LPO reads)
- Status: **ACCEPTED — BY DESIGN** (owner decision, 2026-12-07)
- CVSS (est.): n/a — intended behavior

## OWNER DECISION
Drivers and viewers are **meant** to read delivery orders: they look up their
own journey details by DO, so fleet-wide DO read access is intentional. No code
change. This finding is retained for the record and future audits. If DO rows
ever start carrying more sensitive commercial data that some roles shouldn't see,
revisit field-level projection then.

## Summary
The delivery-order read routes are mounted with **only `authenticate`** — no
`authorize(...)` role gate and no per-object/branch scoping
(`backend/src/routes/deliveryOrderRoutes.ts:79,104,204`). As a result the two
lowest-privilege roles can read **all** delivery orders, including commercial and
financial fields.

## Reproduction (verified)
Seeded a DO (client "SECRET CLIENT LTD", truck "T-SECRET-9", tonnages/rate/total).
```
viewer  GET /delivery-orders/<id>          -> 200, full body incl. clientName, rates, totalAmount
driver  GET /delivery-orders/<id>          -> 200, full body
viewer  GET /delivery-orders/<id>/history  -> 200
viewer  GET /delivery-orders?limit=5       -> 200, lists every DO with financials
```

## Impact
- `viewer` ("view only", General dept) reading all DOs is plausibly by design.
- **`driver`** (a truck driver) reading every client's commercial terms (rate per
  ton, total amount, client names) across the whole fleet is a confidentiality
  exposure — a driver should typically see only their own/assigned trips.

## Remediation (needs product decision)
Decide the intended read model, then enforce it:
1. If drivers should see only their trucks' DOs: add object scoping in
   `getAllDeliveryOrders` / `getDeliveryOrderById` (filter by assigned truck/driver
   for the `driver` role), or an `authorize(...)` gate excluding `driver`.
2. Apply the same review to fuel-records, LPOs, and reconciliation reads.
3. Consider a field-level projection that hides financials (rate, totalAmount)
   from non-financial roles.

> Not auto-fixed: adding a role gate could break legitimate frontend flows that
> rely on these roles reading DOs. Confirm the intended access matrix first.
