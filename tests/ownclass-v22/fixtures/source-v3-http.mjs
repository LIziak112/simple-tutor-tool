import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function sampleMarkdown(path) {
  return readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
}

function portal(srv, role, login) {
  if (login && !login.ok) throw new Error(`旧版 ${role} 登录失败（HTTP ${login.status}）`);
  const cookie = login?.headers.getSetCookie().map(part => part.split(';')[0]).join('; ');
  if (login && !cookie) throw new Error(`旧版 ${role} 未返回会话`);
  const raw = (route, method = 'GET', body) => srv.fetch(route, {
    method,
    headers: { 'x-portal': role, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  async function data(route, method, body) {
    const response = await raw(route, method, body);
    if (!response.ok) throw new Error(`旧版 ${role} ${method ?? 'GET'} ${route.split('?')[0]} 失败（HTTP ${response.status}）`);
    const result = await response.json();
    if (!result.ok) throw new Error(`旧版 ${role} 业务请求失败`);
    return Object.hasOwn(result, 'data') ? result.data : result.value;
  }
  return { data, raw };
}

export async function enroll(srv, teacher, displayName) {
  const created = await teacher.data('/api/teacher/students', 'POST', { displayName });
  const login = await portal(srv, 'public').raw('/api/public/s/' + encodeURIComponent(created.linkToken));
  return { student: portal(srv, 'student', login), studentId: created.student.id };
}

export async function createClassroom(srv, { loginName = 't_lin', setup = true } = {}) {
  const login = await portal(srv, 'public').raw('/api/public/teacher/' + (setup ? 'setup' : 'register'), 'POST', {
    loginName, password: randomUUID(),
  });
  const teacher = portal(srv, 'teacher', login);
  return { teacher, ...await enroll(srv, teacher, '张小明') };
}

export async function createPersonal(srv, admin) {
  const inviteCode = randomUUID().slice(0, 8);
  await admin.data('/api/admin/settings', 'PATCH', { allowRegistration: true, personalInviteCode: inviteCode });
  const registration = await portal(srv, 'public').raw('/api/public/personal/register', 'POST', {
    loginName: 'p_self', password: randomUUID(), inviteCode,
  });
  const teacher = portal(srv, 'teacher', registration);
  const student = portal(srv, 'student', registration);
  const session = portal(srv, 'public', registration);
  const readPair = () => session.data('/api/public/personal/session/check', 'POST', {});
  const { id: studentId } = await student.data('/api/student/me');
  return { teacher, student, studentId, readPair };
}
