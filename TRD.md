# Technical Requirements Document — Time-Off Microservice

**Author:** Faizan
**Status:** Implemented (reference build in this repository)
**Last updated:** 2026-06-18

---

## 1. Context & Problem Statement

ExampleHR lets employees request time off, but the **HCM** (Workday/SAP-class
system) remains the **source of truth** for leave balances. Two systems tracking
the same number inevitably drift:

- An employee with 10 days requests 2 — ExampleHR must be confident the HCM
  agrees the balance exists before committing.
- The HCM mutates balances **independently** of ExampleHR (work-anniversary
  bonus, start-of-year refresh), so any value ExampleHR caches can go stale.

The HCM exposes a **realtime API** (read/commit a single balance) and a **batch
endpoint** (the full corpus of balances pushed to ExampleHR). It is *supposed*
to reject invalid dimension combinations and insufficient-balance commits — **but
this is not guaranteed**, so ExampleHR must be defensive and never rely on the
HCM to be the only line of defense.

**Goal:** a microservice that manages the time-off request lifecycle and keeps
balances correct in the face of independent HCM changes and an unreliable HCM
contract. Balances are scoped **per-employee, per-location**.

### Users
- **Employee** — wants an accurate balance and instant feedback on a request.
- **Manager** — approves requests trusting the data is valid.

---

## 2. The Challenges (from the brief)

1. **Independent HCM updates** — balances change outside ExampleHR (anniversary,
   yearly reset). Our cache must converge on the HCM truth.
2. **Realtime API** — single get/commit of a balance for `(employeeId, locationId)`.
3. **Batch endpoint** — the whole corpus of balances is delivered to ExampleHR.
4. **Unreliable rejection** — the HCM *may* fail to reject invalid/over-budget
   commits; we must defend ourselves.

---

## 3. Proposed Solution

### 3.1 Balance model: cache + holds, available = synced − holds

We keep a **cached copy** of each HCM balance (`syncedBalance`) plus the set of
**PENDING requests** that have placed a *hold*. The number an employee may draw
against is:

```
availableBalance = syncedBalance − Σ(days of PENDING requests for the key)
```

Holds are implicit (derived from PENDING request rows), not a mutable counter, so
they can never disagree with the requests that justify them. This is the single
most important invariant in the system and the basis of double-spend prevention.

### 3.2 Request lifecycle

```
            create (validate ≤ available)
   ┌──────────────────────────────────────┐
   ▼                                        │
PENDING ──approve(HCM commit ok)──▶ APPROVED (synced debited)
   │  ├─approve(HCM rejects / stale)─▶ REJECTED (hold released)
   │  ├─reject (manager)────────────▶ REJECTED (hold released)
   │  └─cancel (employee)───────────▶ CANCELLED (hold released)
```

- **Create** validates locally against `availableBalance` inside a DB
  transaction, then inserts a PENDING row (the hold). Optional `idempotencyKey`
  makes retries safe.
- **Approve** (manager) commits to the HCM and debits `syncedBalance`.
- **Reject / Cancel** release the hold (no synced change — the days were never
  committed to the HCM).

### 3.3 Three layers of defensive validation

The HCM cannot be trusted to reject bad commits, so we defend in depth:

| Layer | When | What it does |
|------|------|--------------|
| **L1 — local create check** | every create | Reject if `days > availableBalance`. Works offline; never depends on the HCM. |
| **L2 — pre-commit refresh** | on approve (`verifyBeforeCommit`) | Pull the authoritative balance from the HCM realtime API and re-validate. A stale (too-high) cache cannot let an over-budget request reach the HCM. |
| **L3 — post-commit verification** | on approve (`verifyAfterCommit`) | If the HCM *accepts* a commit yet reports a negative resulting balance, flag the anomaly and reconcile our cache to the HCM's (authoritative) reported value. Catches a misbehaving HCM. |

### 3.4 Synchronization / reconciliation

- **Realtime refresh** (`POST /sync/hcm/refresh`): pull one balance and set
  `syncedBalance`. Used to seed a key and as L2's mechanism.
- **Batch reconciliation** (`POST /sync/hcm/batch`): the HCM pushes the full
  corpus; each entry overwrites the cache. Optional `prune` zeroes local keys
  absent from the corpus. Handles anniversary bonuses / yearly resets.
