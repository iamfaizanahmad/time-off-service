import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance, AxiosError } from 'axios';
import { CorpusEntry } from '../balances/balance.service';
import { HcmUnavailableError } from './hcm.errors';
import {
  HcmBalanceResult,
  HcmCommitRequest,
  HcmCommitResult,
} from './hcm.types';

/**
 * Wraps all communication with the external HCM (the source of truth). All
 * response parsing is *defensive*: the assignment warns the HCM may not behave
 * as documented (e.g. it might accept an invalid request or omit fields), so we
 * never assume a well-formed payload and never trust a bare 2xx as proof of a
 * valid commit. Higher layers re-validate against reportedBalance.
 */
@Injectable()
export class HcmClientService {
  private readonly logger = new Logger(HcmClientService.name);
  private readonly http: AxiosInstance;

  constructor(private readonly config: ConfigService) {
    this.http = axios.create({
      baseURL: this.config.get<string>('hcm.baseUrl'),
      timeout: this.config.get<number>('hcm.timeoutMs'),
      // We handle non-2xx ourselves rather than throwing on 4xx.
      validateStatus: () => true,
    });
  }

  /** Realtime lookup of a single balance. */
  async getBalance(
    employeeId: string,
    locationId: string,
  ): Promise<HcmBalanceResult> {
    let res;
    try {
      res = await this.http.get(
        `/hcm/balances/${encodeURIComponent(employeeId)}/${encodeURIComponent(locationId)}`,
      );
    } catch (err) {
      throw this.toUnavailable(err, 'getBalance');
    }
    if (res.status === 404) {
      return { found: false, balance: null, raw: res.data };
    }
    if (res.status >= 500) {
      throw new HcmUnavailableError(`HCM getBalance returned ${res.status}`);
    }
    const balance = this.parseNumber(res.data?.balance);
    return {
      found: balance !== null,
      balance,
      raw: res.data,
    };
  }

  /**
   * Attempt to commit (reserve) days against the HCM. Returns a normalized
   * result; callers decide whether to trust an "accepted" with a suspicious
   * reportedBalance. We never throw on a 4xx rejection — that is a valid,
   * expected outcome — only on transport/5xx failures.
   */
  async commitTimeOff(req: HcmCommitRequest): Promise<HcmCommitResult> {
    let res;
    try {
      res = await this.http.post('/hcm/time-off', req);
    } catch (err) {
      throw this.toUnavailable(err, 'commitTimeOff');
    }
    if (res.status >= 500) {
      throw new HcmUnavailableError(`HCM commitTimeOff returned ${res.status}`);
    }

    const data = res.data ?? {};
    const reportedBalance = this.parseNumber(data.balance);

    if (res.status >= 200 && res.status < 300) {
      // A 2xx is only provisionally "accepted". The reference may be missing
      // and the reportedBalance may reveal the HCM wrongly accepted an
      // over-budget request — both handled by the caller.
      return {
        accepted: data.accepted !== false,
        reference: this.parseString(data.reference ?? data.id),
        reportedBalance,
        reason: this.parseString(data.reason),
      };
    }

    // 4xx: explicit rejection from the HCM.
    return {
      accepted: false,
      reference: null,
      reportedBalance,
      reason:
        this.parseString(data.reason ?? data.message) ??
        `HCM rejected with status ${res.status}`,
    };
  }

  /** Fetch the full corpus of balances for batch reconciliation. */
  async fetchCorpus(): Promise<CorpusEntry[]> {
    let res;
    try {
      res = await this.http.get('/hcm/corpus');
    } catch (err) {
      throw this.toUnavailable(err, 'fetchCorpus');
    }
    if (res.status >= 500) {
      throw new HcmUnavailableError(`HCM fetchCorpus returned ${res.status}`);
    }
    return this.parseCorpus(res.data);
  }

  /** Defensively coerce an arbitrary corpus payload into valid entries. */
  parseCorpus(data: unknown): CorpusEntry[] {
    const rows = Array.isArray(data)
      ? data
      : Array.isArray((data as any)?.balances)
        ? (data as any).balances
        : [];
    const entries: CorpusEntry[] = [];
    for (const row of rows) {
      const employeeId = this.parseString(row?.employeeId);
      const locationId = this.parseString(row?.locationId);
      const balance = this.parseNumber(row?.balance);
      if (employeeId && locationId && balance !== null) {
        entries.push({ employeeId, locationId, balance });
      } else {
        this.logger.warn(
          `Skipping malformed corpus row: ${JSON.stringify(row)}`,
        );
      }
    }
    return entries;
  }

  private parseNumber(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }

  private parseString(value: unknown): string | null {
    if (typeof value === 'string' && value.length > 0) return value;
    if (typeof value === 'number') return String(value);
    return null;
  }

  private toUnavailable(err: unknown, op: string): HcmUnavailableError {
    const axiosErr = err as AxiosError;
    const detail = axiosErr?.code ?? axiosErr?.message ?? 'unknown error';
    this.logger.error(`HCM ${op} failed: ${detail}`);
    return new HcmUnavailableError(`HCM ${op} unavailable: ${detail}`);
  }
}
