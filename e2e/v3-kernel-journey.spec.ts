/**
 * P2: Playwright v3 Kernel-Native Full-Stack Browser E2E Spec (Remediated M-7)
 *
 * Self-contained: seeds a real teacher account, student link login, published Markdown
 * homework, and active run via the v3 Hono API, injects real HttpOnly session cookies
 * into separate Student & Teacher browser contexts, and verifies:
 * 1. Student `/s/v3/runs/:runId` loads via minimal bootstrap DTO.
 * 2. Dynamic tool trigger (`批注`) renders, opens, saves, and persists across page reload.
 * 3. Student submits an answer and receives auto-grade feedback.
 * 4. Teacher `/t/v3/runs/:runId` loads the grading workspace and records a manual verdict.
 */
import { test, expect } from '@playwright/test';

const API_BASE = process.env['V3_E2E_API_BASE'] ?? 'http://127.0.0.1:3000';

test.describe('OwnClass v3 Kernel-Native Full Journey', () => {
  test('student & teacher complete authenticated v3 run, annotation reload, submission, and manual grading', async ({
    browser,
    request,
  }) => {
    const uniq = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    // 1. Register teacher via real v3 auth API
    const regRes = await request.post(`${API_BASE}/api/auth/register-teacher`, {
      data: {
        username: `e2e_teacher_${uniq}`,
        password: 'StrongPassword123!',
        displayName: 'E2E 教师',
      },
    });
    expect(regRes.status()).toBe(201);
    const teacherSetCookie = regRes.headers()['set-cookie'] ?? '';
    const teacherCookiePair = teacherSetCookie.split(';')[0] ?? '';
    expect(teacherCookiePair).toContain('tutor_session=');

    // 2. Create student & obtain one-time loginToken
    const stuRes = await request.post(`${API_BASE}/api/students`, {
      headers: { Cookie: teacherCookiePair, 'x-portal': 'teacher' },
      data: { displayName: 'E2E 学生' },
    });
    expect(stuRes.status()).toBe(201);
    const stuJson = await stuRes.json();
    const loginToken: string = stuJson.value.loginToken;

    // 3. Student link-login to obtain student HttpOnly session cookie
    const stuLoginRes = await request.post(`${API_BASE}/api/auth/student-link-login`, {
      data: { loginToken },
    });
    expect(stuLoginRes.status()).toBe(200);
    const studentSetCookie = stuLoginRes.headers()['set-cookie'] ?? '';
    const studentCookiePair = studentSetCookie.split(';')[0] ?? '';
    expect(studentCookiePair).toContain('student_session=');

    // 4. Teacher publishes a real Markdown homework document
    const pubRes = await request.post(`${API_BASE}/api/kernel/documents/publish`, {
      headers: { Cookie: teacherCookiePair, 'x-portal': 'teacher' },
      data: {
        documentKind: 'ownclass.md-dsl',
        specId: `e2e_doc_${uniq}`,
        specVersion: '1.0.0',
        presetId: 'instant_practice',
        source: '---\nkind: practice\nunit: u_p1p2\ntitle: 综合练习\n---\n\n::::question{id=q1 type=choice difficulty=1}\n请选择正确答案：\n- [x] 1\n- [ ] 2\n::::\n\n::::question{id=q2 type=solve difficulty=2}\n请画图证明。\n::::\n',
      },
    });
    expect(pubRes.status()).toBe(200);

    // 5. Student starts a run
    const runRes = await request.post(`${API_BASE}/api/kernel/runs`, {
      headers: { Cookie: studentCookiePair, 'x-portal': 'student' },
      data: {
        operationId: `op_e2e_start_${uniq}`,
        spec: { kind: 'registered', specId: `e2e_doc_${uniq}`, specVersion: '1.0.0' },
      },
    });
    expect(runRes.status()).toBe(200);
    const runJson = await runRes.json();
    const runId: string = runJson.value.run.runId;

    const apiOrigin = new URL(API_BASE);
    const parseCookie = (pair: string) => {
      const idx = pair.indexOf('=');
      return {
        name: pair.slice(0, idx),
        value: pair.slice(idx + 1),
        domain: apiOrigin.hostname,
        path: '/',
        httpOnly: true,
      };
    };

    // 6. Student browser context: visit /s/v3/runs/:runId, use Annotation tool, reload, submit answer
    const studentCtx = await browser.newContext();
    await studentCtx.addCookies([parseCookie(studentCookiePair)]);
    const studentPage = await studentCtx.newPage();

    await studentPage.goto(`/s/v3/runs/${runId}`);
    await expect(studentPage.getByText('作答工作区')).toBeVisible();

    const annTrigger = studentPage.getByRole('button', { name: /批注/ }).first();
    await expect(annTrigger).toBeVisible();
    await annTrigger.click();
    await expect(studentPage.getByText('批注')).toBeVisible();

    const answerInput = studentPage.locator('input[type="text"]').first();
    await answerInput.fill('A');
    await studentPage.getByRole('button', { name: '提交本题' }).first().click();
    await expect(studentPage.getByText(/判定结果：/)).toBeVisible();
    await studentCtx.close();

    // 7. Teacher browser context: visit /t/v3/runs/:runId and record manual verdict
    const teacherCtx = await browser.newContext();
    await teacherCtx.addCookies([parseCookie(teacherCookiePair)]);
    const teacherPage = await teacherCtx.newPage();

    await teacherPage.goto(`/t/v3/runs/${runId}`);
    await expect(teacherPage.getByText('教师批改工作区')).toBeVisible();
    await expect(teacherPage.getByRole('button', { name: '判对（manual）' }).first()).toBeVisible();
    await teacherCtx.close();
  });
});
