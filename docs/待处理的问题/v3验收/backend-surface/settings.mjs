import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { adminSettingsDataSchema, adminTeacherCreateDataSchema, adminTeacherListDataSchema, adminTeacherSummarySchema, adminTeacherResetPasswordDataSchema, personalSessionDataSchema, deviceListDataSchema, deviceSchema, DEVICE_ID_HEADER, DEVICE_INFO_HEADER, inkProfileSchema, inkProfileListSchema, teacherPracticeFeedbackSettingsSchema, capabilityProfileSchema, aiConnectionCreateDataSchema, aiConnectionListDataSchema, aiConnectionTestDataSchema } from '@tutor/contract';
import { isolated, check } from './fixture.mjs';

async function response(r, schema, verify = () => true) {
  const envelope = r.headers.get('content-type')?.includes('application/json') ? await r.json() : null;
  const parsed = schema.safeParse(envelope?.data);
  return { status: r.status, valid: r.ok && envelope?.ok === true && parsed.success && verify(parsed.data) };
}

export function settings() { return isolated(async ({ t, s, raw, stable }) => {
  const results = [];
  const feedback = '/api/teacher/settings/practice-feedback';
  const policy = { practiceFeedbackPolicy: 'after_attempt', studentSelfReviewEnabled: true };
  const saved = teacherPracticeFeedbackSettingsSchema.parse(await t(feedback, 'PUT', policy));
  assert.deepEqual(saved, policy); assert.deepEqual(await stable(async () => teacherPracticeFeedbackSettingsSchema.parse(await t(feedback))), policy);
  const capPath = '/api/teacher/settings/capability-profile';
  const cap = capabilityProfileSchema.parse({ enabledCapabilities: ['ink'] });
  await t(capPath, 'PUT', cap); assert.deepEqual(await stable(async () => capabilityProfileSchema.parse(await t(capPath))), cap);
  const deviceCounts = [];
  for (const [role, request] of [['teacher', t], ['student', s]]) {
    const root = `/api/${role}/ink-profiles`, devices = `/api/${role}/devices`;
    const p = inkProfileSchema.parse(await request(root, 'POST', { name: '钢笔', config: {} }));
    const second = inkProfileSchema.parse(await request(`${root}/${p.id}`, 'PUT', { name: '新笔', config: p.config, revision: p.revision }));
    assert.equal(second.revision, p.revision + 1);
    const stale = await raw(role, `${root}/${p.id}`, 'PUT', { name: '旧窗口', config: p.config, revision: p.revision });
    const final = await stable(async () => { const prof = inkProfileListSchema.parse(await request(root)).profiles.find(x => x.id === p.id); assert(prof); return [prof.name, prof.revision]; });
    results.push(check(`${role}-ink-revision`, [409, '新笔', second.revision], [stale.status, ...final]));
    await request(`${root}/${p.id}`, 'DELETE'); assert.equal(inkProfileListSchema.parse(await request(root)).profiles.length, 0);
    const ids = [randomUUID(), randomUUID()];
    for (const id of ids) await request(devices + '/register', 'POST', {}, { [DEVICE_ID_HEADER]: id, [DEVICE_INFO_HEADER]: JSON.stringify({ deviceId: id, type: 'tablet', browser: 'test' }) });
    const display = deviceSchema.parse(await request(`${devices}/${ids[1]}`, 'PATCH', { name: '书桌' })); assert.equal(display.displayName, '书桌');
    await request(`${devices}/${ids[0]}/merge`, 'POST', { targetDeviceId: ids[1], intent: { sourceDeviceId: ids[0], targetDeviceId: ids[1], allowActiveSource: true } });
    const rows = await stable(async () => deviceListDataSchema.parse(await request(devices)).devices.map(d => d.displayName)); assert.deepEqual(rows, ['书桌']); deviceCounts.push(rows.length);
  }
  const admin = '/api/admin/teachers';
  const list = async (status = 'all') => adminTeacherListDataSchema.parse(await t(`${admin}?status=${status}`)).teachers;
  assert.equal((await list()).length, 1);
  const generated = await response(await raw('teacher', admin, 'POST', { loginName: 'surface_generated' }), adminTeacherCreateDataSchema);
  const self = await response(await raw('teacher', admin, 'POST', { loginName: 'surface_managed', password: randomUUID() }), adminTeacherCreateDataSchema);
  const target = (await list()).find(x => x.loginName === 'surface_managed'); assert(target); assert(!target.isAdmin);
  const byId = `${admin}/${target.id}`;
  const disable = await response(await raw('teacher', byId + '/disable', 'POST'), adminTeacherSummarySchema);
  assert((await list('disabled')).some(x => x.id === target.id));
  const enable = await response(await raw('teacher', byId + '/enable', 'POST'), adminTeacherSummarySchema);
  assert((await list('active')).some(x => x.id === target.id));
  const renamed = await response(await raw('teacher', byId, 'PATCH', { loginName: 'surface_renamed' }), adminTeacherSummarySchema);
  const reset = await response(await raw('teacher', byId + '/reset-password', 'POST', { password: randomUUID() }), adminTeacherResetPasswordDataSchema);
  results.push(check('admin-create', [true, true], [generated.valid, self.valid]), check('admin-state-receipts', [true, true], [disable.valid, enable.valid]), check('admin-account-actions', [true, true], [renamed.valid, reset.valid]));
  const invite = randomUUID(); const knobs = '/api/admin/settings';
  adminSettingsDataSchema.parse(await t(knobs, 'PATCH', { personalInviteCode: invite }));
  assert.equal((await stable(async () => adminSettingsDataSchema.parse(await t(knobs)).personalInviteCode === invite)), true);
  const personal = await raw('public', '/api/public/personal/register', 'POST', { loginName: 'surface_personal', password: randomUUID(), inviteCode: invite }); assert.equal(personal.status, 201);
  const pair = personalSessionDataSchema.parse((await personal.json()).data);
  const jar = personal.headers.getSetCookie().map(x => x.split(';')[0]).join('; ');
  const p = (url, method, body, extras) => raw('student', url, method, body, { cookie: jar, ...extras });
  for (const role of ['teacher', 'student']) {
    const r = await p('/api/public/personal/session/check', 'POST', { role }); assert.deepEqual(personalSessionDataSchema.parse((await r.json()).data), pair);
  }
  const rpc = async (endpoint, token, method, params) => {
    const res = await raw('public', endpoint, 'POST', { jsonrpc: '2.0', id: 1, method, params }, { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream' });
    assert(res.ok); const text = await res.text(); const data = res.headers.get('content-type')?.includes('text/event-stream') ? text.split('\n').find(line => line.startsWith('data: ')).slice(6) : text;
    const obj = JSON.parse(data); assert(!obj.error && obj.result && !obj.result.isError); return obj.result;
  };
  const personalConn = await p('/api/student/ai/connections', 'POST', { channel: 'mcp' }); assert(personalConn.ok);
  const roles = [['teacher', '/mcp', (await t('/api/teacher/api-token', 'POST', {})).token], ['student', '/mcp/student', (await s('/api/student/ai/connections', 'POST', { channel: 'mcp' })).credential.token], ['personal', '/mcp/personal', (await personalConn.json()).data.credential.token]];
  const tools = {};
  for (const [role, url, token] of roles) {
    const available = (await rpc(url, token, 'tools/list', {})).tools.map(x => x.name).sort(); assert.equal(new Set(available).size, available.length); assert(available.includes('describe_capabilities'));
    if (role === 'teacher') for (const file of ['rules.md','example.md','prompt.md']) {
      const spec = await rpc(url,token,'tools/call',{name:'get_dsl_spec',arguments:{file}});
      assert.equal(spec.structuredContent.file,file); assert(spec.structuredContent.content.trim().length > 0);
    }
    const desc = await rpc(url, token, 'tools/call', { name: 'describe_capabilities', arguments: {} }); assert.equal(desc.structuredContent.role, role); tools[role] = available;
  }
  const logout = await p('/api/public/personal/session/logout', 'POST', { role: 'student' }); assert.equal((await logout.json()).data.paired, true);
  const scoped = '/api/student/ai/connections';
  const con = aiConnectionCreateDataSchema.parse(await s(scoped, 'POST', { channel: 'inapp', baseUrl: 'https://example.invalid/v1', model: 'audit-model', apiKey: randomUUID() })).connection;
  const present = await stable(async () => aiConnectionListDataSchema.parse(await s(scoped)).connections.some(row => row.id === con.id)); assert(present);
  // 不访问供应商；未来接管路由后，无外网环境的诊断也必须有正式可读结果。
  const previous = globalThis.fetch; let tested;
  try { globalThis.fetch = async () => { throw new TypeError('合成离线环境'); }; tested = await response(await raw('student', `${scoped}/${con.id}/test`, 'POST'), aiConnectionTestDataSchema, d => d.verifyStatus === 'failed'); }
  finally { globalThis.fetch = previous; }
  await s(`${scoped}/${con.id}`, 'DELETE'); assert(!aiConnectionListDataSchema.parse(await s(scoped)).connections.some(row => row.id === con.id));
  results.push(check('ai-connection-test', true, tested.valid));
  return { controls: { feedback: saved, capability: cap, deviceCounts, adminListTracksStatus: true, personalPairedSession: true, connectionCreateReadDelete: true }, results,
    status: { createGenerated: generated.status, createSupplied: self.status, disable: disable.status, enable: enable.status, rename: renamed.status, reset: reset.status, testConnection: tested.status }, tools };
}); }