- **Pull-and-reconcile** (`POST /sync/hcm/pull`): we fetch the corpus from the
  HCM on demand (e.g. a scheduled job).
- **Conflict rule: HCM always wins.** Reconciliation overwrites the cache; the
  ledger records the signed delta so the change is auditable.

### 3.5 Concurrency & idempotency

- **Double-spend:** create runs in a transaction that reads holds and inserts the
  new hold atomically, so a second concurrent request sees the first's hold and
  is rejected if the balance can't cover both. (Verified by an e2e test firing
  two simultaneous requests against a 5-day balance with 4 days each → exactly
  one 201, one 422.)
- **Optimistic locking:** `balances.version` (`@VersionColumn`) is bumped on every
  synced-balance mutation, guarding the commit/reconcile path against lost
  updates.
- **Idempotency:** a unique `idempotencyKey` on the request means a retried create
  returns the original request instead of placing a second hold.

### 3.6 Audit ledger

Every balance-affecting event (`REQUEST_HOLD`, `REQUEST_COMMIT`, `RELEASE`,
`SYNC_ADJUSTMENT`, `HCM_REFRESH`) is appended to `balance_transactions` with the
signed delta and resulting balance — a provable, replayable integrity trail and
the place where HCM anomalies are recorded.

---

## 4. Data Model (SQLite via TypeORM)

**balances** — `id, employeeId, locationId, syncedBalance, version, lastSyncedAt,
createdAt, updatedAt`; `UNIQUE(employeeId, locationId)`.

**time_off_requests** — `id, employeeId, locationId, days, startDate, endDate,
status (PENDING|APPROVED|REJECTED|CANCELLED), idempotencyKey (unique), hcmReference,
statusReason, createdAt, updatedAt`.

**balance_transactions** — `id, employeeId, locationId, type, delta,
resultingBalance, refRequestId, note, createdAt`.

---

## 5. API Contract (REST)

| Method & Path | Purpose | Success | Errors |
|---|---|---|---|
| `GET /employees/:employeeId/balances?locationId=` | Balance view (synced, held, available) | 200 | 404 unknown key |
| `POST /time-off-requests` | Create request (places hold) | 201 PENDING | 422 insufficient |
| `GET /time-off-requests/:id` | Fetch request | 200 | 404 |
| `POST /time-off-requests/:id/approve` | Manager approve → commit to HCM | 201 APPROVED/REJECTED | 409 not PENDING, 503 HCM down |
| `POST /time-off-requests/:id/reject` | Manager reject | 201 REJECTED | 409 not PENDING |
| `POST /time-off-requests/:id/cancel` | Employee cancel | 201 CANCELLED | 409 not PENDING |
| `POST /sync/hcm/batch` | HCM pushes corpus → reconcile | 201 `{updated,pruned}` | — |
| `POST /sync/hcm/pull` | Pull corpus from HCM → reconcile | 201 `{updated,pruned}` | 503 HCM down |
| `POST /sync/hcm/refresh` | Refresh one balance via realtime API | 201 `{balance}` | 404, 503 |

Error semantics: `422` insufficient balance, `409` illegal state transition,
`503` HCM unavailable (request left PENDING for retry — no silent balance loss).

---

## 6. Alternatives Considered

### A. Reading balances: sync-on-every-read vs. cached + reconcile *(chosen)*
- *Sync-on-read* — call the HCM on every balance read. Always fresh, but couples
  availability to the HCM, adds latency to every read, and hammers the HCM.
- **Cached + reconcile (chosen)** — serve reads locally; converge via realtime
  refresh and batch reconciliation. Fast, resilient to HCM downtime, and matches
  the brief's explicit batch + realtime mechanisms. Trade-off: bounded staleness,
  mitigated by the L2 pre-commit refresh before any irreversible commit.

### B. Concurrency: pessimistic DB locks vs. optimistic versioning *(chosen)*
- *Pessimistic* (`SELECT … FOR UPDATE`) — simple, but SQLite has no row locks and
  it serializes throughput.
