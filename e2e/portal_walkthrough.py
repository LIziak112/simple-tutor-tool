"""Browser walk-through on the isolated QA fixture; persist only synthetic evidence."""
import json,re,secrets,sys,html,base64,os
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright,expect
sys.path.insert(0,str(Path(__file__).resolve().parent))
from portal_acceptance import BASE, MD, browser_for, local_context, request

mode = 'mobile' if os.environ.get('QA_TOUCH') else 'desktop'
OUT=Path('reports/portal-retest') / (mode + ('-production' if BASE.startswith('https:') else '')); OUT.mkdir(parents=True,exist_ok=True)
rows=[]; details=[]; images=[]
def row(role,name,level,info):
    rows.append([role,name,level,info]);print(role,ascii(name),ascii(level),ascii(info)[:310],flush=True)
def snap(pg,name): images.append((name,base64.b64encode(pg.screenshot(type='jpeg',quality=65)).decode()))
def settled(pg): pg.wait_for_load_state('networkidle',timeout=15000)
def go(pg,path): pg.goto(BASE+path,wait_until='domcontentloaded');settled(pg)
def action(role,name,fn):
    try: row(role,name,'操作通过',fn() or '操作及断言完成')
    except Exception as e:row(role,name,'未通过',str(e).split('Call log:')[0][:330])
def inspect(pg,role,path):
    errors=[];bad=[]
    def err(e): errors.append((getattr(e,'stack',None) or str(e))[:320])
    def resp(r):
        if r.status==404 and '/api/v3/cognitive/chats/' in r.url and r.url.endswith('_companion'): return  # no saved chat on first open
        if '/api/' in r.url and r.status>=400:bad.append(f'{r.status} {urlsplit(r.url).path}')
    pg.on('pageerror',err);pg.on('response',resp)
    try:
        go(pg,path); main=pg.get_by_role('main').last; text=main.inner_text(timeout=2500);heads=main.get_by_role('heading').all_text_contents();alerts=[s for s in main.get_by_role('alert').all_text_contents() if s.strip()]; buttons=main.get_by_role('button').all_text_contents()
        details.append({'path':path,'headings':heads,'buttons':buttons[:28],'text':text[:480],'runtime_errors':errors,'http_errors':bad})
        fallback=next((x for x in ['加载失败','加载出错','页面出错','服务器响应异常','Cannot read properties','Something went wrong','Unexpected Application Error','undefined / undefined'] if x in text),None)
        if errors or bad or alerts or fallback or not text.strip(): raise ValueError('; '.join(errors+bad+alerts+([fallback] if fallback else [])) or '页面没有内容')
        row(role,path,'仅入口',('/'.join(heads) or text[:70])+'；落点 '+urlsplit(pg.url).path)
    except Exception as e: row(role,path,'未通过','; '.join(errors+bad)[:180]+' '+str(e).split('Call log:')[0][:200])
    finally: pg.remove_listener('pageerror',err);pg.remove_listener('response',resp)

def save():
    (OUT/'matrix.json').write_text(json.dumps({'checks':rows,'pages':details},ensure_ascii=False,indent=2),encoding='utf8')
    body=''.join('<tr>'+''.join('<td>'+html.escape(str(c))+'</td>' for c in r)+'</tr>' for r in rows)
    figs=''.join(f'<figure><figcaption>{html.escape(n)}</figcaption><img src="data:image/jpeg;base64,{im}"></figure>' for n,im in images)
    (OUT/'matrix.html').write_text('<!doctype html><html lang="zh"><meta charset="utf-8"><title>OwnClass 双角色功能实测</title><style>body{max-width:1180px;margin:32px auto;font:16px/1.5 system-ui}td,th{padding:7px;border:1px solid #cbd5db;vertical-align:top}table{border-collapse:collapse}img{max-width:100%}</style><h1>教师端与学生端 · 本地实测</h1><p>独立端口、临时 SQLite、真实 Chromium。操作通过与仅入口分开统计。页面错误只记实际观察，不依据 HTTP 200 判成功。无生产数据、外部模型调用或真机手写笔。</p><table><tr><th>角色<th>功能 / 路由<th>结果<th>证据</tr>'+body+'</table>'+figs+'</html>',encoding='utf8')

