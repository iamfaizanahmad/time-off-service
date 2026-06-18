/** Result of a realtime balance lookup against the HCM. */
export interface HcmBalanceResult {
  /** Whether the HCM recognized the (employee, location) combination. */
  found: boolean;
  /** Reported balance in days, or null if not found / unparseable. */
  balance: number | null;
  /** Raw payload, retained for diagnostics. */
  raw?: unknown;
}

/** Result of attempting to commit a time-off request to the HCM. */
export interface HcmCommitResult {
  /** Whether the HCM accepted the commit. */
  accepted: boolean;
  /** HCM reference id when accepted. */
  reference: string | null;
  /** Balance the HCM reports after (or for) the commit, if provided. */
  reportedBalance: number | null;
  /** Reason text when rejected (or when we coerce an ambiguous response). */
  reason: string | null;
}

export interface HcmCommitRequest {
  employeeId: string;
  locationId: string;
  days: number;
  requestId: string;
}
