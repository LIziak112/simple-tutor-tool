"""Real Chromium regression tests. Start the 'OwnClass portal QA' fixture first.
Run: python -I e2e/portal_acceptance.py. No production URL override, no mocks.
"""
import os
import secrets
import unittest
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect

BASE = 'https://localhost:15174' if os.environ.get('QA_PRODUCTION') == '1' else 'http://127.0.0.1:15173'
MD = '''---
kind: practice
unit: u_acceptance
title: 验收练习
---

::::question{id=q1 type=choice difficulty=1}
请选择数字一：
- [x] 1
- [ ] 2
::::
'''

def request(ctx, path, payload, status=200, role=None):
    res = ctx.request.post(BASE + path, data=payload, headers={'x-portal':role} if role else {})
    assert res.status == status, (path,res.status)
    return res.json()

def browser_for(p):
    paths = [Path(p.chromium.executable_path)]
    for var, suffix in [('ProgramFiles(x86)', 'Microsoft/Edge/Application/msedge.exe'), ('ProgramFiles','Google/Chrome/Application/chrome.exe')]:
        if var in os.environ: paths.append(Path(os.environ[var]) / suffix)
    return p.chromium.launch(headless=True,executable_path=str(next(x for x in paths if x.is_file())))

def local_context(browser):
    c = browser.new_context(ignore_https_errors=os.environ.get('QA_PRODUCTION') == '1',service_workers='block',locale='zh-CN',viewport={'width':1200,'height':850})
    c.route('**/*', lambda r: r.continue_() if urlsplit(r.request.url).netloc == urlsplit(BASE).netloc else r.abort())
    return c

