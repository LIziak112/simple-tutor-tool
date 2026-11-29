"""Exercise release-blocking UI paths against the disposable QA instance only."""
import json
import re
import secrets
import sys
import zipfile
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect
sys.path.insert(0, str(Path(__file__).resolve().parent))
from portal_acceptance import BASE, MD, browser_for, request

out = Path('reports/portal-retest/release-ui-production' if BASE.startswith('https:') else 'reports/portal-retest/release-ui-dev')
out.mkdir(parents=True, exist_ok=True)
results = []
with sync_playwright() as p:
    browser = browser_for(p)
    try:
        for mobile in (False, True):
            mode = 'touch' if mobile else 'desktop'
            def activate(locator):
                locator.tap() if mobile else locator.click()
            def check(locator):
                if not locator.is_checked(): activate(locator)
            ctx = browser.new_context(viewport={'width':390 if mobile else 1280,'height':844}, is_mobile=mobile, has_touch=mobile, locale='zh-CN', service_workers='block', ignore_https_errors=BASE.startswith('https:'))
            ctx.route('**/*', lambda r: r.continue_() if urlsplit(r.request.url).netloc == urlsplit(BASE).netloc else r.abort())
            key = secrets.token_hex(6)
            request(ctx, '/api/auth/register-teacher', {'username':'release_'+key,'password':secrets.token_urlsafe(24),'displayName':'验收教师'}, 201)
            request(ctx, '/api/teacher/students', {'displayName':'验收学生'}, 201)
            request(ctx, '/api/teacher/import/commit', {'markdown':MD,'filename':'release.md'})
            page = ctx.new_page()
            page.set_default_timeout(10000)
            responses = []
            page.on('response', lambda r: responses.append({'path':urlsplit(r.url).path,'status':r.status,'type':r.headers.get('content-type','')}) if '/api/teacher/assignments' in r.url or '/api/teacher/export/' in r.url else None)
            for feature in ('assignment', 'export'):
                result = {'mode':mode,'feature':feature}
                try:
                    if feature == 'assignment':
                        page.goto(BASE+'/t/assignments'); page.wait_for_load_state('networkidle')
                        activate(page.get_by_role('button',name='布置作业',exact=True).first)
                        dialog = page.get_by_role('dialog')
                        check(dialog.get_by_role('checkbox').first)
                        activate(dialog.get_by_role('button',name='下一步',exact=True))
                        check(dialog.get_by_role('checkbox').first)
                        activate(dialog.get_by_role('button',name='下一步',exact=True))
                        expect(dialog.get_by_text(re.compile('已做过检查失败'))).not_to_be_visible()
                        activate(dialog.get_by_role('button',name=re.compile(r'^布置作业（')))
                        expect(dialog).not_to_be_visible()
                        expect(page.get_by_text('u_acceptance',exact=True).first).to_be_visible()
                        result['observed'] = '正式预检查及留空标题发布成功'
                    else:
                        page.goto(BASE+'/t/export'); page.wait_for_load_state('networkidle')
                        check(page.get_by_role('checkbox',name=re.compile('验收学生')))
                        activate(page.get_by_role('button',name='下一步',exact=True))
                        check(page.get_by_role('checkbox',name=re.compile('作答汇总')))
                        activate(page.get_by_role('button',name='下一步',exact=True))
                        activate(page.get_by_role('button',name='下一步',exact=True))
                        activate(page.get_by_role('button',name='下一步',exact=True))
                        expect(page.get_by_text('包内文件清单',exact=True)).to_be_visible()
                        with page.expect_download() as event:
                            activate(page.get_by_role('button',name=re.compile('生成并下载')))
                        download = event.value
                        download.save_as(out/(mode+'-'+download.suggested_filename))
                        result['observed'] = '下载文件：'+download.suggested_filename
                        assert download.suggested_filename.endswith('.zip'), download.suggested_filename
                        with zipfile.ZipFile(out/(mode+'-'+download.suggested_filename)) as archive:
                            assert {'pack.json','prompt.md','schema.json','summary.md'}.issubset(set(archive.namelist()))
                            pack = json.loads(archive.read('pack.json'))
                            assert '验收学生' not in json.dumps(pack,ensure_ascii=False)
                        result['downloaded_zip'] = True
                    result['passed'] = True
                except Exception as error:
                    result['passed'] = False
                    result['error'] = str(error).split('Call log:')[0]
                finally:
                    page.screenshot(path=str(out/(mode+'-'+feature+'.png')),full_page=True)
                    result['responses'] = list(responses)
                    results.append(result)
                    print(json.dumps(result,ensure_ascii=True),flush=True)
            ctx.close()
    finally:
        browser.close()
        (out/'results.json').write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf-8')
if len(results) != 4 or not all(result['passed'] for result in results):
    raise SystemExit(1)
