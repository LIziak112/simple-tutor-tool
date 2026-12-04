import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTypedApiClient } from '@/lib/typed-api-client';
import { createLearnerReportsClient } from './practice-record-clients';

const send = vi.fn<typeof fetch>();
const clients = createLearnerReportsClient({
  api: createTypedApiClient(send), fetch: send,
  signal: new AbortController().signal, xhr: () => new XMLHttpRequest(),
});

beforeEach(() => vi.resetAllMocks());

describe('learner reports HTTP boundary', () => {
  it('reads only the student list endpoint and disables response caching', async () => {
    send.mockResolvedValue(Response.json({ ok: true, data: { reports: [] } }));
    expect(await clients.fetchMyReports()).toEqual({ reports: [] });
    expect(send).toHaveBeenCalledWith('/api/student/reports', expect.objectContaining({ method: 'GET', cache: 'no-store' }));
  });

  it('encodes the requested detail ID without using a teacher endpoint', async () => {
    send.mockResolvedValue(Response.json({ ok: false, error: 'REPORT_NOT_FOUND', message: 'Not found' }, { status: 404 }));
    await expect(clients.fetchMyReport('bad/id')).rejects.toMatchObject({ status: 404, code: 'REPORT_NOT_FOUND' });
    expect(send).toHaveBeenCalledWith('/api/student/reports/bad%2Fid', expect.objectContaining({ cache: 'no-store' }));
  });

  it('rejects malformed successful HTTP data at the Zod boundary', async () => {
    send.mockResolvedValue(Response.json({ ok: true, data: { reports: [{ id: 123, title: 'invalid' }] } }));
    await expect(clients.fetchMyReports()).rejects.toThrow();
    send.mockResolvedValue(Response.json({ ok: true, data: { id: 'invalid', markdown: 'not a report' } }));
    await expect(clients.fetchMyReport('invalid')).rejects.toThrow();
  });
});
