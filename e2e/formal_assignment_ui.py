"""Formal assignment start, explicit submit and redo through desktop/touch UI."""
import json
import secrets
import sys
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect
sys.path.insert(0, str(Path(__file__).resolve().parent))
from portal_acceptance import BASE, MD, browser_for, request

out = Path('reports/portal-retest/formal-ui-production' if BASE.startswith('https:') else 'reports/portal-retest/formal-ui-dev')
out.mkdir(parents=True, exist_ok=True)
results = []
with sync_playwright() as p:
    browser = browser_for(p)
    try:
        for mobile in (False, True):
            opts = dict(viewport={'width':390 if mobile else 1280,'height':844}, is_mobile=mobile, has_touch=mobile, locale='zh-CN', service_workers='block', ignore_https_errors=BASE.startswith('https:'))
            tc = browser.new_context(**opts); sc = browser.new_context(**opts)
            for ctx in (tc, sc):
                ctx.route('**/*', lambda r: r.continue_() if urlsplit(r.request.url).netloc == urlsplit(BASE).netloc else r.abort())
            key = secrets.token_hex(6)
            request(tc, '/api/auth/register-teacher', {'username':'formal_'+key,'password':secrets.token_urlsafe(24),'displayName':'教师'},201)
            student = request(tc,'/api/teacher/students',{'displayName':'学生'},201)['data']
            request(sc,'/api/auth/student-link-login',{'loginToken':student['linkToken']})
            doc = request(tc,'/api/teacher/import/commit',{'markdown':MD})['data']
            a = request(tc,'/api/teacher/assignments',{'unitIds':[doc['unitId']],'studentIds':[student['student']['id']],'allowPerQuestionFeedback':False,'allowRedo':True},201)['data']['assignments'][0]
            page = sc.new_page(); errors=[];page.on('pageerror',lambda e:errors.append(str(e)));page.set_default_timeout(10000)
            failures=[];page.on('requestfailed',lambda r:failures.append({'path':urlsplit(r.url).path,'failure':r.failure}));page.on('response',lambda r:failures.append({'path':urlsplit(r.url).path,'status':r.status}) if r.status>=400 else None)
            press = lambda locator: locator.tap() if mobile else locator.click()
            page.goto(BASE+'/s/assignments/'+a['id']);page.wait_for_load_state('networkidle')
            try:
                expect(page.get_by_role('button',name='开始作答',exact=True)).to_be_visible()
            except Exception:
                print(page.locator('body').inner_text());print(errors);print(failures);page.screenshot(path=str(out/'failure.png'),full_page=True);raise
            press(page.get_by_role('button',name='开始作答',exact=True))
            try:
                expect(page.locator('label:has(input[type=radio][value=A])')).to_be_visible()
            except Exception:
                print(page.locator('body').inner_text());print(errors);print(failures);raise
            press(page.locator('label:has(input[type=radio][value=A])'))
            press(page.get_by_role('button',name='提交本题',exact=True))
            expect(page.get_by_text('判定结果：correct',exact=True)).not_to_be_visible()
            expect(page.get_by_role('button',name='确认交卷',exact=True)).to_be_enabled()
            press(page.get_by_role('button',name='确认交卷',exact=True))
            expect(page.get_by_text('已交卷',exact=True)).to_be_visible()
            expect(page.get_by_text('判定结果：correct',exact=True)).to_be_visible()
            page.reload();expect(page.get_by_text('判定结果：correct',exact=True)).to_be_visible()
            first = request(sc,'/api/student/assignments/'+a['id']+'/attempt',{},role='student')['data']['runId']
            press(page.get_by_role('button',name='再做一次',exact=True))
            press(page.get_by_role('button',name='开始作答',exact=True))
            expect(page.get_by_text('第 2 次作答',exact=True)).to_be_visible()
            second = request(sc,'/api/student/assignments/'+a['id']+'/attempt',{},role='student')['data']['runId']
            assert first != second
            assert not errors, errors
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
            name = 'touch' if mobile else 'desktop';page.screenshot(path=str(out/(name+'.png')),full_page=True)
            results.append({'mode':name,'passed':True,'differentRedoRun':first != second})
            sc.close();tc.close()
    finally:
        browser.close();(out/'results.json').write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf-8')
print(json.dumps(results))
