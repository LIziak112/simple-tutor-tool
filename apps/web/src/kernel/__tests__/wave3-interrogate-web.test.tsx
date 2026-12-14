// @vitest-environment jsdom
import type {
  DeliveryFact,
  NamespaceId,
  NodeId,
  PrincipalId,
  ProjectedNodeView,
  ProjectedView,
  RunId,
  SlotId,
} from '@learning-kernel/core';
import {
  OwnClassKernelClient,
  type PublicRunSpec,
  type RunBootstrapData,
} from '@ownclass/web-sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TeacherAttemptDetailData } from '@tutor/contract';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiConnectionManager } from '@/features/student-ai/AiConnectionManager';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import {
  QuestionDslContext,
  resolveQuestionDslVersion,
} from '@/features/question-display/question-render-context';
import {
  buildResultReviewStorageKey,
  clearResultReviewLocationMemory,
  loadResultReviewLocation,
  sanitizeResultReviewScope,
  writeResultReviewLocation,
} from '@/features/student/result-review-location-store';
import {
  buildSingleAttemptDetailCsv,
  escapeSingleAttemptCsvCell,
} from '@/features/teacher-grading/export-single-attempt-csv';
import StudentSettingsPage, {
  resolveSafeStudentReturnFrom,
} from '@/pages/student/StudentSettingsPage';
import {
  createTestRuntime,
  TestPortalProvider,
  testPortalRoutes,
} from '@/test/portal-fixture';
import { stripDuplicateChoiceOptionsFromStem as stripDuplicateTrailingChoiceOptions } from '@tutor/md-dsl';
import {
  convertLatexCommandsToReadableText,
  parseValidatedReviewInkScope,
} from '../review-card-ink-and-math.js';
import {
  formatMathMarkdownForReviewCard,
  renderQuestionReviewCardPagesWithPlan,
} from '../export-question-review-card.js';
import { inkDraftVault, resetInkDraftVaultForTest } from '../ink-vault/ink-draft-vault.js';
import { KernelReviewWorkspaceContext } from '../KernelCorrectionWorkspace.js';
import { KernelNodeFeedbackSection } from '../KernelNodeFeedbackSection.js';
import { KernelRunPage } from '../KernelRunPage.js';
import { KernelTeacherQuestionCard } from '../KernelTeacherQuestionCard.js';

vi.mock('@/features/auth/student-auth', () => ({
  useClearStudentSession: () => vi.fn(),
  useStudentMe: () => ({
    data: {
      displayName: '林晓',
      loginName: 'linxiao',
      id: 'stu_iw3_id',
      accountKind: 'class' as const,
    },
  }),
}));

type SpecNode = PublicRunSpec['nodes'][number];
type PublicItem = RunBootstrapData['publicItems'][number];
type ItemIdBrand = PublicItem['itemId'];
type SemVerBrand = PublicItem['version'];

const RUN_ID = 'run_iw3' as RunId;
const ATTEMPT_ID = '33333333-3333-4333-8333-333333333333';
const NS_ID = 'ns_iw3' as NamespaceId;
const SLOT_ID = 'response' as SlotId;

function makePublicItem(itemId: string, kind: string, publicPayload: Record<string, unknown>): PublicItem {
  return {
    schemaVersion: 1,
    namespaceId: NS_ID,
    itemId: itemId as ItemIdBrand,
    version: '1.0.0' as SemVerBrand,
    kind,
    visibility: 'public',
    createdAt: '2026-12-13T00:00:00.000Z',
    publicPayload,
  };
}

function makeNodeSpec(nodeId: string, itemId: string): SpecNode {
  return {
    nodeId: nodeId as NodeId,
    materialRefs: [],
    slots: [
      {
        slotId: SLOT_ID,
        acceptKinds: ['scalar', 'explicit_blank'],
        itemRef: { itemId: itemId as ItemIdBrand, version: '1.0.0' as SemVerBrand },
      },
    ],
  };
}

function makeDelivery(
  factId: string,
  payload: DeliveryFact['entries'][number]['payload'],
  nodeId: string,
  runId: RunId = RUN_ID,
): DeliveryFact {
  return {
    envelopeVersion: 1,
    payloadVersion: 1,
    kind: 'delivery',
    factId: factId as DeliveryFact['factId'],
    runId,
    runSeq: 1,
    nodeId: nodeId as NodeId,
    attemptId: 'att_iw3' as DeliveryFact['attemptId'],
    operationId: `op_${factId}` as DeliveryFact['operationId'],
    payloadHash: `sha256:${'c'.repeat(64)}` as DeliveryFact['payloadHash'],
    actorOpaqueId: 'actor_iw3' as DeliveryFact['actorOpaqueId'],
    actorKind: 'human',
    isPostReveal: false,
    recordedAt: '2026-12-13T01:00:00.000Z',
    entries: [{ slotId: SLOT_ID, payload }],
  };
}

