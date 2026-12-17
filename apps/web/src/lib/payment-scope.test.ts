import { describe, expect, it } from 'vitest';
import { addDays } from './dates';
import { planPaymentScope } from './payment-scope';

const client = (id: string, approvalDate: string) => ({ id, approvalDate });

describe('live payment scope', () => {
  it('always covers the 30-day trend and the current month', () => {
    for (const today of ['2026-03-01', '2026-03-31', '2026-12-17', '2027-01-05']) {
      const { since } = planPaymentScope([], today);
      expect(since <= addDays(today, -29)).toBe(true);
      expect(since <= `${today.slice(0, 7)}-01`).toBe(true);
      expect(since.endsWith('-01')).toBe(true);
    }
  });

  it('reaches back to the oldest current loan so every current-loan receipt is in range', () => {
    const plan = planPaymentScope([client('a', '2026-12-10'), client('b', '2026-08-20'), client('c', '2026-10-02')], '2026-12-17');
    expect(plan).toEqual({ since: '2026-08-01', fullHistoryClientIds: [] });
  });

  it('keeps the range at the recent window when all loans are recent', () => {
    expect(planPaymentScope([client('a', '2026-12-10')], '2026-12-17')).toEqual({ since: '2026-11-01', fullHistoryClientIds: [] });
  });

  it('loads only a bounded number of very old loans per client instead of widening the range', () => {
    const clients = [client('old1', '2024-01-05'), client('old2', '2025-02-10'), client('a', '2026-09-15'), client('b', '2026-10-01'), client('c', '2026-12-01')];
    const plan = planPaymentScope(clients, '2026-12-17', 2);
    expect(plan).toEqual({ since: '2026-09-01', fullHistoryClientIds: ['old1', 'old2'] });
  });

  it('never leaves a client outside both the range and the per-client set', () => {
    const clients = Array.from({ length: 60 }, (_, index) => client(`c${index}`, addDays('2026-12-17', -index * 13)));
    const plan = planPaymentScope(clients, '2026-12-17', 5);
    expect(plan.fullHistoryClientIds.length).toBeLessThanOrEqual(5);
    for (const { id, approvalDate } of clients) expect(approvalDate >= plan.since || plan.fullHistoryClientIds.includes(id)).toBe(true);
  });
});
