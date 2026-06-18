import express, { Express, Request, Response } from 'express';

/**
 * A small but real HCM simulator. It is the "source of truth" in tests and for
 * local manual runs. Beyond the happy path it can be told to misbehave so we
 * can prove the service's defensiveness:
 *   - faulty mode: accepts commits even when the balance is insufficient
 *     (the assignment's "HCM may not always send back errors").
 *   - failCommit / failGetBalance: simulate the HCM being unavailable (5xx).
 *   - latencyMs: simulate slow responses (used with tight client timeouts).
 */

export interface MockHcmMode {
  faulty: boolean;
  failCommit: boolean;
  failGetBalance: boolean;
  latencyMs: number;
}

export interface MockHcmStore {
  balances: Map<string, number>;
  mode: MockHcmMode;
}

const key = (employeeId: string, locationId: string) =>
  `${employeeId}::${locationId}`;

export function createMockHcm(): { app: Express; store: MockHcmStore } {
  const store: MockHcmStore = {
    balances: new Map<string, number>(),
    mode: {
      faulty: false,
      failCommit: false,
      failGetBalance: false,
      latencyMs: 0,
    },
  };

  const app = express();
  app.use(express.json());

  const maybeDelay = async () => {
    if (store.mode.latencyMs > 0) {
      await new Promise((r) => setTimeout(r, store.mode.latencyMs));
    }
  };

  // --- Realtime API ------------------------------------------------------

  app.get(
    '/hcm/balances/:employeeId/:locationId',
    async (req: Request, res: Response) => {
      await maybeDelay();
      if (store.mode.failGetBalance) {
        return res.status(503).json({ error: 'HCM unavailable' });
      }
      const { employeeId, locationId } = req.params;
      const k = key(employeeId, locationId);
      if (!store.balances.has(k)) {
        return res.status(404).json({ error: 'unknown combination' });
      }
      return res.json({
        employeeId,
        locationId,
        balance: store.balances.get(k),
      });
    },
  );

  app.post('/hcm/time-off', async (req: Request, res: Response) => {
    await maybeDelay();
    if (store.mode.failCommit) {
      return res.status(503).json({ error: 'HCM unavailable' });
    }
    const { employeeId, locationId, days } = req.body ?? {};
    if (
      typeof employeeId !== 'string' ||
      typeof locationId !== 'string' ||
      typeof days !== 'number'
    ) {
      return res.status(400).json({ accepted: false, reason: 'bad request' });
    }
    const k = key(employeeId, locationId);

    if (!store.balances.has(k)) {
      // Invalid dimension combination.
      if (store.mode.faulty) {
        // Misbehaving HCM: accepts against an unknown combination.
        store.balances.set(k, -days);
        return res.json({
          accepted: true,
          reference: `HCM-${Date.now()}`,
          balance: -days,
        });
      }
      return res
        .status(422)
        .json({ accepted: false, reason: 'invalid combination', balance: null });
    }

    const current = store.balances.get(k)!;
    if (days > current && !store.mode.faulty) {
      // Well-behaved rejection.
      return res.status(422).json({
        accepted: false,
        reason: 'insufficient balance',
        balance: current,
      });
    }

    // Accept (either legitimately, or wrongly while in faulty mode).
    const next = round(current - days);
    store.balances.set(k, next);
    return res.json({
      accepted: true,
      reference: `HCM-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      balance: next,
    });
  });

  // --- Batch API ---------------------------------------------------------

  app.get('/hcm/corpus', async (_req: Request, res: Response) => {
    await maybeDelay();
    const balances = [...store.balances.entries()].map(([k, balance]) => {
      const [employeeId, locationId] = k.split('::');
      return { employeeId, locationId, balance };
    });
    return res.json({ balances });
  });

  // --- Admin / simulation controls --------------------------------------

  /** Set or adjust a balance. Use {balance} to set, {delta} to add (e.g. anniversary bonus). */
  app.post('/admin/balances', (req: Request, res: Response) => {
    const { employeeId, locationId, balance, delta } = req.body ?? {};
    const k = key(employeeId, locationId);
    if (typeof delta === 'number') {
      store.balances.set(k, round((store.balances.get(k) ?? 0) + delta));
    } else if (typeof balance === 'number') {
      store.balances.set(k, balance);
    } else {
      return res.status(400).json({ error: 'provide balance or delta' });
    }
    return res.json({
      employeeId,
      locationId,
      balance: store.balances.get(k),
    });
  });

  app.post('/admin/mode', (req: Request, res: Response) => {
    store.mode = { ...store.mode, ...(req.body ?? {}) };
    return res.json(store.mode);
  });

  app.post('/admin/reset', (_req: Request, res: Response) => {
    store.balances.clear();
    store.mode = {
      faulty: false,
      failCommit: false,
      failGetBalance: false,
      latencyMs: 0,
    };
    return res.json({ ok: true });
  });

  return { app, store };
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
