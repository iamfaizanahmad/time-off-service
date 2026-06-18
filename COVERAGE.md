# Test Coverage Proof

Generated with `npm run test:cov` (Jest + ts-jest). Thresholds are **enforced**
in `jest.config.js` — the build fails if coverage drops below them.

## Summary

| Metric | Coverage | Threshold |
|---|---|---|
| Statements | **97.27%** (286/294) | ≥ 90% |
| Branches | **83.18%** (94/113) | ≥ 80% |
| Functions | **96.49%** (55/57) | ≥ 85% |
| Lines | **97.44%** (267/274) | ≥ 90% |

**Test suites:** 5 passed · **Tests:** 51 passed.

## Per-file

```
File                     | % Stmts | % Branch | % Funcs | % Lines
-------------------------|---------|----------|---------|--------
All files                |   97.27 |    83.18 |   96.49 |   97.44
 balances                |   97.36 |    88.23 |   93.75 |   97.22
  balance.controller.ts  |     100 |      100 |     100 |     100
  balance.service.ts     |   97.05 |    88.23 |   92.85 |   96.96
 common                  |     100 |       70 |     100 |     100
  ledger.service.ts      |     100 |       70 |     100 |     100
 config                  |     100 |    58.33 |     100 |     100
  configuration.ts       |     100 |    58.33 |     100 |     100
 hcm                     |   96.87 |     92.3 |     100 |    98.3
  hcm-client.service.ts  |   96.72 |     92.3 |     100 |   98.21
  hcm.errors.ts          |     100 |      100 |     100 |     100
 sync                    |   96.87 |    77.77 |    87.5 |   96.42
  sync.controller.ts     |    92.3 |       50 |      75 |    90.9
  sync.service.ts        |     100 |      100 |     100 |     100
 time-off                |   97.22 |    84.61 |     100 |   97.11
  time-off.controller.ts |     100 |      100 |     100 |     100
  time-off.service.ts    |    96.7 |    84.61 |     100 |   96.62
```

## How to regenerate

```bash
npm run test:cov
```

An HTML report is written to `coverage/lcov-report/index.html` and an
`lcov.info` / `coverage-summary.json` are produced for CI tooling. (The
`coverage/` directory is git-ignored; regenerate locally.)

## What the suite covers

**Unit / service-integration** (`src/**/*.spec.ts`)
- HCM defensive parsing: 404/5xx/transport failures, numeric-string coercion,
  ambiguous 2xx, malformed corpus rows, empty payloads.
- Balance math: available = synced − holds, non-PENDING exclusion, commit debit,
  signed reconciliation delta, batch reconcile + prune.
- Lifecycle (mocked HCM): create happy/insufficient/idempotent; approve happy,
  HCM-rejects, pre-commit-refresh rejection, faulty-accept anomaly, HCM
  unavailable; reject/cancel; illegal transitions.
- Sync: corpus reconcile, pull-and-reconcile, single refresh, not-found.

**Black-box e2e** (`test/app.e2e.spec.ts`) — real app + real mock HCM over HTTP:
1. Happy path (create → approve → balance debited)
2. Insufficient balance rejected at creation
3. Anniversary bonus reconciled via batch
4. Concurrency: two simultaneous requests cannot double-spend
5. Faulty HCM: wrongly-accepted commit flagged, cache stays truthful
6. Pre-commit defense: stale cache corrected, rejected before commit
7. Batch reconciliation overwrites + prunes missing keys
8. Idempotency: duplicate create places a single hold
9. Manager reject + employee cancel release holds
10. HCM unavailable: approval 503s, request stays PENDING
