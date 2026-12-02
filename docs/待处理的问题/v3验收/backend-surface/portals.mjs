import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { libraryUnitListSchema, libraryLectureListSchema, questionDetailSchema, questionUpdateDataSchema, lectureDetailSchema, lectureUpdateDataSchema, personalSessionDataSchema, studentUnitLandingDataSchema, attemptDetailDataSchema, aiConnectionModelsRequestSchema, aiConnectionModelsDataSchema, aiConnectionProbeRequestSchema, aiConnectionProbeDataSchema } from '@tutor/contract';
import { isolated, lectureMarkdown, unitMarkdown, check } from './fixture.mjs';

async function decoded(r, schema, verify = () => true) {
  if (!r.ok || !r.headers.get('content-type')?.includes('application/json')) return false;
  const d = schema.safeParse((await r.json()).data); return d.success && verify(d.data);
}

export function authoring() { return isolated(async ({ t, raw }) => {
  const results = [], status = {};
  const unit = (await t('/api/teacher/import/commit', 'POST', { markdown: unitMarkdown('edit_fixture', '编辑用单元', ['甲题', '乙题']) })).unitId;
  const lecture = (await t('/api/teacher/import/commit', 'POST', { markdown: lectureMarkdown('编辑用讲义') })).lectures[0].id;
  const list = async () => libraryUnitListSchema.parse(await t('/api/teacher/library/units')).units.find(x => x.id === unit);
  const initial = await list(); assert.equal(initial.questionCount, 2); assert.equal(initial.questions.length, 2);
  assert(libraryLectureListSchema.parse(await t('/api/teacher/library/lectures')).lectures.some(x => x.id === lecture));
  const [a,b] = initial.questions.map(q => q.id), qroot = '/api/teacher/questions/' + a, lroot = '/api/teacher/lectures/' + lecture;
  const get = async (key, route, method = 'GET', body) => { const r = await raw('teacher', route, method, body); status[key] = r.status; return r; };
  const spec = [];
  for (const file of ['rules.md','example.md','prompt.md']) { const r = await raw('public','/api/public/spec/' + file); status[file] = r.status; spec.push(r.ok && r.headers.get('content-type')?.includes('text/markdown') === true && (await r.text()).trim().length > 0); }
  results.push(check('author-spec-docs', [true,true,true], spec));
  const qr = await decoded(await get('questionRead',qroot),questionDetailSchema,d=>d.sourceMd.includes('甲题') && d.id===a);
  const marked = `::::question{id=${a} type=choice difficulty=2}\n甲题修订\n- [x] 甲\n- [ ] 乙\n::::`;
  const qw = await decoded(await get('questionWrite',qroot,'PUT',{sourceMd:marked}),questionUpdateDataSchema,d=>d.id===a && d.version>initial.questions[0].version);
  const qread = await decoded(await get('questionAgain',qroot),questionDetailSchema,d=>d.sourceMd.includes('甲题修订') && d.id===a);
  results.push(check('author-question-edit',[true,true,true],[qr,qw,qread]));
  const reorder = await get('questionOrder','/api/teacher/reorder','POST',{kind:'question',ids:[b,a]});
  results.push(check('author-question-order',[true,true],[reorder.ok,(await list()).questions[0].id===b]));
  const lr = await decoded(await get('lectureRead',lroot),lectureDetailSchema,d=>d.markdown.includes('编辑用讲义'));
  const lw = await decoded(await get('lectureWrite',lroot,'PUT',{markdown:lectureMarkdown('修订后讲义')}),lectureUpdateDataSchema,d=>d.title==='修订后讲义' && d.id===lecture);
  const lread = await decoded(await get('lectureAgain',lroot),lectureDetailSchema,d=>d.markdown.includes('修订后讲义'));
  results.push(check('author-lecture-edit',[true,true,true],[lr,lw,lread]));
  const packs = [];
  for (const [kind,id] of [['units',unit],['lectures',lecture]]) { const r = await get(kind+'Pack',`/api/teacher/${kind}/${id}/export-pack.zip`); const buf = new Uint8Array(await r.arrayBuffer()); packs.push(r.ok && buf[0]===0x50 && buf[1]===0x4b); }
  results.push(check('resource-pack-export',[true,true],packs));
  const deleted = await get('questionDelete',qroot,'DELETE'); results.push(check('author-question-delete',[true,true],[deleted.ok,!(await list()).questions.some(q=>q.id===a)]));
  const active = async () => (await t('/api/teacher/library/lectures')).lectures.some(l=>l.id===lecture);
  const ld = await get('lectureDelete',lroot,'DELETE'); const hidden = !(await active());
  // 尚未软删时，不拿活动讲义冒充回收站项目做恢复或永久删除。
  let restored = false; if (ld.ok && hidden) { const r = await get('lectureRestore',lroot+'/restore','POST'); restored = r.ok && await active(); }
  results.push(check('lecture-trash-roundtrip',[true,true,true],[ld.ok,hidden,restored]));
  return { controls:{unitQuestions:2,lectureInLibrary:true}, status, results };
}); }