class PortalAcceptance(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.p = sync_playwright().start(); cls.browser = browser_for(cls.p)

    @classmethod
    def tearDownClass(cls):
        cls.browser.close(); cls.p.stop()

    def setUp(self):
        self.tc = local_context(self.browser); self.addCleanup(self.tc.close)
        self.sc = local_context(self.browser); self.addCleanup(self.sc.close)
        self.key = secrets.token_hex(6)
        request(self.tc,'/api/auth/register-teacher',{'username':'qa_'+self.key,'password':secrets.token_urlsafe(24),'displayName':'测试教师'},201)
        stu = request(self.tc,'/api/students',{'displayName':'测试学生'},201,'teacher')['value']
        request(self.sc,'/api/auth/student-link-login',{'loginToken':stu['loginToken']})
        self.student_id = next(s['id'] for s in self.tc.request.get(BASE+'/api/teacher/students').json()['data']['students'] if s['displayName']=='测试学生')

    def test_student_queue(self):
        pg=self.sc.new_page(); pg.goto(BASE+'/s/home')
        expect(pg.get_by_role('button',name='助教队列：待处理 0，新回复 0')).to_be_visible()
        request(self.sc,'/api/student/ai/companion-tasks',{'prompt':'本地队列验收'},201,'student'); pg.reload()
        expect(pg.get_by_role('button',name='助教队列：待处理 1，新回复 0')).to_be_visible()

    def test_ai_queue_cancellation_and_network_failure(self):
        pg=self.sc.new_page(); errors=[]; pg.on('pageerror',lambda error: errors.append(str(error)))
        pg.goto(BASE+'/s/settings/ai'); pg.wait_for_load_state('networkidle')
        self.assertEqual(errors, [], 'StrictMode cleanup must not leak AbortError')
        pg.route('**/api/student/ai/companion-tasks', lambda route: route.abort('failed'))
        pg.reload(); pg.wait_for_load_state('networkidle')
        expect(pg.get_by_role('alert')).to_be_visible()
        self.assertEqual(errors, [], 'network failures must be shown, not unhandled')
        pg.unroute('**/api/student/ai/companion-tasks'); pg.reload(); pg.wait_for_load_state('networkidle')
        pg.get_by_placeholder('提交新的 AI 伴学提问…').fill('取消异常回归')
        pg.get_by_role('button', name='提交任务', exact=True).click()
        expect(pg.get_by_text('取消异常回归', exact=True)).to_be_visible()
        pg.reload(); expect(pg.get_by_text('取消异常回归', exact=True)).to_be_visible()

    def test_assignment_entry_desktop_and_touch(self):
        doc=request(self.tc,'/api/teacher/import/commit',{'markdown':MD,'filename':'entry.md'})['data']
        for mobile in [False, True]:
            with self.subTest(mobile=mobile):
                opts={'viewport':{'width':390 if mobile else 1280,'height':844},'is_mobile':mobile,'has_touch':mobile,'locale':'zh-CN','service_workers':'block','ignore_https_errors':os.environ.get('QA_PRODUCTION') == '1'}
                sc=self.browser.new_context(storage_state=self.sc.storage_state(),**opts);tc=self.browser.new_context(storage_state=self.tc.storage_state(),**opts)
                for ctx in [sc,tc]:
                    self.addCleanup(ctx.close);ctx.route('**/*',lambda r:r.continue_() if urlsplit(r.request.url).netloc==urlsplit(BASE).netloc else r.abort())
                aid=request(tc,'/api/teacher/assignments',{'title':'入口测试'+str(mobile),'unitIds':[doc['unitId']],'studentIds':[self.student_id]},201)['data']['assignments'][0]['id']
                s=sc.new_page();t=tc.new_page();errors=[]
                for pg in [s,t]:pg.on('pageerror',lambda e:errors.append(str(e)))
                s.goto(BASE+'/s/home');s.wait_for_load_state('networkidle')
                link=s.locator(f'a[href*="assignments/{aid}"]').first
                link.tap() if mobile else link.click()
                start=s.get_by_role('button',name='开始作答',exact=True);start.tap() if mobile else start.click()
                choice=s.locator('label:has(input[type=radio][value=A])');expect(choice).to_be_visible()
                choice.tap() if mobile else choice.click()
                submit=s.get_by_role('button',name='提交本题');submit.tap() if mobile else submit.click()
                expect(s.get_by_text('判定结果：correct',exact=True)).not_to_be_visible()
                finish=s.get_by_role('button',name='确认交卷',exact=True);expect(finish).to_be_enabled();finish.tap() if mobile else finish.click()
                expect(s.get_by_text('判定结果：correct',exact=True)).to_be_visible()
                s.reload();expect(s.get_by_text('判定结果：correct',exact=True)).to_be_visible()
                s.goto(BASE+'/s/assignments');s.get_by_role('combobox',name='完成状态').select_option('done'); card=s.locator('[data-slot=student-assignment-card]').filter(has_text='入口测试'+str(mobile));expect(card.get_by_text('已批改',exact=True)).to_be_visible()
                records=sc.request.get(BASE+'/api/student/records').json()['data']['records'];run=records[0]['runId']
                t.goto(BASE+'/t/data');t.wait_for_load_state('networkidle')
                self.assertNotIn('undefined',t.locator('main').inner_text())
                expect(t.get_by_role('status',name='正在加载作答数据')).not_to_be_visible()
                self.assertTrue(t.locator(f'a[href*="{run}"]').count(), t.locator('body').inner_text() + '\nLINKS '+str(t.locator('a').evaluate_all('(xs)=>xs.map(x=>x.getAttribute("href"))')))
                t.locator(f'a[href*="{run}"]').first.click()
                mark=t.get_by_role('button',name='判错（manual · 0 分）');expect(mark).to_be_visible()
                if mobile:
                    t.screenshot(path='reports/portal-retest/touch-grading-before.png',full_page=True)
                    self.assertLessEqual(t.evaluate('document.documentElement.scrollWidth'),390, 'teacher grading must fit the touch viewport')
                mark.tap() if mobile else mark.click()
                expect(t.get_by_role('link',name='第 1 题（已判错）')).to_be_visible()
                s.goto(BASE+'/s/records');s.wait_for_load_state('networkidle');self.assertNotIn('undefined',s.locator('main').inner_text())
                s.locator(f'a[data-record-attempt="{records[0]["attemptId"]}"]').click();expect(s.get_by_text('判定结果：incorrect',exact=True)).to_be_visible()
                for pg in [s,t]:
                    width=pg.evaluate('({content:document.documentElement.scrollWidth,viewport:innerWidth})');self.assertLessEqual(width['content'],width['viewport']+1,'horizontal overflow')
                out=Path('reports/portal-retest/production' if os.environ.get('QA_PRODUCTION') == '1' else 'reports/portal-retest');out.mkdir(exist_ok=True,parents=True);s.screenshot(path=str(out/('touch-result.png' if mobile else 'desktop-result.png')),full_page=True)
                self.assertEqual(errors,[])

    def test_touch_queue_inputs_fit_and_avoid_ios_zoom(self):
        c=self.browser.new_context(storage_state=self.sc.storage_state(),viewport={'width':390,'height':844},is_mobile=True,has_touch=True,locale='zh-CN',ignore_https_errors=os.environ.get('QA_PRODUCTION') == '1',service_workers='block');self.addCleanup(c.close)
        c.route('**/*',lambda r:r.continue_() if urlsplit(r.request.url).netloc==urlsplit(BASE).netloc else r.abort())
        pg=c.new_page();pg.goto(BASE+'/s/settings/ai');pg.wait_for_load_state('networkidle')
        widths=pg.evaluate('({content:document.documentElement.scrollWidth,viewport:innerWidth})');self.assertLessEqual(widths['content'],390)
        sizes=pg.locator('input[type=text]:visible,textarea:visible,input:not([type]):visible').evaluate_all('(els)=>els.map(e=>parseFloat(getComputedStyle(e).fontSize))')
        self.assertTrue(sizes);self.assertTrue(all(n>=16 for n in sizes),str(sizes))

    def test_manual_only_and_partial(self):
        doc='manual_'+self.key
        md=MD[:MD.index('::::question')]+ '::::question{id=q1 type=solve difficulty=2}\n请说明解题过程。\n::::\n'
        request(self.tc,'/api/kernel/documents/publish',{'documentKind':'ownclass.md-dsl','specId':doc,'specVersion':'1.0.0','presetId':'instant_practice','source':md},role='teacher')
        run=request(self.sc,'/api/kernel/runs',{'operationId':'begin_'+self.key,'spec':{'kind':'registered','specId':doc,'specVersion':'1.0.0'}},role='student')['value']['run']['runId']
        s=self.sc.new_page();s.goto(f'{BASE}/s/v3/runs/{run}');s.locator('textarea:visible').first.fill('先移项再计算');
        with s.expect_response(lambda r:r.request.method=='POST' and r.url.endswith('/commands')): s.get_by_role('button',name='提交本题').click()
        t=self.tc.new_page();t.goto(f'{BASE}/t/v3/runs/{run}');
        with t.expect_response(lambda r:r.request.method=='POST' and r.url.endswith('/commands')) as event: t.get_by_role('button',name='判对（manual · 1 分）').click()
        view=event.value.json()['value']['view']; unit=view['nodes']['q1']['feedback']['unitVerdicts'][0]; self.assertEqual(unit['outcome'],'correct');self.assertEqual(unit['winningLane'],'manual')
        # A legitimate partial grade must be shown as graded, not as waiting for a teacher.
        request(self.tc,f'/api/kernel/runs/{run}/commands',{'kind':'record_verdict','action':'assert','runId':run,'operationId':'partial_'+self.key,'target':unit['target'],'lane':'manual','expectedRevision':'append_only','outcome':'partial','score':0.5},role='teacher')
        t.reload();expect(t.get_by_role('link',name='第 1 题（部分得分）')).to_be_visible();expect(t.get_by_text('待批 0 题',exact=True)).to_be_visible();expect(t.get_by_text('本题得分：0.5',exact=True)).to_be_visible()

    def test_manual_grade_roundtrip(self):
        doc='qa_'+self.key
        request(self.tc,'/api/kernel/documents/publish',{'documentKind':'ownclass.md-dsl','specId':doc,'specVersion':'1.0.0','presetId':'instant_practice','source':MD},role='teacher')
        run=request(self.sc,'/api/kernel/runs',{'operationId':'begin_'+self.key,'spec':{'kind':'registered','specId':doc,'specVersion':'1.0.0'}},role='student')['value']['run']['runId']
        s=self.sc.new_page(); s.goto(f'{BASE}/s/v3/runs/{run}'); s.locator('label:has(input[type=radio][value=A])').click();s.get_by_role('button',name='提交本题').click()
        expect(s.get_by_text('判定结果：correct',exact=True)).to_be_visible()
        t=self.tc.new_page();t.goto(f'{BASE}/t/v3/runs/{run}')
        for label,outcome,score in [('判错','incorrect',0),('判对','correct',1)]:
            with t.expect_response(lambda r:r.request.method=='POST' and '/api/kernel/runs/' in r.url) as event:
                t.get_by_role('button',name=f'{label}（manual · {score} 分）').click()
            self.assertEqual(event.value.status,200);v=event.value.json()['value']['view']
            fields=v['nodes']['q1']['feedback']['verdictFields'];self.assertEqual((fields['outcome'],fields['score']),(outcome,score));self.assertEqual(v['summary']['numerator'],score)
            t.reload();expect(t.get_by_role('link',name=f'第 1 题（已{label}）')).to_be_visible()
            s.reload();expect(s.get_by_text('判定结果：'+outcome,exact=True)).to_be_visible()

if __name__=='__main__': unittest.main(verbosity=2)
