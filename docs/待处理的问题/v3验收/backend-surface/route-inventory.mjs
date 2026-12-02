import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isolated } from './fixture.mjs';

const dirs=process.argv.slice(2); assert.equal(dirs.length,3,'依次给 Node、Vitest、业务探针三份本地模板记录目录');
const routes=await isolated(async f=>f.routes()), registered=new Set(routes), observed=new Map();
for(const dir of dirs) for(const file of fs.readdirSync(dir).filter(name=>name.endsWith('.json'))) {
  const {suite,hits}=JSON.parse(fs.readFileSync(path.join(dir,file),'utf8')); assert(/^(probe\.mjs|[\w-]+\.test\.(mjs|ts))$/.test(suite));
  for (const [route,codes] of Object.entries(hits)) if (registered.has(route)) {
    const row=observed.get(route) ?? {suites:new Set(),codes:new Set()}; row.suites.add(suite); for(const code of codes){assert([2,3,4,5].includes(code));row.codes.add(code);} observed.set(route,row);
  }
}
function domain(route) {
  const rules=[[/\/mcp|api-token/,'MCP / 能力发现'],[/\/admin\//,'平台管理'],[/backup|restore.*backup|\/health/,'运维'],[/\/v3\/(authority|outbox|cognitive)/,'运行时 / 恢复与认知'],[/\/kernel\/|annotations/,'工作台 SDK / 材料'],[/devices|ink-profiles|settings\//,'账号设置 / 设备'],[/^\w+ \/api\/(public|auth)|\/me$|logout/,'公开入口 / 身份'],[/\/ai\/|\/ai$/,'AI 管理 / 任务'],[/memos|learning-context|notebook|wrong-/,'随笔 / 学习记录'],[/analytics|question-review|attempts|pending-marks|\/records$|\/reports|export\/csv/,'教师与学生读模型'],[/assignments/,'作业'],[/courses|course-items/,'课程目录与学习'],[/lesson|student\/lectures|events\/deliver/,'讲义与讲练'],[/students/,'师生名册'],[/library|teacher\/content|units|import|shared|attachments|blobs|media|export/,'资源与交付']];
  return rules.find(([re])=>re.test(route))?.[1] ?? '宿主接口';
}
const counted=routes.filter(x=>observed.has(x)).length, with2=routes.filter(x=>observed.get(x)?.codes.has(2)).length;
console.log(`# 服务端注册入口逐项观察\n\n基线：\`c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8\`。${routes.length} 个去重的方法 + 模板；${counted} 个实际进入过，${with2} 个至少观察到一次 2xx。只统计注册集合交集；排除全局中间件及测试自行添加的入口。Hono 从 \`matchedRoutes[routeIndex]\` 取得真正处理请求的模板，不把最后一个候选匹配当作命中。\n\n本表只回答“哪一批在这里收到过什么类别的响应”。同一测试文件可能只为造数据而调用该接口；测试文件整体失败也不把它的请求升级为通过。\`probe\` 内的独立业务断言与对照见基线 JSON；4xx 不是成功履约，2xx 不是验收通过。设备操作仅覆盖本人管理回执，不能证明会话失效。\n\n|入口|业务域|实得 HTTP 大类|出现位置（文件名省略 .test 后缀）|\n|---|---|---|---|`);
for(const route of routes) { const row=observed.get(route); console.log(`|\`${route}\`|${domain(route)}|${row?[...row.codes].sort().map(x=>x+'xx').join('/'):'未观察'}|${row?[...row.suites].sort().map(s=>s.replace(/(\.test)?\.(mjs|ts)$/,'')).join('、'):'—'}|`); }