function makeSettledNodeView(
  nodeId: string,
  deliveries: readonly DeliveryFact[],
  feedback?: ProjectedNodeView['feedback'],
): ProjectedNodeView {
  return {
    nodeId: nodeId as NodeId,
    active: false,
    unlocked: true,
    completed: true,
    hasPendingEval: false,
    attemptCount: 1,
    canStartNewAttempt: false,
    allowedCommands: [],
    attempts: [
      {
        sequence: 1,
        attemptId: 'att_iw3' as DeliveryFact['attemptId'],
        deliveries,
      },
    ],
    ...(feedback ? { feedback } : {}),
  };
}

function installRecordingCanvasMock() {
  const filledTexts: string[] = [];
  const strokeColors: string[] = [];
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => {
    const fakeCtx = {
      font: '400 15px sans-serif',
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      lineCap: 'round',
      lineJoin: 'round',
      globalAlpha: 1,
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(() => {
        strokeColors.push(String(fakeCtx.strokeStyle));
      }),
      clip: vi.fn(),
      fillText: vi.fn((text: string) => {
        filledTexts.push(String(text));
      }),
      measureText: (text: string) => ({ width: Array.from(text).length * 10 }),
    };
    return fakeCtx as unknown as CanvasRenderingContext2D;
  }) as unknown as typeof HTMLCanvasElement.prototype.getContext);

  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (cb) {
    cb(new Blob(['PNG_FAKE'], { type: 'image/png' }));
  });

  return { filledTexts, strokeColors };
}

function makeBaseTeacherMeta(
  questions: TeacherAttemptDetailData['questions'],
  overrides: Partial<TeacherAttemptDetailData> = {},
): TeacherAttemptDetailData {
  return {
    sourceType: 'assignment',
    courseId: '33333333-3333-4333-8333-333333333333',
    courseName: '高二数学',
    assignmentId: '44444444-4444-4444-8444-444444444444',
    assignmentTitle: '对抗测试卷',
    unitId: null,
    unitTitle: null,
    attemptNo: 1,
    runId: 'run_iw3_csv',
    attemptId: '55555555-5555-4555-8555-555555555555',
    studentId: '66666666-6666-4666-8666-666666666666',
    studentName: '林晓',
    status: 'submitted',
    scoreAuto: 0,
    scoreFinal: null,
    correctCount: 0,
    wrongCount: 0,
    notDoneCount: 0,
    pendingCount: questions.length,
    startedAt: '2026-12-13T08:00:00.000Z',
    submittedAt: '2026-12-13T08:12:00.000Z',
    activeSec: 120,
    questions,
    ...overrides,
  };
}

