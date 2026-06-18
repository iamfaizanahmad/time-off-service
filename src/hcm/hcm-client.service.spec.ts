import { ConfigService } from '@nestjs/config';
import { HcmClientService } from './hcm-client.service';
import { HcmUnavailableError } from './hcm.errors';

/**
 * Unit tests for the HCM client's defensive parsing. The HTTP layer (the
 * internal axios instance) is stubbed so we can drive exact response shapes,
 * including the malformed ones the assignment warns about.
 */
describe('HcmClientService (defensive parsing)', () => {
  let service: HcmClientService;
  let http: { get: jest.Mock; post: jest.Mock };

  beforeEach(() => {
    const config = {
      get: (key: string) =>
        ({
          'hcm.baseUrl': 'http://localhost:4000',
          'hcm.timeoutMs': 1000,
        })[key],
    } as unknown as ConfigService;
    service = new HcmClientService(config);
    http = { get: jest.fn(), post: jest.fn() };
    // Replace the private axios instance with our stub.
    (service as any).http = http;
  });

  describe('getBalance', () => {
    it('returns found balance on 200', async () => {
      http.get.mockResolvedValue({ status: 200, data: { balance: 7 } });
      const res = await service.getBalance('e1', 'l1');
      expect(res).toEqual({ found: true, balance: 7, raw: { balance: 7 } });
    });

    it('coerces a numeric string balance', async () => {
      http.get.mockResolvedValue({ status: 200, data: { balance: '3.5' } });
      const res = await service.getBalance('e1', 'l1');
      expect(res.balance).toBe(3.5);
    });

    it('treats 404 as not found', async () => {
      http.get.mockResolvedValue({ status: 404, data: {} });
      const res = await service.getBalance('e1', 'l1');
      expect(res.found).toBe(false);
      expect(res.balance).toBeNull();
    });

    it('treats an unparseable balance as not found', async () => {
      http.get.mockResolvedValue({ status: 200, data: { balance: 'NaNish' } });
      const res = await service.getBalance('e1', 'l1');
      expect(res.found).toBe(false);
    });

    it('throws HcmUnavailableError on 5xx', async () => {
      http.get.mockResolvedValue({ status: 503, data: {} });
      await expect(service.getBalance('e1', 'l1')).rejects.toBeInstanceOf(
        HcmUnavailableError,
      );
    });

    it('throws HcmUnavailableError on transport failure', async () => {
      http.get.mockRejectedValue({ code: 'ECONNREFUSED' });
      await expect(service.getBalance('e1', 'l1')).rejects.toBeInstanceOf(
        HcmUnavailableError,
      );
    });
  });

  describe('commitTimeOff', () => {
    const req = { employeeId: 'e1', locationId: 'l1', days: 2, requestId: 'r1' };

    it('normalizes a 2xx acceptance', async () => {
      http.post.mockResolvedValue({
        status: 200,
        data: { accepted: true, reference: 'HCM-1', balance: 8 },
      });
      const res = await service.commitTimeOff(req);
      expect(res).toEqual({
        accepted: true,
        reference: 'HCM-1',
        reportedBalance: 8,
        reason: null,
      });
    });

    it('treats a 2xx with no explicit accepted flag as accepted', async () => {
      http.post.mockResolvedValue({ status: 201, data: { id: 'HCM-9' } });
      const res = await service.commitTimeOff(req);
      expect(res.accepted).toBe(true);
      expect(res.reference).toBe('HCM-9');
    });

    it('surfaces a 4xx rejection without throwing', async () => {
      http.post.mockResolvedValue({
        status: 422,
        data: { accepted: false, reason: 'insufficient balance', balance: 1 },
      });
      const res = await service.commitTimeOff(req);
      expect(res.accepted).toBe(false);
      expect(res.reason).toBe('insufficient balance');
      expect(res.reportedBalance).toBe(1);
    });

    it('synthesizes a reason when a 4xx omits one', async () => {
      http.post.mockResolvedValue({ status: 400, data: {} });
      const res = await service.commitTimeOff(req);
      expect(res.accepted).toBe(false);
      expect(res.reason).toContain('400');
    });

    it('throws HcmUnavailableError on 5xx', async () => {
      http.post.mockResolvedValue({ status: 500, data: {} });
      await expect(service.commitTimeOff(req)).rejects.toBeInstanceOf(
        HcmUnavailableError,
      );
    });

    it('throws HcmUnavailableError on transport failure', async () => {
      http.post.mockRejectedValue(new Error('boom'));
      await expect(service.commitTimeOff(req)).rejects.toBeInstanceOf(
        HcmUnavailableError,
      );
    });
  });

  describe('fetchCorpus / parseCorpus', () => {
    it('parses a well-formed corpus envelope', async () => {
      http.get.mockResolvedValue({
        status: 200,
        data: { balances: [{ employeeId: 'e1', locationId: 'l1', balance: 4 }] },
      });
      const res = await service.fetchCorpus();
      expect(res).toEqual([{ employeeId: 'e1', locationId: 'l1', balance: 4 }]);
    });

    it('accepts a bare array payload', () => {
      const res = service.parseCorpus([
        { employeeId: 'e1', locationId: 'l1', balance: 2 },
      ]);
      expect(res).toHaveLength(1);
    });

    it('skips malformed rows defensively', () => {
      const res = service.parseCorpus({
        balances: [
          { employeeId: 'e1', locationId: 'l1', balance: 2 },
          { employeeId: 'e2' }, // missing fields
          { employeeId: 'e3', locationId: 'l1', balance: 'oops' },
          null,
        ],
      });
      expect(res).toEqual([{ employeeId: 'e1', locationId: 'l1', balance: 2 }]);
    });

    it('returns empty for a non-array, non-envelope payload', () => {
      expect(service.parseCorpus(null)).toEqual([]);
      expect(service.parseCorpus({ nope: true })).toEqual([]);
    });

    it('throws HcmUnavailableError on 5xx', async () => {
      http.get.mockResolvedValue({ status: 502, data: {} });
      await expect(service.fetchCorpus()).rejects.toBeInstanceOf(
        HcmUnavailableError,
      );
    });
  });
});
