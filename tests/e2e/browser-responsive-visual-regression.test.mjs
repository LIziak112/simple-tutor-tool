import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createV3TestServer } from '../harness/in-process-v3-server.mjs';

function cookiePair(res) {
  const raw = res.headers.get('set-cookie');
  assert.ok(raw, 'Expected Set-Cookie header');
  return raw.split(';')[0];
}

test(
  'Chromium 4-viewport responsive visual regression: compact tablet rail, 44px coarse touch targets, 3-card shelf caps, single-line subject badges, and dark paper-surface lock',
  { timeout: 120_000 },
  async (t) => {
    const webRoot = path.resolve('apps/web/dist');
    assert.ok(
      fs.existsSync(path.join(webRoot, 'index.html')),
      'Expected built apps/web/dist/index.html before running browser responsive suite',
    );

    const srv = createV3TestServer({
      prefix: 'ownclass-responsive-e2e-',
      listen: true,
      webRoot,
    });
    t.after(async () => {
      await srv.stop();
    });
    await srv.restart();

    const origin = srv.origin();
    const setupRes = await fetch(`${origin}/api/public/teacher/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'resp_teacher', password: 'Password123!' }),
    });
    assert.equal(setupRes.status, 201);
    const teacherCookie = cookiePair(setupRes);

    const stuRes = await fetch(`${origin}/api/teacher/students`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: teacherCookie,
        'x-portal': 'teacher',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ displayName: '视口回归同学' }),
    });
    assert.equal(stuRes.status, 201);
    const stuData = (await stuRes.json()).data;

    const sixCourses = [
      { title: '高三数学一轮复习', description: '函数与导数核心专题' },
      { title: '高三物理电磁学', description: '带电粒子在复合场中的运动' },
      { title: '有机化学推断专项', description: '官能团转化与同分异构体' },
      { title: '高考英语阅读精讲', description: '长难句结构与七选五逻辑' },
      { title: '生物遗传规律强化', description: '伴性遗传与自由组合定律' },
      { title: '中国近代史核心脉络', description: '史料实证与时空观念' },
    ];

    for (const c of sixCourses) {
      const cRes = await fetch(`${origin}/api/teacher/courses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: teacherCookie,
          'x-portal': 'teacher',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify(c),
      });
      assert.equal(cRes.status, 201);
      const courseId = (await cRes.json()).data.id;

      const mRes = await fetch(`${origin}/api/teacher/courses/${courseId}/members`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: teacherCookie,
          'x-portal': 'teacher',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ studentIds: [stuData.student.id] }),
      });
      assert.equal(mRes.status, 200);
    }

    const stuLogin = await fetch(`${origin}/api/public/s/${encodeURIComponent(stuData.linkToken)}`);
    assert.equal(stuLogin.status, 200);
    const studentCookie = cookiePair(stuLogin);

    const python = process.platform === 'win32' ? 'py.exe' : 'python3';
    const screenshotDir = process.env.OWNCLASS_RESPONSIVE_SCREENSHOT_DIR || '';
    const pyRun = await new Promise((resolve, reject) => {
      const child = spawn(python, ['tests/e2e/responsive-visual-regression-browser.py'], {
        cwd: process.cwd(),
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
      child.stdin.end(
        JSON.stringify({
          origin,
          teacherLoginName: 'resp_teacher',
          teacherPassword: 'Password123!',
          studentLinkToken: stuData.linkToken,
          ...(screenshotDir ? { screenshotDir } : {}),
        }),
      );
    });

    assert.equal(
      pyRun.status,
      0,
      `Chromium responsive verifier failed (exit=${pyRun.status}):\nSTDOUT:\n${pyRun.stdout}\nSTDERR:\n${pyRun.stderr}`,
    );
    const parsed = JSON.parse(pyRun.stdout.trim().split(/\r?\n/).pop());
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.summary, {
      phone_390x844: 'ok',
      ipad_portrait_820x1180: 'ok',
      ipad_landscape_1180x820: 'ok',
      desktop_1440x900: 'ok',
    });
  },
);
