"""Operator backup roundtrip through real UI; ONLY disposable local QA fixtures.
Run after starting a fresh QA server: python -I e2e/backup_ui.py.
"""
import json
import secrets
import sys
import tempfile
import traceback
import zipfile
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect

sys.path.insert(0, str(Path(__file__).resolve().parent))
from portal_acceptance import BASE, browser_for


def data(response, status=200):
    assert response.status == status, (response.status, response.text())
    value = response.json()
    assert value['ok'] is True, value
    return value['data']


def run():
    assert BASE in ('http://127.0.0.1:15173', 'https://localhost:15174')
    out = Path('reports/portal-retest/backup-ui-production' if BASE.startswith('https:') else 'reports/portal-retest/backup-ui-dev')
    out.mkdir(parents=True, exist_ok=True)
    results = []
    with sync_playwright() as p:
        browser = browser_for(p)
        try:
            for mobile in (False, True):
                mode = 'touch' if mobile else 'desktop'
                result = {'mode': mode, 'passed': False}
                ctx = browser.new_context(viewport={'width': 390 if mobile else 1280, 'height': 844}, is_mobile=mobile, has_touch=mobile, locale='zh-CN', reduced_motion='reduce', service_workers='block', ignore_https_errors=BASE.startswith('https:'))
                ctx.route('**/*', lambda route: route.continue_() if urlsplit(route.request.url).netloc == urlsplit(BASE).netloc else route.abort())
                page = ctx.new_page()
                page.set_default_timeout(20000)
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                activate = lambda locator: locator.tap() if mobile else locator.click()
                try:
                    page.goto(BASE + '/t/login')
                    page.wait_for_load_state('networkidle')
                    page.get_by_role('textbox', name='登录名', exact=True).fill('backup-ui-admin')
                    page.get_by_role('textbox', name='密码', exact=True).fill('synthetic-password123')
                    if page.get_by_role('heading', name='初始化教师账号').count():
                        page.get_by_role('textbox', name='确认密码', exact=True).fill('synthetic-password123')
                        activate(page.get_by_role('button', name='创建账号并进入', exact=True))
                    else:
                        activate(page.get_by_role('button', name='登录', exact=True))
                    page.wait_for_url(lambda url: urlsplit(url).path in ('/t/library', '/t/students'))
                    key = secrets.token_hex(5)
                    before = data(ctx.request.post(BASE + '/api/teacher/courses', data={'name': '恢复前保留课程 ' + key}), 201)
                    page.goto(BASE + '/t/settings?section=backup')
                    page.wait_for_load_state('networkidle')
                    expect(page.get_by_role('heading', name='备份与恢复', exact=True)).to_be_visible()
                    with tempfile.TemporaryDirectory(prefix='ownclass-ui-archive-') as download_dir:
                        with page.expect_download() as download_event:
                            activate(page.get_by_role('button', name='下载完整备份', exact=True))
                        download = download_event.value
                        archive = Path(download_dir) / download.suggested_filename
                        download.save_as(archive)
                        with zipfile.ZipFile(archive) as zip_file:
                            assert {'kernel.db', 'annotation.db', 'cognitive.db', 'authority.db', 'secret.key', 'manifest.json', 'manifest.hmac'} <= set(zip_file.namelist())
                        expect(page.get_by_role('status').filter(has_text='已下载')).to_be_visible()
                        after = data(ctx.request.post(BASE + '/api/teacher/courses', data={'name': '恢复后应消失课程 ' + key}), 201)
                        page.get_by_label('选择备份压缩包', exact=True).set_input_files(str(archive))
                        dialog = page.get_by_role('dialog', name='确认恢复备份？')
                        expect(dialog).to_be_visible()
                        expect(dialog.get_by_role('button', name='输入密码并恢复')).to_be_disabled()
                        dialog.get_by_role('textbox', name='登录密码', exact=True).fill('wrong-password')
                        with page.expect_response(lambda r: r.url.endswith('/api/teacher/backup/restore')) as wrong_event:
                            activate(dialog.get_by_role('button', name='输入密码并恢复'))
                        assert wrong_event.value.status == 403
                        assert wrong_event.value.json()['error'] == 'BACKUP_INVALID_PASSWORD'
                        expect(dialog).to_be_visible()
                        courses = data(ctx.request.get(BASE + '/api/teacher/courses'))['courses']
                        assert any(course['id'] == after['id'] for course in courses)
                        dialog.get_by_role('textbox', name='登录密码', exact=True).fill('synthetic-password123')
                        geometry = dialog.evaluate('(el)=>{const r=el.getBoundingClientRect();return {left:r.left,right:r.right,width:innerWidth,scroll:el.scrollWidth,client:el.clientWidth,height:r.height,viewportHeight:innerHeight};}')
                        assert geometry['left'] >= -1 and geometry['right'] <= geometry['width'] + 1, geometry
                        assert geometry['scroll'] <= geometry['client'] + 1, geometry
                        assert geometry['height'] <= geometry['viewportHeight'] + 1, geometry
                        page.screenshot(path=str(out / (mode + '-confirm.png')), full_page=True)
                        with page.expect_response(lambda r: r.url.endswith('/api/teacher/backup/restore')) as restore_event:
                            activate(dialog.get_by_role('button', name='输入密码并恢复'))
                        restored = data(restore_event.value)
                        assert restored['sessionWarning'] is True and restored['restoredFiles'] >= 3
                        expect(page.get_by_role('status').filter(has_text='恢复完成')).to_be_visible()
                        expect(dialog).not_to_be_visible()
                        expect(page.locator('[data-slot="dialog-overlay"]')).to_have_count(0)
                        page.screenshot(path=str(out / (mode + '-restored.png')), full_page=True)
                        activate(page.get_by_role('button', name='前往登录', exact=True))
                        page.wait_for_url('**/t/login')
                        page.get_by_role('textbox', name='登录名', exact=True).fill('backup-ui-admin')
                        page.get_by_role('textbox', name='密码', exact=True).fill('synthetic-password123')
                        activate(page.get_by_role('button', name='登录', exact=True))
                        page.wait_for_url(lambda url: urlsplit(url).path in ('/t/library', '/t/students'))
                        courses = data(ctx.request.get(BASE + '/api/teacher/courses'))['courses']
                        assert any(course['id'] == before['id'] for course in courses)
                        assert not any(course['id'] == after['id'] for course in courses)
                        page.goto(BASE + '/t/settings?section=backup')
                        expect(page.locator('#backup-snapshots li').first).to_be_visible()
                        dimensions = page.evaluate('({content:document.documentElement.scrollWidth,viewport:innerWidth})')
                        assert dimensions['content'] <= dimensions['viewport'] + 1, dimensions
                        assert not errors, errors
                        result.update(passed=True, checks=['UI login', 'ZIP download and contents', 'wrong password refused without mutation', 'valid multipart restoration', 're-login and persisted course readback', 'snapshot list'], geometry=geometry)
                except Exception as error:
                    result['error'] = str(error).split('Call log:')[0]
                    result['traceback'] = traceback.format_exc()
                    try: page.screenshot(path=str(out / (mode + '-failure.png')), full_page=True)
                    except Exception: pass
                finally:
                    result['pageErrors'] = errors
                    results.append(result)
                    print(json.dumps(result, ensure_ascii=True), flush=True)
                    ctx.close()
        finally:
            browser.close()
            (out / 'results.json').write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding='utf-8')
    if len(results) != 2 or not all(result['passed'] for result in results):
        raise SystemExit(1)


if __name__ == '__main__':
    run()