beforeEach(() => {
  sessionStorage.clear();
  clearResultReviewLocationMemory();
  resetInkDraftVaultForTest();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Wave 3 Clean-Room Adversarial Interrogation Probes', () => {
  it('X-17 BUG 1A: resolveSafeStudentReturnFrom allows double-slash /s//settings self-loop and /s//logout auth-route bypass', () => {
    const selfLoop = resolveSafeStudentReturnFrom(
      testPortalRoutes,
      '/s//settings?from=%2Fs%2F%2Fsettings',
    );
    const logoutBypass = resolveSafeStudentReturnFrom(testPortalRoutes, '/s//logout');
    const loginBypass = resolveSafeStudentReturnFrom(testPortalRoutes, '/s//login');
    const evilDoubleSlash = resolveSafeStudentReturnFrom(testPortalRoutes, '/s//evil.com');

    expect({ selfLoop, logoutBypass, loginBypass, evilDoubleSlash }).toEqual({
      selfLoop: null,
      logoutBypass: null,
      loginBypass: null,
      evilDoubleSlash: null,
    });
  });

  it('X-17 BUG 1B: resolveSafeStudentReturnFrom strips reviewScope/reviewQuestion/hash on /s/attempts/:id', () => {
    const attemptWithReview = `/s/attempts/${ATTEMPT_ID}?reviewScope=wrong&reviewQuestion=q-2#node-n_q2`;
    const resolvedAttempt = resolveSafeStudentReturnFrom(testPortalRoutes, attemptWithReview);
    expect(resolvedAttempt).toBe(attemptWithReview);
  });

  it('X-17 BUG 1C: second hop /s/settings -> /s/settings/ai drops return link when ?from= is /s/runs/:runId, /s/courses/:c/units/:u, or /s/wrong-practice/:id', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, data: { connections: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TestPortalProvider runtime={createTestRuntime()}>
          <MemoryRouter initialEntries={['/s/settings?from=%2Fs%2Fruns%2Frun_w3a_ai_01']}>
            <Routes>
              <Route path="/s/settings" element={<StudentSettingsPage />} />
              <Route path="/s/settings/ai" element={<AiConnectionManager />} />
            </Routes>
          </MemoryRouter>
        </TestPortalProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByRole('link', { name: /返回本题/ })).toHaveAttribute(
      'href',
      '/s/runs/run_w3a_ai_01',
    );
    fireEvent.click(screen.getByRole('link', { name: /^连接 AI/ }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '我的连接' })).toBeInTheDocument();
    });
    const returnLinks = screen.getAllByRole('link').map((el) => el.getAttribute('href'));
    expect(returnLinks).toContain('/s/runs/run_w3a_ai_01');
  });

  it('X-17 CONTROL: resolveSafeStudentReturnFrom blocks backslash, protocol-relative, dot-segment, %2e%2e, %2f, and single-slash settings self-loop', () => {
    expect(resolveSafeStudentReturnFrom(testPortalRoutes, '/\\evil.com')).toBeNull();
    expect(resolveSafeStudentReturnFrom(testPortalRoutes, '//evil.com')).toBeNull();
    expect(resolveSafeStudentReturnFrom(testPortalRoutes, '/s/../t/admin')).toBeNull();
    expect(resolveSafeStudentReturnFrom(testPortalRoutes, '/s/%2e%2e/t/admin')).toBeNull();
    expect(resolveSafeStudentReturnFrom(testPortalRoutes, '/s/runs/%2f/evil')).toBeNull();
    expect(resolveSafeStudentReturnFrom(testPortalRoutes, '/s/settings?from=/s/runs/1')).toBeNull();
    expect(resolveSafeStudentReturnFrom(testPortalRoutes, '/s/runs/r1\nSet-Cookie:x')).toBeNull();
  });

  it('E-M3 BUG 2A: buildSingleAttemptDetailCsv ignores q.publicQuestion and leaks raw opaque option/item IDs for matching and ordering answers', () => {
    const csv = buildSingleAttemptDetailCsv(
      makeBaseTeacherMeta([
        {
          no: 1,
          questionId: 'q_match_1',
          responseId: '77777777-7777-4777-8777-777777777771',
          unitId: 'u1',
          unitTitle: '函数性质',
          type: 'matching',
          difficulty: 2,
          knowledge: ['奇偶性'],
          stemMd: '配对下列函数与性质',
          options: [],
          publicQuestion: {
            id: 'q_match_1',
            questionRevisionId: 'rev_m1',
            type: 'matching',
            difficulty: 2,
            knowledge: ['奇偶性'],
            stemMd: '配对下列函数与性质',
            options: [],
            hintCount: 0,
            matchingSlots: [
              { id: 'slot_1', ordinal: 1 },
              { id: 'slot_2', ordinal: 2 },
            ],
            matchingOptions: {
              allowRepeat: false,
              options: [
                { id: 'opt_odd', text: '奇函数' },
                { id: 'opt_even', text: '偶函数' },
              ],
            },
          },
          answer: {
            kind: 'matching',
            pairs: { slot_1: 'opt_odd', slot_2: 'opt_even' },
          },
          answers: null,
          solutionMd: null,
          autoCorrect: true,
          finalCorrect: true,
          answered: true,
          studentFlag: null,
          teacherMark: null,
          teacherComment: null,
          gradingPolicy: 'auto',
          activeSec: 30,
          hintsUsed: 0,
          changeCount: 1,
          hasScratch: false,
          hasAiHelp: false,
          ink: null,
          materialIds: [],
          memoSequences: [],
        },
        {
          no: 2,
          questionId: 'q_order_1',
          responseId: '77777777-7777-4777-8777-777777777772',
          unitId: 'u1',
          unitTitle: '方程求解',
          type: 'ordering',
          difficulty: 2,
          knowledge: ['步骤'],
          stemMd: '排列求解步骤',
          options: [],
          publicQuestion: {
            id: 'q_order_1',
            questionRevisionId: 'rev_o1',
            type: 'ordering',
            difficulty: 2,
            knowledge: ['步骤'],
            stemMd: '排列求解步骤',
            options: [],
            hintCount: 0,
            orderingItems: [
              { id: 'step_move', text: '移项', fixedPosition: null },
              { id: 'step_merge', text: '合并同类项', fixedPosition: null },
            ],
          },
          answer: {
            kind: 'ordering',
            sequence: ['step_move', 'step_merge'],
          },
          answers: null,
          solutionMd: null,
          autoCorrect: true,
          finalCorrect: true,
          answered: true,
          studentFlag: null,
          teacherMark: null,
          teacherComment: null,
          gradingPolicy: 'auto',
          activeSec: 25,
          hintsUsed: 0,
          changeCount: 1,
          hasScratch: false,
          hasAiHelp: false,
          ink: null,
          materialIds: [],
          memoSequences: [],
        },
      ]),
    );

    expect(csv).toContain('奇函数');
    expect(csv).toContain('移项 → 合并同类项');
  });

  it('E-M3 BUG 2B: buildSingleAttemptDetailCsv produces contradictory verdict vs score columns on rubric-graded questions', () => {
    const rubricSpec = {
      levels: 4 as const,
      items: [
        { id: 'r1', title: '立意' },
        { id: 'r2', title: '推导' },
        { id: 'r3', title: '结论' },
      ],
    };
    const baseQ = {
      unitId: 'u_rubric',
      unitTitle: '综合解答',
      type: 'response' as const,
      difficulty: 3,
      knowledge: ['证明'],
      stemMd: '证明下列命题',
      options: [],
      answers: null,
      solutionMd: null,
      autoCorrect: null,
      finalCorrect: null,
      studentFlag: null,
      teacherMark: null,
      teacherComment: null,
      gradingPolicy: 'manual_only' as const,
      activeSec: 40,
      hintsUsed: 0,
      changeCount: 1,
      hasScratch: false,
      hasAiHelp: false,
      ink: null,
      materialIds: [],
      memoSequences: [],
    };

    const csv = buildSingleAttemptDetailCsv(
      makeBaseTeacherMeta([
        {
          ...baseQ,
          no: 1,
          questionId: 'q_rubric_self_only',
          responseId: '77777777-7777-4777-8777-777777777781',
          answer: { kind: 'response', body: '学生草稿' },
          answered: true,
          authoritativeScore: { earned: null, max: 12, verdictLabel: '待人工批改' },
          rubricReview: {
            rubric: rubricSpec,
            self: {
              source: 'self',
              ratings: [
                { id: 'r1', level: 4 },
                { id: 'r2', level: 4 },
                { id: 'r3', level: 4 },
              ],
              note: '',
              at: '2026-12-13T08:10:00.000Z',
            },
            agent: null,
            pendingAgentTaskId: null,
            final: null,
          },
        },
        {
          ...baseQ,
          no: 2,
          questionId: 'q_rubric_teacher_final',
          responseId: '77777777-7777-4777-8777-777777777782',
          answer: { kind: 'response', body: '完整证明过程' },
          answered: true,
          authoritativeScore: { earned: 11, max: 12, verdictLabel: '部分得分' },
          rubricReview: {
            rubric: rubricSpec,
            self: null,
            agent: null,
            pendingAgentTaskId: null,
            final: {
              decision: 'custom',
              ratings: [
                { id: 'r1', level: 4 },
                { id: 'r2', level: 4 },
                { id: 'r3', level: 3 },
              ],
              note: '',
              at: '2026-12-13T08:20:00.000Z',
            },
          },
        },
        {
          ...baseQ,
          no: 3,
          questionId: 'q_rubric_blank',
          responseId: null,
          answer: null,
          answered: false,
          authoritativeScore: { earned: 0, max: 12, verdictLabel: '未作答' },
          rubricReview: {
            rubric: rubricSpec,
            self: null,
            agent: null,
            pendingAgentTaskId: null,
            final: null,
          },
        },
      ]),
    );

    const lines = csv.replace(/^\uFEFF/, '').split('\n');
    expect(lines[1]).not.toContain('待人工批改,12/12');
    expect(lines[2]).not.toContain('待人工批改,11/12');
    expect(lines[3]).toContain('未作答,0/12');
  });

  it('E-M3 CONTROL: formula injection leading whitespace/newlines, multi-slot quotes/newlines, and unreleased draft scores hold safely', () => {
    expect(escapeSingleAttemptCsvCell(' =1+1')).toBe("' =1+1");
    expect(escapeSingleAttemptCsvCell('\n=CMD()')).toBe('"\'\n=CMD()"');
    expect(escapeSingleAttemptCsvCell('\t@SUM(A1)')).toBe("'\t@SUM(A1)");
    expect(escapeSingleAttemptCsvCell('  -2+3')).toBe("'  -2+3");

    const draftCsv = buildSingleAttemptDetailCsv(
      makeBaseTeacherMeta(
        [
          {
            no: 1,
            questionId: 'q_fill_multi',
            responseId: null,
            unitId: 'u1',
            unitTitle: '填空',
            type: 'fill',
            difficulty: 1,
            knowledge: [],
            stemMd: '多空题',
            options: [],
            answer: { kind: 'fill', values: [' =1+1', 'a,"b"\nc'] },
            answers: null,
            solutionMd: null,
            autoCorrect: null,
            finalCorrect: null,
            answered: true,
            studentFlag: null,
            teacherMark: null,
            teacherComment: '\n=HYPERLINK("http://evil")',
            gradingPolicy: 'auto',
            activeSec: null,
            hintsUsed: 0,
            changeCount: 1,
            hasScratch: false,
            hasAiHelp: false,
            authoritativeScore: { earned: null, max: 1, verdictLabel: '未交卷' },
            ink: null,
            materialIds: [],
            memoSequences: [],
          },
        ],
        { status: 'draft', submittedAt: null },
      ),
    );
    expect(draftCsv).toContain('未交卷,—/1');
    expect(draftCsv).toContain('"\'=1+1；a,""b""\nc"');
    expect(draftCsv).toContain('"\'\n=HYPERLINK(""http://evil"")"');
  });

  it('B-M6 CONTROL: result review location isolates accounts, blocks pre-release wrong/pending/corrected spoilers, and preserves existing URL query parameters', async () => {
    const keyA = buildResultReviewStorageKey({
      namespaceId: NS_ID,
      accountId: 'stu_A',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
    });
    const keyB = buildResultReviewStorageKey({
      namespaceId: NS_ID,
      accountId: 'stu_B',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
    });
    writeResultReviewLocation(keyA, { reviewScope: 'wrong', reviewQuestion: 'q-src-2' });
    expect(loadResultReviewLocation(keyB)).toBeNull();
    expect(sanitizeResultReviewScope('wrong', false)).toBe('all');
    expect(sanitizeResultReviewScope('pending', false)).toBe('all');
    expect(sanitizeResultReviewScope('corrected', false)).toBe('all');
    expect(sanitizeResultReviewScope('unanswered', false)).toBe('unanswered');

    const q1Node = makeSettledNodeView('n_q1', [makeDelivery('d_q1', { kind: 'scalar', value: 'A' }, 'n_q1')], {
      verdictFields: { outcome: 'incorrect' },
      assets: { answer: 'B', solution: '详解' },
      unitVerdicts: [],
    });
    const initialView: ProjectedView = {
      runId: RUN_ID,
      runCompleted: true,
      deadlinePassed: true,
      policyRevision: 2,
      deadlineRevision: 1,
      projectionVersion: {
        restoreIncarnation: 1,
        runSeq: 2,
        policyRevision: 2,
        deadlineRevision: 1,
        authContextEpoch: 1,
      },
      summary: {
        summaryBasis: 'objective_only',
        numerator: 0,
        denominator: 1,
        breakdown: {
          objectiveCorrect: 0,
          selfAuthoredPassed: 0,
          pendingEval: 0,
          postRevealOnly: 0,
          explicitBlank: 0,
          unanswered: 0,
        },
      },
      nodes: { ['n_q1' as NodeId]: q1Node },
    };
    const bootstrap: RunBootstrapData = {
      runId: RUN_ID,
      namespaceId: NS_ID,
      principalId: 'stu_A' as PrincipalId,
      publicItems: [
        makePublicItem('item_q1', 'ownclass.question.choice', {
          id: 'q-src-1',
          type: 'choice',
          stemMd: '第一题',
          options: ['甲', '乙'],
          hintCount: 0,
        }),
      ],
      spec: {
        specId: 'spec_iw3' as PublicRunSpec['specId'],
        version: '1.0.0' as SemVerBrand,
        nodes: [makeNodeSpec('n_q1', 'item_q1')],
      },
      initialView,
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/bootstrap')) {
          return new Response(JSON.stringify({ ok: true, value: bootstrap }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              attemptId: ATTEMPT_ID,
              runId: RUN_ID,
              status: 'graded',
              submittedAt: '2026-12-13T01:05:00.000Z',
              answersReleased: true,
              questions: [],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    function LocProbe() {
      const loc = useLocation();
      return <div data-testid="iw3-loc">{`${loc.pathname}${loc.search}`}</div>;
    }

    render(
      <MemoryRouter
        initialEntries={[
          `/s/attempts/${ATTEMPT_ID}?courseId=99999999-9999-4999-8999-999999999999&reviewScope=wrong`,
        ]}
      >
        <LocProbe />
        <KernelRunPage
          portal="student"
          runIdOverride={RUN_ID}
          readOnly
          reviewAttemptId={ATTEMPT_ID}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      const search = screen.getByTestId('iw3-loc').textContent ?? '';
      expect(search).toContain('courseId=99999999-9999-4999-8999-999999999999');
      expect(search).toContain('reviewScope=wrong');
    });
  });

  it('B-D5/C-M5 + X-12 BUG 3A: renderQuestionReviewCardPagesWithPlan leaks closed :::answer / :::solution / :::hint directive blocks onto exported PNG even when answersReleased === false', async () => {
    const trace = installRecordingCanvasMock();
    const stemWithEmbeddedDirectives = [
      '已知函数 $f(x) = x^2 - 4x + 3$，求其零点。',
      '',
      ':::hint',
      'SECRET_HINT_FACTORIZATION',
      ':::',
      '',
      ':::answer',
      'SECRET_ANSWER_1_AND_3',
      ':::',
      '',
      ':::solution',
      'SECRET_SOLUTION_BODY',
      ':::',
    ].join('\n');

    await renderQuestionReviewCardPagesWithPlan({
      questionNo: 1,
      typeLabel: '解答题',
      stemMd: stemWithEmbeddedDirectives,
      studentAnswerText: 'x = 1',
      answersReleased: false,
      outcomeLabel: '错误',
      referenceAnswerText: 'x=1 或 x=3',
      solutionText: '因式分解',
    });

    const renderedText = trace.filledTexts.join('\n');
    expect(renderedText).not.toContain('SECRET_ANSWER_1_AND_3');
    expect(renderedText).not.toContain('SECRET_SOLUTION_BODY');
    expect(renderedText).not.toContain('SECRET_HINT_FACTORIZATION');
  });

  it('B-D5/C-M5 BUG 3B: formatMathMarkdownForReviewCard corrupts escaped dollar currency pairs and mutates code block identifiers into Unicode subscripts/superscripts', () => {
    const currencyText = formatMathMarkdownForReviewCard(
      '单价从 \\$10 调整到 \\$20，总差价为 \\$30。',
    );
    const codeText = formatMathMarkdownForReviewCard(
      '阅读代码：\n```python\nval_1 = x_0 + base^2\n```',
    );

    expect(currencyText).toContain('$10');
    expect(currencyText).toContain('$20');
    expect(codeText).toContain('val_1 = x_0 + base^2');
  });

  it('B-D5/C-M5 BUG 3C: KernelNodeFeedbackSection leaks teacherComment into DOM when nodeView.feedback is unreleased (feedbackReleased === false) if reviewCtx.answersReleased is true (blind node) or undefined', () => {
    const blindUnreleasedNode = makeSettledNodeView(
      'n_blind',
      [makeDelivery('d_blind', { kind: 'scalar', value: '学生回答' }, 'n_blind')],
      undefined,
    );
    const item = makePublicItem('item_blind', 'ownclass.question.response', {
      id: 'q-blind-1',
      type: 'response',
      stemMd: '盲评未公布简答题',
      answerRelease: 'after_due',
    });

    render(
      <MemoryRouter>
        <KernelReviewWorkspaceContext.Provider
          value={{
            runId: RUN_ID,
            reviewAttemptId: ATTEMPT_ID,
            baseUrl: 'http://localhost:8787',
            readOnly: true,
            answersReleased: true,
            localScope: '["ns_iw3","stu_A",1,"run_iw3",1]',
            questionNoByNodeId: new Map([['n_blind', 1]]),
            reviewFactByNodeId: new Map(),
            rubricByNodeId: new Map(),
            onCorrectionSaved: vi.fn(),
            onRubricUpdated: vi.fn(),
          }}
        >
          <KernelNodeFeedbackSection
            nodeSpec={makeNodeSpec('n_blind', 'item_blind')}
            nodeView={blindUnreleasedNode}
            primarySlot={{ slotId: SLOT_ID, acceptKinds: ['scalar'] }}
            primaryItem={item}
            publicItems={new Map([['item_blind@1.0.0', item]])}
            effectiveDeadline="2026-12-30T00:00:00.000Z"
            deadlinePassed={false}
            answerRelease="after_due"
            reviewEntry={{
              teacherMark: 'wrong',
              teacherComment: 'LEAKED_TEACHER_COMMENT_INCLUDES_ANSWER_42',
              selfReview: null,
              selfReviewAllowed: false,
            }}
          />
        </KernelReviewWorkspaceContext.Provider>
      </MemoryRouter>,
    );

    expect(screen.queryByText(/LEAKED_TEACHER_COMMENT_INCLUDES_ANSWER_42/)).toBeNull();
  });

  it('B-D5/C-M5 CONTROL: nested \\frac{1}{\\frac{2}{3}} terminates cleanly, cross-account inkDraftVault strokes are isolated, and top-level referenceAnswer/solution are omitted when answersReleased === false', async () => {
    const trace = installRecordingCanvasMock();
    expect(convertLatexCommandsToReadableText('\\frac{1}{\\frac{2}{\\frac{3}{4}}}')).toBe(
      '(1)/((2)/((3)/(4)))',
    );
    expect(convertLatexCommandsToReadableText('\\frac{1}{2')).toBe('\\frac{1}{2');
    expect(parseValidatedReviewInkScope('["ns_iw3","anonymous",1,"run_iw3",1]', 'run_iw3')).toBeNull();

    const scopeB = JSON.stringify([NS_ID, 'stu_OTHER', 1, RUN_ID, 1]);
    const scopeA = JSON.stringify([NS_ID, 'stu_OWNER', 1, RUN_ID, 1]);
    await inkDraftVault.write(
      `ownclass:formal-answer:v1:${JSON.stringify([scopeB, 'ink', 'n_q1:response'])}`,
      JSON.stringify({
        engine: 'ink-kit',
        logicalWidth: 1000,
        strokes: [{ tool: 'pen', color: '#ff00ff', weight: 5, points: [{ x: 1, y: 1 }, { x: 99, y: 99 }] }],
      }),
    );

    await renderQuestionReviewCardPagesWithPlan({
      questionNo: 1,
      typeLabel: '单选题',
      stemMd: '求值 $\\frac{1}{\\frac{2}{3}}$',
      studentAnswerText: 'B',
      answersReleased: false,
      outcomeLabel: '错误',
      referenceAnswerText: 'TOP_LEVEL_SECRET_REF',
      solutionText: 'TOP_LEVEL_SECRET_SOL',
      teacherCommentText: 'TOP_LEVEL_SECRET_COMMENT',
      localScope: scopeA,
      runId: RUN_ID,
      nodeId: 'n_q1',
      slotIds: ['response'],
    });

    expect(trace.strokeColors.map((c) => c.toLowerCase())).not.toContain('#ff00ff');
    const textDump = trace.filledTexts.join('\n');
    expect(textDump).toContain('(1)/((2)/(3))');
    expect(textDump).not.toContain('TOP_LEVEL_SECRET_REF');
    expect(textDump).not.toContain('TOP_LEVEL_SECRET_SOL');
    expect(textDump).not.toContain('TOP_LEVEL_SECRET_COMMENT');
    expect(textDump).not.toContain('本人作答（错误）');
  });

  it('C-D12 BUG 4A: KernelCorrectionWorkspace (anti-spoiler redo workbench) and KernelTeacherQuestionCard fail to deduplicate embedded choice options, leaking checked [x] answer checkbox during anti-spoiler redo', () => {
    const stemWithCheckedAnswer = [
      '已知 $f(x)=2x$，则 $f(3)$ 等于：',
      '- [ ] 5',
      '- [x] 6',
    ].join('\n');
    const choiceItem = makePublicItem('item_choice_leak', 'ownclass.question.choice', {
      id: 'q-choice-leak',
      type: 'choice',
      stemMd: stemWithCheckedAnswer,
      options: ['5', '6'],
      hintCount: 0,
    });
    const settledChoiceNode = makeSettledNodeView(
      'n_choice_leak',
      [makeDelivery('d_cl', { kind: 'scalar', value: 'A' }, 'n_choice_leak')],
      {
        verdictFields: { outcome: 'incorrect' },
        assets: { answer: { kind: 'choice', index: 1 }, solution: '2×3=6' },
        unitVerdicts: [],
      },
    );

    const { container } = render(
      <TestPortalProvider runtime={createTestRuntime()}>
        <MemoryRouter>
          <KernelReviewWorkspaceContext.Provider
            value={{
              runId: RUN_ID,
              reviewAttemptId: ATTEMPT_ID,
              baseUrl: 'http://localhost:8787',
              readOnly: true,
              answersReleased: true,
              localScope: '["ns_iw3","stu_A",1,"run_iw3",1]',
              questionNoByNodeId: new Map([['n_choice_leak', 1]]),
              reviewFactByNodeId: new Map(),
              rubricByNodeId: new Map(),
              onCorrectionSaved: vi.fn(),
              onRubricUpdated: vi.fn(),
            }}
          >
            <KernelNodeFeedbackSection
              nodeSpec={makeNodeSpec('n_choice_leak', 'item_choice_leak')}
              nodeView={settledChoiceNode}
              primarySlot={{ slotId: SLOT_ID, acceptKinds: ['scalar'] }}
              primaryItem={choiceItem}
              publicItems={new Map([['item_choice_leak@1.0.0', choiceItem]])}
            />
          </KernelReviewWorkspaceContext.Provider>
        </MemoryRouter>
      </TestPortalProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /原题重做订正/ }));
    expect(screen.getByText(/防剧透模式 · 已隐藏原答案与解析/)).toBeInTheDocument();

    const checkedBoxesInRedo = container.querySelectorAll('input[type="checkbox"]:checked');

    const teacherRender = render(
      <KernelTeacherQuestionCard
        idx={0}
        runId={RUN_ID}
        nodeSpec={makeNodeSpec('n_choice_leak', 'item_choice_leak')}
        nodeView={settledChoiceNode}
        publicItems={new Map([['item_choice_leak@1.0.0', choiceItem]])}
        client={new OwnClassKernelClient({ baseUrl: 'http://localhost:8787' })}
        canRecordVerdict={false}
        parsedTeacherReview={{}}
        pendingKeys={new Set()}
        receiptMetaBySlot={{}}
        questionMetaRow={{
          no: 1,
          questionId: 'n_choice_leak',
          responseId: '77777777-7777-4777-8777-777777777799',
          unitId: 'u1',
          unitTitle: '函数',
          type: 'choice',
          difficulty: 1,
          knowledge: [],
          stemMd: stemWithCheckedAnswer,
          options: ['5', '6'],
          answer: { kind: 'choice', index: 0 },
          answers: { kind: 'choice', index: 1 },
          solutionMd: null,
          autoCorrect: false,
          finalCorrect: false,
          answered: true,
          studentFlag: null,
          teacherMark: null,
          teacherComment: null,
          gradingPolicy: 'auto',
          activeSec: 10,
          hintsUsed: 0,
          changeCount: 1,
          hasScratch: false,
          hasAiHelp: false,
          ink: null,
          materialIds: [],
          memoSequences: [],
        }}
        onManualGrade={vi.fn()}
        onRevokeManualGrade={vi.fn()}
      />,
    );
    const teacherBoxes = teacherRender.container.querySelectorAll('input[type="checkbox"]');

    expect({
      redoCheckedCount: checkedBoxesInRedo.length,
      teacherDuplicateCheckboxCount: teacherBoxes.length,
    }).toEqual({
      redoCheckedCount: 0,
      teacherDuplicateCheckboxCount: 0,
    });
  });

  it('C-D12 BUG 4B: stripDuplicateTrailingChoiceOptions silently amputates the bottom items of a longer non-option task checklist in the stem', () => {
    const stemWithThreeConditions = [
      '阅读以下三个待核查命题条件，判断下列关于后两项的说法哪项正确：',
      '- [ ] 条件零：定义域关于原点对称',
      '- [ ] 条件一',
      '- [ ] 条件二',
    ].join('\n');

    const result = stripDuplicateTrailingChoiceOptions(stemWithThreeConditions, [
      '条件一',
      '条件二',
    ]);

    expect(result).toBe(stemWithThreeConditions);
  });

  it('X-12 & C-D12 CONTROL: QuestionDslContext keeps :::answer/:::solution/:::hint closed on active stems & after_due unreleased cards, and stripDuplicateTrailingChoiceOptions preserves plain bullets and code blocks', () => {
    const stemDsl = resolveQuestionDslVersion({ type: 'choice' }, { surface: 'question' });
    expect(stemDsl).toBe(4);
    const unreleasedFeedbackDsl = resolveQuestionDslVersion(
      { type: 'choice' },
      { surface: 'feedback', settled: true, answersReleased: false },
    );
    expect(unreleasedFeedbackDsl).toBe(2);

    const { unmount } = render(
      <QuestionDslContext.Provider value={stemDsl}>
        <RichMarkdown
          source={[
            '题干正文',
            ':::answer',
            'DOM_SECRET_ANS',
            ':::',
            ':::solution',
            'DOM_SECRET_SOL',
            ':::',
            ':::hint',
            'DOM_SECRET_HINT',
            ':::',
            ':::fold{title="补充说明"}',
            'OPEN_FOLD_BODY',
            ':::',
            '::::steps',
            ':::step{title="第一步"}',
            'STEP_ONE_BODY',
            ':::',
            ':::step{title="第二步"}',
            'STEP_TWO_BODY',
            ':::',
            '::::',
          ].join('\n')}
        />
      </QuestionDslContext.Provider>,
    );

    expect(screen.queryByText('DOM_SECRET_ANS')).toBeNull();
    expect(screen.queryByText('DOM_SECRET_SOL')).toBeNull();
    expect(screen.queryByText('DOM_SECRET_HINT')).toBeNull();
    expect(screen.getByText('OPEN_FOLD_BODY')).toBeInTheDocument();
    expect(screen.getByText('STEP_ONE_BODY')).toBeInTheDocument();
    expect(screen.getByText('STEP_TWO_BODY')).toBeInTheDocument();
    unmount();

    const plainBullets = '满足以下性质：\n- 单调递增\n- 奇函数';
    expect(stripDuplicateTrailingChoiceOptions(plainBullets, ['单调递增', '奇函数'])).toBe(
      plainBullets,
    );
    const fencedCode = '代码输出：\n```\nA. 1\nB. 2\n```';
    expect(stripDuplicateTrailingChoiceOptions(fencedCode, ['1', '2'])).toBe(fencedCode);
  });
});