with sync_playwright() as p:
    b=browser_for(p)
    def context():
        if not os.environ.get('QA_TOUCH'): return local_context(b)
        c=b.new_context(ignore_https_errors=BASE.startswith('https:'),service_workers='block',locale='zh-CN',viewport={'width':390,'height':844},is_mobile=True,has_touch=True)
        c.route('**/*',lambda r:r.continue_() if urlsplit(r.request.url).netloc==urlsplit(BASE).netloc else r.abort())
        return c
    tc=context();sc=context();t=tc.new_page();s=sc.new_page()
    key=secrets.token_hex(4);pw=secrets.token_urlsafe(24);user='walk_'+key; title='验收课程'+key;student='验收学生'+key;assignment='验收作业'+key
    for pg in (s,t):pg.set_default_timeout(4500)
    try:
        # Synthetic teacher; exercise the separate interactive login, never print the credential.
        seed=local_context(b);request(seed,'/api/auth/register-teacher',{'username':user,'password':pw,'displayName':'验收教师'},201);seed.close()
        def login():
            go(t,'/t/login');t.get_by_label('登录名',exact=True).fill(user);t.locator('input[type=password]').fill(pw);t.locator('button[type=submit]').click();expect(t).to_have_url(BASE+'/t/students');assert tc.request.get(BASE+'/api/teacher/me').json()['data']['loginName']==user;return '表单登录成功，服务器会话匹配'
        action('教师','登录',login)
        def create_course():
            go(t,'/t/courses');t.get_by_role('button',name='新建课程').first.click();d=t.get_by_role('dialog');d.get_by_label('课程名',exact=True).fill(title);d.get_by_role('button',name='创建',exact=True).click();expect(d).not_to_be_visible();t.goto(BASE+'/t/courses');expect(t.get_by_text(title,exact=True).first).to_be_visible();return '创建后重开列表仍能找到课程'
        action('教师','新建课程并重载',create_course)
        def create_student():
            go(t,'/t/students');t.get_by_role('button',name=re.compile('新增学生|新建学生|添加学生|录入学生|创建学生')).first.click();d=t.get_by_role('dialog');d.locator('#student-display-name').fill(student);d.locator('#student-login-name').fill('stu_'+key);d.get_by_role('button',name='创建',exact=True).click();r=t.wait_for_function("() => !document.querySelector('#student-display-name')");go(t,'/t/students');expect(t.get_by_text(student,exact=True).first).to_be_visible();return '从学生管理创建并重开列表核对姓名'
        action('教师','创建学生并重载',create_student)
        fs=request(tc,'/api/teacher/library/folders',{'name':'验收文件夹'+key},201)
        assert request(tc,'/api/teacher/import/preview',{'markdown':MD})['data']['valid'];doc=request(tc,'/api/teacher/import/commit',{'markdown':MD,'filename':'parity.md'})['data'];row('教师','真实 Markdown 预览与导入','接口操作通过','校验通过后提交，得到正式练习单元')
        co=request(tc,'/api/teacher/courses',{'name':'分发课程'+key},201)['data']['id']; st=request(tc,'/api/teacher/students',{'displayName':'作答学生'+key},201)['data'];sid=st['student']['id'];request(tc,f'/api/teacher/courses/{co}/members',{'studentIds':[sid]});aid=request(tc,'/api/teacher/assignments',{'title':assignment,'courseId':co,'unitIds':[doc['unitId']],'studentIds':[sid]},201)['data']['assignments'][0]['id'];row('教师','学生入课、发布练习作业','接口操作通过','真实课程、学生与练习已关联，后续由对应学生访问')
        def slog():
            s.goto(BASE+'/s/'+st['linkToken']);settled(s);assert sc.request.get(BASE+'/api/student/me').json()['data']['displayName']=='作答学生'+key;return '专属链接设置了有效学生会话；落地首页单独验收'
        action('学生','专属链接登录',slog)
        if not sc.request.get(BASE+'/api/student/me').ok: request(sc,'/api/auth/student-link-login',{'loginToken':st['linkToken']})
        def vis_assign():
            go(s,'/s/assignments');expect(s.get_by_text(assignment,exact=True).first).to_be_visible();return '学生列表展示教师刚发布的同名作业'
        action('学生','看到教师布置的作业',vis_assign)
        run=request(sc,f'/api/student/assignments/{aid}/attempt',{})['data']['runId'];row('学生','开始该作业','接口操作通过','作业生成真实 Kernel run，后续页面复用该编号')
        def solve():
            go(s,'/s/assignments/'+aid);s.locator('label:has(input[type=radio][value=A])').click();s.get_by_role('button',name='提交本题').click();expect(s.get_by_text('判定结果：correct',exact=True)).not_to_be_visible();s.get_by_role('button',name='确认交卷',exact=True).click();expect(s.get_by_text('判定结果：correct',exact=True)).to_be_visible();s.reload();expect(s.get_by_text('判定结果：correct',exact=True)).to_be_visible();snap(s,'学生：提交与重载');return '单题提交后未泄露反馈，确认交卷并刷新后由服务端判对'
        action('学生','提交课程作业并刷新',solve)
        def mark():
            go(t,'/t/v3/runs/'+run);t.get_by_role('button',name='判错（manual · 0 分）').click();expect(t.get_by_role('link',name='第 1 题（已判错）')).to_be_visible();t.reload();expect(t.get_by_role('link',name='第 1 题（已判错）')).to_be_visible();s.reload();expect(s.get_by_text('判定结果：incorrect',exact=True)).to_be_visible();snap(t,'教师：改判后重载');return '教师改判并重载，学生端重载后也显示 incorrect'
        action('双端','教师改判，学生复核',mark)
        def memo():
            txt='验收随笔'+key;assert request(sc,'/api/student/memos',{'content':txt,'tags':['数学']},201)['ok'];go(s,'/s/memos');expect(s.get_by_text(txt,exact=False).first).to_be_visible();return '通过真实接口写入后从学生随笔页核对内容'
        action('学生','创建随笔并在列表读取',memo)
        def ink():
            go(s,'/s/settings/ink-feel');canvas=s.locator('canvas,svg.touch-none,[data-testid*=canvas]').first;box=canvas.bounding_box();assert box
            x,y=box['x']+20,box['y']+20;s.mouse.move(x,y);s.mouse.down();s.mouse.move(x+50,y+25,steps=8);s.mouse.up();expect(s.get_by_text('有效笔画：1',exact=True)).to_be_visible();s.get_by_role('button',name='撤销').click();expect(s.get_by_text('有效笔画：0',exact=True)).to_be_visible();s.get_by_role('button',name='重做').click();expect(s.get_by_text('有效笔画：1',exact=True)).to_be_visible();return '鼠标真实绘制一笔、撤销、重做；不替代压感真机验证'
        action('学生','笔迹绘制、撤销和重做',ink)
        def wrong():
            go(s,'/s/wrong');expect(s.get_by_text('共 1 题',exact=True)).to_be_visible();expect(s.get_by_text('请选择数字一：',exact=False).first).to_be_visible();s.get_by_role('link',name='查看原作业',exact=True).click();expect(s.get_by_text('判定结果：incorrect',exact=True)).to_be_visible();go(s,'/s/wrong');s.get_by_role('link',name='查看题目笔记',exact=True).click();expect(s.get_by_text('请选择数字一：',exact=False).first).to_be_visible();return '错题展示真实题干；从正常入口打开原卷与题目笔记，验证内容匹配'
        action('学生','人工判错同步到错题本',wrong)
        def compose():
            go(s,'/s/memos');msg='浏览器新随笔'+key;s.get_by_role('textbox',name='随笔内容').fill(msg);s.get_by_role('button',name='保存',exact=True).click();s.reload();expect(s.get_by_text(msg,exact=True).first).to_be_visible();return '浏览器编辑、保存后重载核对'
        action('学生','随笔表单保存',compose)
        def chat():
            go(s,'/s/cognitive');msg='本地伴学记录'+key;s.locator('input[type=text]:visible,textarea:visible,input:not([type]):visible').last.fill(msg);s.get_by_role('button',name='发送',exact=True).click();expect(s.get_by_text(msg,exact=True).first).to_be_visible();s.reload();expect(s.get_by_text(msg,exact=True).first).to_be_visible();return '写入并重读本地伴学会话；不代表外部 AI 推理成功'
        action('学生','伴学记录保存与刷新',chat)
        def export_wizard():
            go(t,'/t/export');t.get_by_text('作答学生'+key,exact=True).click();t.get_by_role('button',name='下一步').click();expect(t.get_by_role('button',name='上一步')).to_be_visible();return '选中学生，实际进入内容选择；未验证最终导出文件'
        action('教师','导出向导选择学生',export_wizard)
        for path in ['/t/library','/t/shared','/t/import','/t/courses','/t/courses/'+co,'/t/students','/t/students/'+sid,'/t/assignments','/t/data','/t/data/pending','/t/data/attempts/'+run,'/t/insights','/t/insights/questions','/t/export','/t/connect','/t/settings','/t/authoring']:
            inspect(t,'教师',path)
        for path in ['/s/home','/s/assignments','/s/assignments/'+aid,'/s/courses','/s/courses/'+co,'/s/lectures','/s/records','/s/wrong','/s/memos','/s/settings','/s/settings/ink-feel','/s/settings/ai','/s/cognitive','/s/notebook/q1']:
            inspect(s,'学生',path)
        def logout():
            go(s,'/s/settings');s.get_by_role('button',name='退出',exact=True).click();expect(s.get_by_role('heading',name='学生登录',exact=True)).to_be_visible();assert sc.request.get(BASE+'/api/student/me').status==401;return '退出后服务器会话失效'
        action('学生','退出并验证会话失效',logout)
    finally:save();b.close()
if any(entry[2]=='未通过' for entry in rows):
    raise SystemExit(1)
