import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  DEFAULT_INK_PROFILE_CONFIG, DEFAULT_QUICK_BUTTONS,
  type AdminTeacherSummary, type InkProfile, type StudentQuickButtonsData,
} from '@tutor/contract';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiConnectionManager } from '@/features/student-ai/AiConnectionManager';
import { StudentQuickButtonsSection } from '@/features/student-ai/StudentQuickButtonsSection';
import { TeacherAiSettingsSection } from '@/features/student-ai/TeacherAiSettingsSection';
import InkFeelPage from '@/pages/InkFeelPage';
import { AdminTeachersPage } from '@/pages/admin/AdminTeachersPage';
import { ImportPage } from '@/pages/teacher/ImportPage';
import StudentsPage from '@/pages/teacher/StudentsPage';
import { createPortalRoutes } from '@/portals/routes';
import { createTestRuntime, TestPortalProvider } from '@/test/portal-fixture';
import { chooseSelectOption } from '@/test/select-test-utils';

vi.mock('@/pages/InkFeelTrialPaper', () => ({ InkFeelTrialPaper: () => <section aria-label="试写" /> }));

/** 下沉自 pr229_adminprefs_consumers.py、pr229_ai_consumers.py 与 pr236_import_spec.py 的真实组件集成测试。 */
const nowIso = '2026-12-04T11:00:00.000Z';
const adminId = '0199aaaa-1111-4111-8111-111111111111';
const studentId = '0199bbbb-2222-4222-8222-222222222222';
const connectionId = '0199cccc-3333-4333-8333-333333333333';
const okJson = (data: unknown, status = 200) => Response.json({ ok: true, data }, { status });

