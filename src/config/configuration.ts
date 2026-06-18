export interface AppConfig {
  port: number;
  databasePath: string;
  hcm: {
    baseUrl: string;
    timeoutMs: number;
    /**
     * If true, refresh the authoritative balance from the HCM realtime API and
     * re-validate before committing on approval. Primary guard against a stale
     * (too-high) cache letting an over-budget request through.
     */
    verifyBeforeCommit: boolean;
    /**
     * If true, inspect the HCM's reported balance even after it accepts a
     * commit. Defensive guard against an HCM that wrongly accepts an
     * over-budget or invalid request.
     */
    verifyAfterCommit: boolean;
  };
}

export default (): AppConfig => ({
  port: parseInt(process.env.PORT ?? '3000', 10),
  databasePath: process.env.DATABASE_PATH ?? 'data/time-off.sqlite',
  hcm: {
    baseUrl: process.env.HCM_BASE_URL ?? 'http://localhost:4000',
    timeoutMs: parseInt(process.env.HCM_TIMEOUT_MS ?? '5000', 10),
    verifyBeforeCommit:
      (process.env.HCM_VERIFY_BEFORE_COMMIT ?? 'true') === 'true',
    verifyAfterCommit:
      (process.env.HCM_VERIFY_AFTER_COMMIT ?? 'true') === 'true',
  },
});