export function personal() { return isolated(async ({ t, raw, stable }) => {
  const invite = randomUUID(); await t('/api/admin/settings','PATCH',{personalInviteCode:invite});
  const login = {loginName:'personal_learning_fixture',password:randomUUID()};
  const rr = await raw('public','/api/public/personal/register','POST',{...login,inviteCode:invite}); assert.equal(rr.status,201);
  const pair = personalSessionDataSchema.parse((await rr.json()).data);
  const signedIn = await raw('public','/api/public/personal/login','POST',login); assert(signedIn.ok); assert.deepEqual(personalSessionDataSchema.parse((await signedIn.json()).data),pair);
  const headers = {cookie:signedIn.headers.getSetCookie().map(v=>v.split(';')[0]).join('; ')};
  const request = (role,route,method,body) => raw(role,route,method,body,headers);
  const data = async (role,route,method,body) => { const r = await request(role,route,method,body); assert(r.ok,`个人空间前置失败 ${method ?? 'GET'} ${r.status}`); const j = await r.json(); assert.equal(j.ok,true); return Object.hasOwn(j,'data') ? j.data : j.value; };
  const unit = (await data('teacher','/api/teacher/import/commit','POST',{markdown:unitMarkdown('personal_unit','练习',['本人题目'])})).unitId;
  const course = await data('teacher','/api/teacher/courses','POST',{name:'本人的课程'}), cr='/api/teacher/courses/'+course.id;
  await data('teacher',cr+'/members','POST',{studentIds:[pair.student.id]}); await data('teacher',cr+'/items','POST',{items:[{kind:'unit',refId:unit}],visible:true});
  const path = `/api/student/courses/${course.id}/units/${unit}`;
  assert((await data('student','/api/student/courses/'+course.id)).items.some(x=>x.refId===unit));
  const landing = await request('student',path), parsedLanding = await decoded(landing,studentUnitLandingDataSchema,d=>d.unitId===unit);
  const run = await data('student',path+'/attempt','POST',{}); assert(run.runId);
  const nodes = (await data('student',`/api/kernel/runs/${run.runId}/bootstrap`)).spec.nodes; assert.equal(nodes.length,1); const n=nodes[0];
  await data('student',`/api/kernel/runs/${run.runId}/commands`,'POST',{kind:'submit_delivery',operationId:randomUUID(),runId:run.runId,nodeId:n.nodeId,attemptIntent:{mode:'start_new',expectedAttemptCount:0},entries:[{slotId:n.slots[0].slotId,payload:{kind:'scalar',value:'A'}}]});
  await data('student',path+'/submit','POST',{runId:run.runId});
  const record = await stable(async ()=>(await data('student','/api/student/records')).records.find(x=>x.runId===run.runId)); assert(record.submittedAt);
  const context = await data('student',`/api/student/attempts/${record.attemptId}/context`); assert.equal(context.runId,run.runId);
  const detail = await request('student','/api/student/attempts/'+record.attemptId); const detailOk = await decoded(detail,attemptDetailDataSchema,d=>d.attempt.id===record.attemptId);
  const logout = await request('student','/api/public/personal/logout','POST',{role:'student'}); assert.equal((await logout.json()).data.paired,true);
  return { controls:{pair:true,visibleUnit:true,kernelQuestionCount:1,submittedRecord:true,contextMatches:true,logoutAlias:true}, status:{landing:landing.status,record:detail.status}, results:[check('personal-learning-consumers',[true,true],[parsedLanding,detailOk])] };
}); }

export function diagnostics() { return isolated(async ({ s, raw }) => {
  const root='/api/student/ai/connections', baseUrl='https://example.invalid/v1', model='audit-model';
  const current=await s(root,'POST',{channel:'inapp',baseUrl,model,apiKey:randomUUID()}); const input={baseUrl,connectionId:current.connection.id};
  const old=globalThis.fetch; let models,probe;
  try {
    // 只提供内存里的供应商替身；绝不访问 DNS、网络或真实模型。
    globalThis.fetch=async input=>{const url=typeof input==='string'? input:input instanceof URL? input.href:input.url; return Response.json(url.endsWith('/models')?{data:[{id:model}]}:{choices:[{message:{role:'assistant',content:'收到'}}]});};
    models=await raw('student',root+'/models','POST',aiConnectionModelsRequestSchema.parse(input));
    probe=await raw('student',root+'/probe','POST',aiConnectionProbeRequestSchema.parse({...input,model}));
  } finally { globalThis.fetch=old; }
  const listOk=await decoded(models,aiConnectionModelsDataSchema,d=>d.models.includes(model));
  const probeOk=await decoded(probe,aiConnectionProbeDataSchema,d=>d.verifyStatus==='verified');
  return { controls:{savedConnection:true,offlineOnly:true},status:{models:models.status,probe:probe.status},results:[check('ai-draft-diagnostics',[true,true],[listOk,probeOk])] };
}); }