function renderPortalNode(portal: 'student' | 'teacher', initialEntry: string, node: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 }, mutations: { retry: false } } });
  const runtime = createTestRuntime({
    portal, view: portal === 'teacher' ? 'management' : 'learning',
    subject: { type: portal, id: portal === 'teacher' ? adminId : studentId }, routes: createPortalRoutes(portal),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TestPortalProvider runtime={runtime}><MemoryRouter initialEntries={[initialEntry]}>{node}</MemoryRouter></TestPortalProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
afterEach(() => { localStorage.clear(); sessionStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('PR229 管理偏好、AI 策略诊断与 PR236 导入规范前端集成测试', () => {
  it('管理员教师管理页支持创建（一次性密码与自备密码）、停用启用、改登录名与重置密码', async () => {
    const roster: AdminTeacherSummary[] = [{ id: adminId, loginName: 'setup_admin', isAdmin: true, accountKind: 'class', disabledAt: null, createdAt: nowIso, studentCount: 0 }];
    let seq = 1;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = init?.method ?? 'GET';
      if (url.pathname === '/api/teacher/me') return okJson({ id: adminId, loginName: 'setup_admin', accountKind: 'class', isAdmin: true, createdAt: nowIso });
      if (url.pathname === '/api/admin/teachers' && method === 'GET') return okJson({ teachers: roster });
      if (url.pathname === '/api/admin/teachers' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { loginName: string; password?: string };
        const created: AdminTeacherSummary = { id: `0199dddd-0000-4000-8000-00000000000${seq++}`, loginName: body.loginName, isAdmin: false, accountKind: 'class', disabledAt: null, createdAt: nowIso, studentCount: 0 };
        roster.push(created);
        return okJson({ teacher: created, initialPassword: body.password ? null : 'GenPass12345' }, 201);
      }
      const match = /^\/api\/admin\/teachers\/([^/]+)(?:\/(disable|enable|reset-password))?$/.exec(url.pathname);
      const target = match ? roster.find((item) => item.id === match[1]) : undefined;
      if (match && target) {
        if (!match[2] && method === 'PATCH') {
          const patch = JSON.parse(String(init?.body)) as { loginName?: string };
          if (patch.loginName) target.loginName = patch.loginName;
          return okJson({ ...target });
        }
        if (match[2] === 'disable') { target.disabledAt = nowIso; return okJson({ ...target }); }
        if (match[2] === 'enable') { target.disabledAt = null; return okJson({ ...target }); }
        if (match[2] === 'reset-password') return okJson({ password: 'ResetPass999' });
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    }));

    const view = renderPortalNode('teacher', '/a/teachers', <AdminTeachersPage />);
    expect(await screen.findByRole('heading', { name: '教师管理' })).toBeVisible();

    fireEvent.click((await screen.findAllByRole('button', { name: '创建教师' }))[0] as HTMLElement);
    fireEvent.change(await screen.findByLabelText('登录名'), { target: { value: 'browser_generated' } });
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    expect(await screen.findByTestId('one-time-password')).toHaveTextContent('GenPass12345');
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getAllByRole('button', { name: '创建教师' })[0] as HTMLElement);
    fireEvent.change(await screen.findByLabelText('登录名'), { target: { value: 'browser_supplied' } });
    fireEvent.change(screen.getByLabelText('初始密码（可选）'), { target: { value: 'Supplied-Secret-99!' } });
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByTestId('one-time-password')).toBeNull();

    const rowOf = (name: string) => screen.getByText(name).closest('li') as HTMLElement;
    fireEvent.click(within(rowOf('browser_supplied')).getByRole('button', { name: '禁用' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认停用' }));
    await waitFor(() => expect(within(rowOf('browser_supplied')).getByTestId('teacher-status')).toHaveTextContent('已禁用'));

    fireEvent.click(within(rowOf('browser_supplied')).getByRole('button', { name: '启用' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认启用' }));
    await waitFor(() => expect(within(rowOf('browser_supplied')).getByTestId('teacher-status')).toHaveTextContent('正常'));

    fireEvent.click(within(rowOf('browser_supplied')).getByRole('button', { name: '改登录名' }));
    fireEvent.change(await screen.findByLabelText('新登录名'), { target: { value: 'browser_renamed' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('browser_renamed')).toBeVisible();

    fireEvent.click(within(rowOf('browser_renamed')).getByRole('button', { name: '重置密码' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '重置密码' }));
    expect(await screen.findByTestId('one-time-password')).toHaveTextContent('ResetPass999');
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    view.unmount();

    renderPortalNode('teacher', '/a/teachers', <AdminTeachersPage />);
    expect(await screen.findByText('browser_renamed')).toBeVisible();
    expect(screen.queryByTestId('one-time-password')).toBeNull();
  });

  it('手写偏好与学生快捷按钮双窗口并发编辑触发 409 时保留本地草稿，重载后可继续保存', async () => {
    const profiles: InkProfile[] = [];
    let quickButtonsState: StudentQuickButtonsData = { buttons: DEFAULT_QUICK_BUTTONS.map((btn) => ({ ...btn })), updatedAt: '2026-12-04T00:00:00.000Z' };
    let quickRev = 1;

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = init?.method ?? 'GET';
      if (url.pathname === '/api/teacher/me') return okJson({ id: adminId, loginName: 'ink_teacher', accountKind: 'class', isAdmin: false, createdAt: nowIso });
      if (url.pathname === '/api/teacher/ink-profiles' && method === 'GET') return okJson({ profiles });
      if (url.pathname === '/api/teacher/ink-profiles' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { name: string; config: InkProfile['config'] };
        const created: InkProfile = { id: '0199eeee-1111-4111-8111-111111111111', name: body.name, revision: 1, config: body.config ?? DEFAULT_INK_PROFILE_CONFIG, updatedAt: nowIso };
        profiles.push(created);
        return okJson(created, 201);
      }
      if (/^\/api\/teacher\/ink-profiles\/[^/]+$/.test(url.pathname) && method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { name: string; revision: number; config: InkProfile['config'] };
        const current = profiles[0];
        if (!current || body.revision !== current.revision) return Response.json({ ok: false, error: 'INK_PROFILE_STALE', message: '配置已在其他页面被修改，请重新载入后再保存' }, { status: 409 });
        profiles[0] = { ...current, name: body.name, config: body.config, revision: current.revision + 1 };
        return okJson(profiles[0]);
      }
      if (url.pathname === '/api/student/ai/quick-buttons' && method === 'GET') return okJson(quickButtonsState);
      if (url.pathname === '/api/student/ai/quick-buttons' && method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { buttons: StudentQuickButtonsData['buttons']; baseUpdatedAt: string };
        if (body.baseUpdatedAt !== quickButtonsState.updatedAt) return Response.json({ ok: false, error: 'AI_SETTINGS_STALE', message: '快捷按钮已在其他页面被修改' }, { status: 409 });
        quickButtonsState = { buttons: body.buttons, updatedAt: `2026-12-04T00:00:0${quickRev++}.000Z` };
        return okJson(quickButtonsState);
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    }));

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const winNew = renderPortalNode('teacher', '/t/ink-feel', <InkFeelPage />);
    const newName = await within(winNew.container).findByLabelText('配置名称');
    fireEvent.change(newName, { target: { value: '浏览器起点笔' } });
    fireEvent.click(within(winNew.container).getByRole('button', { name: '保存为新配置' }));
    expect(await within(winNew.container).findByRole('button', { name: '保存修改' })).toBeVisible();

    const winOld = renderPortalNode('teacher', '/t/ink-feel', <InkFeelPage />);
    const oldName = await within(winOld.container).findByLabelText('配置名称');
    await waitFor(() => expect(oldName).toHaveValue('浏览器起点笔'));

    fireEvent.change(oldName, { target: { value: '旧窗口笔' } });
    fireEvent.change(newName, { target: { value: '新窗口笔' } });
    fireEvent.click(within(winNew.container).getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(profiles[0]?.revision).toBe(2));

    fireEvent.click(within(winOld.container).getByRole('button', { name: '保存修改' }));
    expect(await within(winOld.container).findByRole('alert')).toHaveTextContent('配置已在其他页面被修改');
    expect(oldName).toHaveValue('旧窗口笔');

    fireEvent.click(within(winOld.container).getByRole('button', { name: '重新载入配置' }));
    expect(confirmSpy).toHaveBeenCalled();
    await waitFor(() => expect(oldName).toHaveValue('新窗口笔'));
    fireEvent.change(oldName, { target: { value: '重载后修改笔' } });
    fireEvent.click(within(winOld.container).getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(profiles[0]?.revision).toBe(3));
    expect(profiles[0]?.name).toBe('重载后修改笔');
    winNew.unmount(); winOld.unmount();

    const btnNew = renderPortalNode('student', '/s/settings', <StudentQuickButtonsSection />);
    const btnOld = renderPortalNode('student', '/s/settings', <StudentQuickButtonsSection />);
    const newInput = await within(btnNew.container).findByLabelText('第 1 项按钮名称');
    const oldInput = await within(btnOld.container).findByLabelText('第 1 项按钮名称');

    fireEvent.change(oldInput, { target: { value: '旧窗口草稿' } });
    fireEvent.change(newInput, { target: { value: '新窗口内容' } });
    fireEvent.click(within(btnNew.container).getByRole('button', { name: '保存快捷按钮' }));
    await waitFor(() => expect(quickButtonsState.buttons[0]?.name).toBe('新窗口内容'));

    fireEvent.click(within(btnOld.container).getByRole('button', { name: '保存快捷按钮' }));
    expect(await within(btnOld.container).findByRole('alert')).toHaveTextContent('已在其他页面被修改');
    expect(oldInput).toHaveValue('旧窗口草稿');

    fireEvent.click(within(btnOld.container).getByRole('button', { name: '放弃本地更改并重新加载' }));
    await waitFor(() => expect(oldInput).toHaveValue('新窗口内容'));
    fireEvent.change(oldInput, { target: { value: '重载后修改' } });
    fireEvent.click(within(btnOld.container).getByRole('button', { name: '保存快捷按钮' }));
    await waitFor(() => expect(quickButtonsState.buttons[0]?.name).toBe('重载后修改'));
    btnNew.unmount(); btnOld.unmount();
  });

  it('覆盖教师 AI 策略单选/学生级覆盖以及学生 AI 连接模型下拉探测且不触发多余保存请求', async () => {
    const settingsPayloads: Record<string, unknown>[] = [];
    const overridePayloads: Record<string, unknown>[] = [];
    const studentRequests: Array<{ method: string; path: string }> = [];
    let teacherSettings = { defaultMode: 'open_study' as 'open_study' | 'guided_only' | 'post_submit_only', promptsOpen: null as string | null, promptsGuided: null as string | null, promptsReview: null as string | null, updatedAt: '2026-12-04T01:00:00.000Z' };
    let studentOverride: 'inherit' | 'post_submit_only' = 'inherit';

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = init?.method ?? 'GET';
      if (url.pathname.startsWith('/api/student/ai/connections')) studentRequests.push({ method, path: url.pathname });
      if (url.pathname === '/api/teacher/ai/settings' && method === 'GET') return okJson(teacherSettings);
      if (url.pathname === '/api/teacher/ai/settings' && method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        settingsPayloads.push(body);
        teacherSettings = { ...teacherSettings, ...(typeof body['defaultMode'] === 'string' ? { defaultMode: body['defaultMode'] as typeof teacherSettings.defaultMode } : {}), ...(typeof body['promptsGuided'] === 'string' ? { promptsGuided: body['promptsGuided'] } : {}), updatedAt: `2026-12-04T01:00:0${settingsPayloads.length}.000Z` };
        return okJson(teacherSettings);
      }
      if (url.pathname === '/api/teacher/students') return okJson({ students: [{ id: studentId, displayName: '策略学生', loginName: '策略学生', linkEnabled: true, passwordEnabled: true, hasPassword: true, linkToken: 'tok-ai', note: null, archived: false, createdAt: nowIso }] });
      if (url.pathname === '/api/teacher/courses') return okJson({ courses: [] });
      if (url.pathname === `/api/teacher/students/${studentId}/ai-policy`) {
        if (method === 'PUT') { const body = JSON.parse(String(init?.body)) as { mode: 'inherit' | 'post_submit_only' }; overridePayloads.push(body); studentOverride = body.mode; }
        const resolution = studentOverride === 'post_submit_only' ? { usable: false as const, reason: 'student_closed' as const } : { usable: true as const, mode: teacherSettings.defaultMode, reason: 'teacher_default' as const };
        return okJson({ mode: studentOverride, resolution });
      }
      if (url.pathname === '/api/student/ai/connections' && method === 'GET') return okJson({ connections: [{ id: connectionId, channel: 'inapp', baseUrl: 'https://example.invalid/v1', model: 'original-model', keyFingerprint: 'fp123456', imageCapability: 'unknown', isDefault: true, verifyStatus: 'unverified', verifiedAt: null, createdAt: nowIso, updatedAt: nowIso }] });
      if (url.pathname === `/api/student/ai/connections/${connectionId}/test` && method === 'POST') return okJson({ verifyStatus: 'verified', verifiedAt: nowIso, message: '连接测试成功' });
      if (url.pathname === '/api/student/ai/connections/models' && method === 'POST') return okJson({ models: ['audit-model'], fetchedAt: nowIso });
      if (url.pathname === '/api/student/ai/connections/probe' && method === 'POST') return okJson({ verifyStatus: 'verified', verifiedAt: nowIso, durationMs: 42, message: '已收到 OK' });
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    }));

    const settingsView = renderPortalNode('teacher', '/t/settings?section=ai', <TeacherAiSettingsSection />);
    expect(await screen.findByRole('radio', { name: '开放伴学' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: '仅启发' }));
    const saveSettings = screen.getByRole('button', { name: '保存 AI 设置' });
    fireEvent.click(saveSettings);
    await waitFor(() => expect(settingsPayloads).toHaveLength(1));
    expect(Object.keys(settingsPayloads[0] ?? {}).sort()).toEqual(['baseUpdatedAt', 'defaultMode']);
    await waitFor(() => expect(saveSettings).toBeDisabled());

    fireEvent.click(screen.getByRole('button', { name: '伴学提示词模板' }));
    fireEvent.click(screen.getByRole('button', { name: '模板：仅启发' }));
    fireEvent.change(await screen.findByRole('textbox', { name: '仅启发模板正文' }), { target: { value: '浏览器合成提示' } });
    fireEvent.click(saveSettings);
    await waitFor(() => expect(settingsPayloads).toHaveLength(2));
    expect(Object.keys(settingsPayloads[1] ?? {}).sort()).toEqual(['baseUpdatedAt', 'promptsGuided']);
    settingsView.unmount();

    const studentsView = renderPortalNode('teacher', '/t/students', <StudentsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'AI 伴学策略' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('radio', { name: '完成后可用' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '保存 AI 策略' }));
    expect(await within(dialog).findByText(/作答中不可用（来自学生设置）/)).toBeVisible();
    expect(overridePayloads[0]).toEqual({ mode: 'post_submit_only' });

    fireEvent.click(within(dialog).getByRole('radio', { name: /^继承/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: '保存 AI 策略' }));
    expect(await within(dialog).findByText(/仅启发（跟随你的默认设置）/)).toBeVisible();
    expect(overridePayloads[1]).toEqual({ mode: 'inherit' });
    studentsView.unmount();

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderPortalNode('student', '/s/settings/ai', <Routes><Route path="/s/settings/ai" element={<AiConnectionManager />} /></Routes>);
    fireEvent.click(await screen.findByRole('button', { name: '查看配置' }));
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByText(/连接测试成功/)).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '修改配置' }));
    expect(screen.getByLabelText('API Key')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: '获取模型列表' }));
    await screen.findByText(/已获取 1 个模型/);
    await chooseSelectOption('选择可用模型', 'audit-model');
    fireEvent.click(screen.getByRole('button', { name: '测试当前配置' }));
    expect(await screen.findByText(/测试通过/)).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '取消修改' }));
    fireEvent.click(await screen.findByRole('button', { name: '查看配置' }));
    expect(screen.getAllByText('original-model')[0]).toBeVisible();

    const root = '/api/student/ai/connections';
    expect({
      savedTests: studentRequests.filter((r) => r.method === 'POST' && r.path === `${root}/${connectionId}/test`).length,
      modelLists: studentRequests.filter((r) => r.method === 'POST' && r.path === `${root}/models`).length,
      draftTests: studentRequests.filter((r) => r.method === 'POST' && r.path === `${root}/probe`).length,
      saves: studentRequests.filter((r) => (r.path.startsWith(root) && (r.method === 'PATCH' || r.method === 'DELETE')) || (r.path === root && r.method === 'POST')).length,
    }).toEqual({ savedTests: 1, modelLists: 1, draftTests: 1, saves: 0 });
  });

  it('导入内容页通过真实 fetchSpecFile 拉取规范写入剪贴板，并准确提示 503/空响应/HTML 格式错误后重试恢复', async () => {
    const documents = { 'rules.md': '# 内容 DSL v2 规范\n\n规范正文。', 'example.md': '# 完整样例\n\n样例正文。', 'prompt.md': '# 出题提示词模板\n\n模板正文。' } as const;
    const specCalls: string[] = [];
    let promptOverride: (() => Response) | null = null;
    let lastClipboard = '';
    const writeText = vi.fn(async (text: string) => { lastClipboard = text; });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true, writable: true });

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/teacher/library/folders') return okJson({ folders: [] });
      if (url.pathname === '/api/teacher/courses') return okJson({ courses: [] });
      if (url.pathname.startsWith('/api/public/spec/')) {
        expect(init?.method ?? 'GET').toBe('GET');
        expect(new Headers(init?.headers).has('authorization')).toBe(false);
        const file = decodeURIComponent(url.pathname.slice('/api/public/spec/'.length)) as keyof typeof documents;
        specCalls.push(file);
        if (file === 'prompt.md' && promptOverride !== null) return promptOverride();
        return new Response(documents[file], { status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' } });
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    }));

    const first = renderPortalNode('teacher', '/t/import', <ImportPage />);
    fireEvent.click(await screen.findByRole('button', { name: /AI 出题助手/ }));
    const panel = screen.getByRole('region', { name: 'AI 出题助手' });
    const copyBtn = await within(panel).findByRole('button', { name: '一键复制给 AI' });
    await waitFor(() => expect(copyBtn).toBeEnabled());
    expect([...specCalls].sort()).toEqual(['example.md', 'prompt.md', 'rules.md']);

    fireEvent.click(within(panel).getByRole('button', { name: '讲义' }));
    fireEvent.change(within(panel).getByLabelText('主题 / 考点（可选）'), { target: { value: '数据与方程' } });
    fireEvent.click(copyBtn);
    await waitFor(() => expect(within(panel).getByRole('status')).toHaveTextContent('已复制'));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(lastClipboard).toContain(['## DSL 规范', documents['rules.md'], '## 完整样例', documents['example.md'], '## 出题提示词模板', documents['prompt.md']].join('\n\n'));
    expect(lastClipboard).toContain('数据与方程');
    expect(lastClipboard).toContain('## 输出要求');
    const savedClipboard = lastClipboard;
    first.unmount();

    const failures: ReadonlyArray<readonly [() => Response, string]> = [
      [() => new Response('unavailable', { status: 503, headers: { 'content-type': 'text/plain' } }), 'HTTP 503'],
      [() => new Response(' \n\t', { status: 200, headers: { 'content-type': 'text/markdown' } }), '响应为空'],
      [() => new Response('<h1>Wrong body</h1>', { status: 200, headers: { 'content-type': 'text/html' } }), '响应格式无效'],
    ];
    for (const [index, [makeFail, expectedAlert]] of failures.entries()) {
      promptOverride = makeFail;
      const mounted = renderPortalNode('teacher', '/t/import', <ImportPage />);
      fireEvent.click(await screen.findByRole('button', { name: /AI 出题助手/ }));
      const failPanel = screen.getByRole('region', { name: 'AI 出题助手' });
      expect(await within(failPanel).findByRole('alert')).toHaveTextContent(expectedAlert);
      expect(within(failPanel).getByRole('button', { name: '一键复制给 AI' })).toBeDisabled();
      expect(lastClipboard).toBe(savedClipboard);
      if (index === failures.length - 1) {
        promptOverride = null;
        fireEvent.click(within(failPanel).getByRole('button', { name: '重试' }));
        await waitFor(() => expect(within(failPanel).queryByRole('alert')).toBeNull());
        fireEvent.click(within(failPanel).getByRole('button', { name: '讲义' }));
        fireEvent.change(within(failPanel).getByLabelText('主题 / 考点（可选）'), { target: { value: '数据与方程' } });
        const recoveredCopy = within(failPanel).getByRole('button', { name: '一键复制给 AI' });
        await waitFor(() => expect(recoveredCopy).toBeEnabled());
        fireEvent.click(recoveredCopy);
        await waitFor(() => expect(within(failPanel).getByRole('status')).toHaveTextContent('已复制'));
        expect(lastClipboard).toBe(savedClipboard);
      }
      mounted.unmount();
    }
  });
});