- **Optimistic versioning + transactional hold check (chosen)** — `@VersionColumn`
  plus a transactional read-holds-then-insert. Portable, high-throughput, and the
  natural fit for SQLite. Trade-off: callers must handle a (rare) conflict retry.

### C. Reconciliation: event/webhook-driven vs. batch + realtime *(chosen)*
- *Per-event webhooks* from the HCM would be lowest-latency but require an HCM
  capability the brief doesn't promise and add delivery-guarantee complexity.
- **Batch (full corpus) + on-demand realtime (chosen)** — exactly the two
  mechanisms the brief describes; batch is self-healing (a full corpus repairs
  any missed event). Trade-off: balances are eventually consistent between batches.

### D. Trusting the HCM rejection vs. defensive local validation *(chosen)*
- *Trust the HCM* — simplest, but the brief explicitly warns the HCM may not
  reject invalid/over-budget commits.
- **Defensive multi-layer validation (chosen)** — L1/L2/L3 above. We never let an
  over-budget request through on our own data, and we detect + flag an HCM that
  wrongly accepts. Trade-off: an extra realtime call per approval (L2), which is
  configurable.

### E. Hold representation: mutable counter vs. derived-from-PENDING *(chosen)*
- *Mutable `heldDays` column* — fast to read but can desynchronize from the
  requests it represents (a bug double-counts or leaks holds).
- **Derived from PENDING rows (chosen)** — a hold cannot disagree with its request;
  releasing is just a status change. Trade-off: a SUM query per availability check
  (negligible at this scale; indexable if needed).

---

## 7. Failure Modes & Handling

| Failure | Handling |
|---|---|
| HCM unreachable / 5xx / timeout on approve | `HcmUnavailableError` → `503`; request stays **PENDING**, hold intact, manager retries. No balance change. |
| HCM wrongly accepts an over-budget commit | L3 flags the request (`statusReason` notes it), reconciles cache to the HCM's reported (negative) value, writes an `ANOMALY` ledger entry. |
| Cache stale (HCM dropped balance out of band) | L2 pre-commit refresh re-validates and rejects before committing. |
| Malformed HCM payloads (missing fields, string numbers, junk rows) | Defensive parsing coerces numbers, skips malformed corpus rows, treats unparseable balances as "not found". |
| Concurrent over-budget requests | Transactional hold check → only affordable requests succeed. |
| Duplicate create (client retry) | `idempotencyKey` returns the original request; single hold. |
| Invalid dimension combination | `404`/`422` from the HCM is surfaced; L1 also rejects unknown keys with zero balance. |

---

## 8. Test Strategy

Per the brief, rigor lives in the tests. We use two layers, both counted in one
coverage run:

- **Unit / service-integration** (`*.spec.ts` beside the code) — pure logic and
  branch coverage: HCM defensive parsing (mocked transport), balance arithmetic,
  reconciliation/prune, and the full lifecycle with a mocked HCM.
- **Black-box e2e** (`test/app.e2e.spec.ts`) — boots the **real NestJS app**
  against the **real in-process mock HCM server** over HTTP (supertest), covering
  the headline scenarios: happy path, insufficient balance, anniversary bonus,
  concurrency double-spend, faulty HCM, pre-commit defense, batch reconciliation
  (+prune), idempotency, HCM downtime, reject/cancel.

A standalone, runnable **mock HCM** (`mock-hcm/`) simulates the realtime + batch
APIs and can be toggled to misbehave (`faulty`, `failCommit`, `failGetBalance`,
`latencyMs`) so defensiveness is proven, not assumed.

**Coverage targets (enforced in `jest.config.js`):** lines ≥ 90, statements ≥ 90,
functions ≥ 85, branches ≥ 80. Current: see `COVERAGE.md` (lines ~97%).

---

## 9. Assumptions & Future Work

- **Assumptions:** balances are per-employee per-location; days may be fractional;
  a balance is seeded into the cache by a sync before the first request (a real
  deployment runs the batch sync on a schedule). Auth/RBAC (employee vs. manager)
  is out of scope for this exercise and would gate the approve/reject routes.
- **Future work:** scheduled batch pull (cron), conflict-retry wrapper on
  optimistic-lock mismatch, partial-batch resumability, request date-range
  validation, and emitting domain events for downstream consumers.
