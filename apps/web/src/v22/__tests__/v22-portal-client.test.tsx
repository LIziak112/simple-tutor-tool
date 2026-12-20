// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { createV22PortalClient } from '../v22-portal-client';
import { V22WorkspaceAdapter } from '../V22WorkspaceAdapter';

describe('v2.2 four-portal client & coordinate-clean workspace adapter', () => {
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

  it('renders V22WorkspaceAdapter across /s and /p with InkKitPaperPad, nullable changeCount, scoreAuto=null, and gap calibration', () => {
    const onMarkUnsure = vi.fn();
    const onCalibrateGap = vi.fn();

    const { container } = render(
      <V22WorkspaceAdapter
        portal="student"
        interaction={{
          runId: 'run_old_exam',
          phase: 'RELEASED',
          effectiveReleased: true,
          allowedCommands: ['draft_red', 'draft_book'],
          question: { title: '一元一次方程综合卷' },
          score: 8000,
          needsHumanRecheck: true,
          slots: [
            {
              slot: 0,
              kind: 'manual',
              weightBp: 10000,
              unlocked: true,
              submitted: true,
              bp: 8000,
              epoch: 1,
              needsHumanRecheck: true,
              draftMeta: {
                answeredOnce: 1,
                changeCount: null,
                studentFlag: 'unsure',
                activeSec: 90,
              },
            },
          ],
        }}
        rollup={{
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
          draftMeta: {
            answeredOnce: 1,
            changeCount: null,
            studentFlag: 'unsure',
            activeSec: 90,
          },
          reflections: [],
        }}
        gaps={[
          {
            projector: 'gap_v22',
            spaceId: 'cls_1',
            principalId: 'stu_1',
            targetKey: 'q_order_1',
            version: 2,
            status: 'open_gap',
            releasedRunCount: 1,
            whyTrace: [{ seq: 3, type: 'gap_exposed', reason: 'partial_verdict_exposed_gap' }],
          },
        ]}
        onMarkUnsure={onMarkUnsure}
        onCalibrateGap={onCalibrateGap}
      />,
    );

    expect(screen.getByText(/历史记录未计改次/)).toBeTruthy();
    expect(screen.getByText(/客观判分：待评阅/)).toBeTruthy();
    expect(screen.getByText(/自评：80 分/)).toBeTruthy();
    expect(screen.getByText(/仅看解析后补答/)).toBeTruthy();
    expect(container.querySelector('canvas[aria-label="手写作答画布"]')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '记为粗心笔误' }));
    expect(onCalibrateGap).toHaveBeenCalledWith('q_order_1', 'slip_exempt');
  });
});
