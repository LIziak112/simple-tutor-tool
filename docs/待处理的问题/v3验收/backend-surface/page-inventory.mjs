import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

// 静态反查：只跟随仓内源码的值导入，不执行页面、客户端或网络请求。
const root = 'apps/web/src/', clients = root + 'portals/clients/', sdk = 'packages/ownclass-web-sdk/src/';
const modules = new Map(), callsites = new Map(), methods = new Map(), direct = [], pages = new Set();
function resolve(from, spec) {
  const raw = spec.startsWith('@/') ? root + spec.slice(2) : spec.startsWith('.') ? path.posix.join(path.posix.dirname(from), spec) : spec === '@ownclass/web-sdk' ? sdk + 'index' : null;
  if (!raw || !(raw.startsWith(root) || raw.startsWith(sdk)) || /\/pages\/dev\//.test(raw)) return;
  const stem = raw.replace(/\.js$/, '');
  return [stem + '.ts', stem + '.tsx', stem + '/index.ts', stem + '/index.tsx'].find(x => fs.existsSync(x));
}
function walk(node, fn) { fn(node); ts.forEachChild(node, n => walk(n, fn)); }
function load(file) {
  if (!file || modules.has(file)) return;
  const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true); modules.set(file, sf);
  walk(sf, n => {
    let spec;
    if (ts.isImportDeclaration(n) && !n.importClause?.isTypeOnly || ts.isExportDeclaration(n) && !n.isTypeOnly) spec = n.moduleSpecifier;
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) spec = n.arguments[0];
    if (spec && ts.isStringLiteral(spec)) load(resolve(file, spec.text));
  });
}
load(root + 'main.tsx');
function outerName(n) { for (let p = n.parent; p; p = p.parent) if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isPropertyAssignment(p) || ts.isVariableDeclaration(p) && (ts.isArrowFunction(p.initializer ?? p.name) || ts.isFunctionExpression(p.initializer ?? p.name))) && p.name) return p.name.getText(); return '模块'; }
function isUse(n) { const p=n.parent; return (ts.isCallExpression(p) && p.expression === n) || ts.isPropertyAccessExpression(p) && p.name === n || ts.isBindingElement(p) || ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p) && p.initializer === n || ts.isCallExpression(p) && p.arguments.includes(n); }
for (const [file,sf] of modules) {
  const at = n => file + ':' + (sf.getLineAndCharacterOfPosition(n.getStart()).line + 1);
  const client = file.startsWith(clients), ui = !client && (file.startsWith(root+'pages/') || file.startsWith(root+'features/') && !file.includes('/features/runtime/') || file.startsWith(root+'kernel/') || file.startsWith(root+'components/') || file.startsWith(root+'portals/personal/'));
  if (file.startsWith(root + 'pages/') && file.endsWith('Page.tsx') || file.startsWith(root + 'kernel/') && /Page(s)?\.tsx$/.test(file)) pages.add(file);
  walk(sf, n => {
    if (ui && ts.isIdentifier(n) && isUse(n)) { const key=n.text; if (!callsites.has(key)) callsites.set(key,new Set()); callsites.get(key).add(at(n)); }
    if (!ts.isStringLiteral(n) && !ts.isNoSubstitutionTemplateLiteral(n) && !ts.isTemplateExpression(n)) return;
    const text = ts.isTemplateExpression(n) ? n.head.text + n.templateSpans.map(s => ':param' + s.literal.text).join('') : n.text;
    if (!text.startsWith('/api/') && !text.startsWith('/mcp')) return;
    if (client) { const name=outerName(n), key=file+'|'+name, row=methods.get(key) ?? {client:file, name, endpoints:[]}; row.endpoints.push({path:text.split('?')[0],at:at(n)}); methods.set(key,row); }
    else if (ui || file.startsWith(sdk) || file.startsWith(root + 'lib/')) direct.push({at:at(n),path:text.split('?')[0]});
  });
}
const portsDir = root + 'features/runtime/ports/', portRows=[];
for (const entry of fs.readdirSync(portsDir).filter(x=>x.endsWith('.ts')).sort()) {
  const sf=ts.createSourceFile(entry,fs.readFileSync(portsDir+entry,'utf8'),ts.ScriptTarget.Latest,true);
  for (const declaration of sf.statements) if (ts.isInterfaceDeclaration(declaration) && declaration.name.text.endsWith('Ports')) {
    for (const member of declaration.members) if (member.name) {
      const name=member.name.getText(sf), literal=[...methods.values()].filter(r=>r.name===name);
      portRows.push({port:declaration.name.text,name,declaration:portsDir+entry+':'+(sf.getLineAndCharacterOfPosition(member.getStart(sf)).line+1),consumer:[...(callsites.get(name)??[])].sort()[0]??null,endpoints:literal.flatMap(r=>r.endpoints)});
    }
  }
}
const inventory={pages:[...pages].sort(),ports:portRows,direct:direct.sort((a,b)=>a.at.localeCompare(b.at,'en'))};
if (!process.argv.includes('--markdown')) console.log(JSON.stringify(inventory,null,2));
else {
  const short=s=>s.replace(root,'').replace(sdk,'SDK/');
  console.log('# 页面和客户端反查（固定源码）\n\n从 `apps/web/src/main.tsx` 包括懒加载、个人门户、内核页等值导入反查；去掉 dev 示例。不渲染浏览器。表中的调用点是可达模块里同名方法的一处使用，非实际点击或执行证明；未定位不等于死代码。绑定、委托、拼接路径或 SDK 请求由调用方与对应测试核实；不根据路径字符串推断方法、权限、成功或缺陷。组件库/业务模块的装配可使尚未触发的动作一并可达。正式判定及现场对照见分组验收和运行观测。\n');
  console.log(`纳入 ${inventory.pages.length} 个页面候选模块、${portRows.length} 个接口成员（包括本地助手）、${direct.length} 处客户端目录外的路径字面量。下列文件定位相对于 \`apps/web/src\`，SDK 相对于 \`packages/ownclass-web-sdk/src\`。\n\n## 门户与直接依赖的页面模块\n`+inventory.pages.map(x=>'- `'+short(x)+'`').join('\n'));
  console.log('\n## 端口逐项回查\n\n|端口 · 方法|页面/组件线索|客户端字面量（无则查声明及委托）|\n|---|---|---|');
  for(const r of portRows) console.log(`|${r.port} · \`${r.name}\`|${r.consumer?'`'+short(r.consumer)+'`':'未定位同名使用'}|${r.endpoints.length?r.endpoints.map(x=>'`'+x.path+'`').join('、'):'`'+short(r.declaration)+'`'}|`);
  console.log('\n## 页面、SDK 与适配器直接使用的路径\n\n下列含前缀和模板片段，不单独当作注册路由。\n\n|位置|字面量|\n|---|---|');
  for(const r of inventory.direct) console.log(`|\`${short(r.at)}\`|\`${r.path}\`|`);
}
