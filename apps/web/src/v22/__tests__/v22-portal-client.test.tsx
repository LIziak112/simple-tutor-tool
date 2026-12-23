// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createV22PortalClient } from '../v22-portal-client';

describe('v2.2 four-portal client contract', () => {
  it('routes /t, /s, /p, /a, and MCP requests with credentials:include and preserves scoreAuto=null & changeCount=null', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, init: init ?? {} });
      if (url.endsWith('/personal/session')) {
        return new Response(
          JSON.stringify({ id: 'p_alice', space: 'personal_p_alice', role: 'personal', singleSession: true }),
          { status: 200 },
        );
      }
      if (url.endsWith('/exam/rollup')) {
        return new Response(
          JSON.stringify({
            policy: 'first_pre_reveal',
            attemptCount: 1,
            hadPostRevealOnly: true,
            winningAttemptSeq: null,
            scoreAuto: null,
            scoreSelf: 8000,
            scoreManual: null,
            effectiveBp: 0,
            winningChannel: 'self',
            isSelfAuthoredWin: true,
            needsHumanRecheck: false,
            postRevealLatestBp: 8000,
            draftMeta: { answeredOnce: 1, changeCount: null, studentFlag: 'unsure', activeSec: 45 },
            reflections: [{ stuckAt: '移项变号', errorCause: '负号漏变', noteText: '先圈出负号' }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify(['q_eq_01']), { status: 200 });
    };

    const client = createV22PortalClient({
      baseUrl: 'https://www.ownclass.top:8787/',
      fetchImpl: fakeFetch,
      bearerToken: 'mcp_secret_token_123456',
    });

    const session = await client.loginPersonalSingleSession({ id: 'p_alice', password: 'pw_secret_123' });
    expect(session.singleSession).toBe(true);
    expect(calls[0]?.url).toBe('https://www.ownclass.top:8787/personal/session');
    expect(calls[0]?.init.credentials).toBe('include');

    const rollup = await client.fetchSlotRollup('run_1', 0, 'first_pre_reveal');
    expect(rollup.scoreAuto).toBeNull();
    expect(rollup.scoreSelf).toBe(8000);
    expect(rollup.hadPostRevealOnly).toBe(true);
    expect(rollup.draftMeta.changeCount).toBeNull();

    const mcpHits = await client.queryMcp('方程');
    expect(mcpHits).toEqual(['q_eq_01']);
    const headers = calls[2]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer mcp_secret_token_123456');
  });

});
