"""Shared snapshots in real Chromium, desktop and touch; disposable local QA only.
Run only after the QA fixture has been restarted: python -I e2e/shared_content_ui.py.
"""
import json
import secrets
import sys
from pathlib import Path
from urllib.parse import quote, urlsplit
from playwright.sync_api import sync_playwright, expect

sys.path.insert(0, str(Path(__file__).resolve().parent))
from portal_acceptance import BASE, browser_for, request


def data(response, status=200):
    assert response.status == status, (response.url, response.status, response.text())
    body = response.json()
    assert body.get('ok') is True, body
    return body.get('data', body.get('value'))


def run():
    assert urlsplit(BASE).hostname in ('localhost', '127.0.0.1'), 'Only the disposable local QA fixture is permitted'
    out = Path('reports/portal-retest/shared-ui-production' if BASE.startswith('https:') else 'reports/portal-retest/shared-ui-dev')
    out.mkdir(parents=True, exist_ok=True)
    results = []
    with sync_playwright() as p:
        browser = browser_for(p)
        try:
            for mobile in (False, True):
                mode = 'touch' if mobile else 'desktop'
                result = {'mode': mode, 'passed': False}
                contexts = []
                pages = []
                filename = None
                publisher = None
                errors = []
                try:
                    def context():
                        ctx = browser.new_context(viewport={'width': 390 if mobile else 1280, 'height': 844}, is_mobile=mobile, has_touch=mobile, reduced_motion='reduce', locale='zh-CN', service_workers='block', ignore_https_errors=BASE.startswith('https:'))
                        ctx.route('**/*', lambda route: route.continue_() if urlsplit(route.request.url).netloc == urlsplit(BASE).netloc else route.abort())
                        contexts.append(ctx)
                        return ctx

                    def activate(locator):
                        locator.tap() if mobile else locator.click()

                    def page_for(ctx):
                        page = ctx.new_page()
                        page.set_default_timeout(15000)
                        page.on('pageerror', lambda error: errors.append(str(error)))
                        pages.append(page)
                        return page

                    key = secrets.token_hex(6)
                    publisher, receiver = context(), context()
                    for ctx, suffix in ((publisher, 'a'), (receiver, 'b')):
                        request(ctx, '/api/auth/register-teacher', {'username': f'share_{suffix}_{key}', 'password': secrets.token_urlsafe(24), 'displayName': f'共享验收{suffix}'}, 201)
                    frozen = '冻结的共享题面 ' + key
                    changed = '源资源后续修改 ' + key
                    markdown = f'---\nkind: practice\nunit: shared_{key}\n---\n\n::::question{{id=q_{key} type=choice difficulty=1}}\n{frozen}\n- [x] 2\n- [ ] 3\n::::\n'
                    original = request(publisher, '/api/teacher/import/commit', {'markdown': markdown, 'filename': 'synthetic.md'})['data']
                    title = original['title']
                    a, b = page_for(publisher), page_for(receiver)
                    a.goto(BASE + '/t/library?tab=units')
                    a.wait_for_load_state('networkidle')
                    activate(a.get_by_role('button', name='单元信息 ' + title, exact=True))
                    activate(a.get_by_role('button', name='发布到共享', exact=True))
                    dialog = a.get_by_role('dialog', name='发布单元到共享目录？')
                    expect(dialog.get_by_text('快照副本', exact=True)).to_be_visible()
                    with a.expect_response(lambda response: response.request.method == 'POST' and response.url.endswith('/publish')) as published:
                        activate(dialog.get_by_role('button', name='确认发布', exact=True))
                    filename = data(published.value)['filename']
                    expect(a.get_by_text('已发布到共享目录', exact=True)).to_be_visible()
                    a.screenshot(path=str(out / (mode + '-published.png')), full_page=True)

                    # Mutate the actual source through the formal versioned importer.
                    updated = request(publisher, '/api/teacher/import/commit', {'markdown': markdown.replace(frozen, changed), 'filename': 'synthetic.md'})['data']
                    assert updated['unitId'] == original['unitId']
                    assert updated['specVersion'] != original['specVersion']
                    b.goto(BASE + '/t/shared')
                    b.wait_for_load_state('networkidle')
                    b.get_by_role('searchbox', name='搜索共享文件').fill(key)
                    card = b.get_by_role('list', name='共享文件列表').locator('li').filter(has_text=filename)
                    expect(card.get_by_text('在线发布', exact=True)).to_be_visible()
                    expect(card.get_by_role('button', name='删除共享文件 ' + filename, exact=True)).to_have_count(0)
                    activate(card.get_by_role('button', name='预览共享文件 ' + title, exact=True))
                    preview = b.get_by_role('dialog')
                    expect(preview.get_by_text(frozen, exact=True)).to_be_visible()
                    expect(preview.get_by_text(changed, exact=True)).to_have_count(0)
                    b.wait_for_function("Array.from(document.querySelectorAll('[role=dialog]')).every(el => el.getAnimations({subtree:true}).every(animation => animation.effect?.getTiming().iterations === Infinity || animation.playState !== 'running'))")
                    sheet_geometry = preview.evaluate('(el) => { const r=el.getBoundingClientRect(); return {left:r.left,right:r.right,width:r.width,scroll:el.scrollWidth,client:el.clientWidth,viewport:innerWidth,page:document.documentElement.scrollWidth,opacity:getComputedStyle(el).opacity,transform:getComputedStyle(el).transform}; }')
                    assert sheet_geometry['left'] >= -1 and sheet_geometry['right'] <= sheet_geometry['viewport'] + 1, sheet_geometry
                    assert sheet_geometry['scroll'] <= sheet_geometry['client'] + 1 and sheet_geometry['page'] <= sheet_geometry['viewport'] + 1, sheet_geometry
                    result['previewGeometry'] = sheet_geometry
                    b.screenshot(path=str(out / (mode + '-snapshot-preview.png')), full_page=True)
                    activate(preview.get_by_role('button', name='导入到我的资源库', exact=True))
                    importing = b.get_by_role('dialog', name='导入共享文件')
                    expect(importing.get_by_role('button', name='确认导入', exact=True)).to_be_enabled()
                    with b.expect_response(lambda response: response.request.method == 'POST' and response.url.endswith('/api/teacher/shared/import')) as imported_event:
                        activate(importing.get_by_role('button', name='确认导入', exact=True))
                    imported = data(imported_event.value)
                    assert imported['questions'] == {'inserted': 1, 'updated': 0}, imported
                    assert len(imported['units']) == 1 and imported['units'][0]['inserted']
                    assert imported['unitId'] != original['unitId']
                    expect(importing.get_by_role('status')).to_contain_text('题目新增 1 / 更新 0')
                    activate(importing.get_by_role('button', name='完成', exact=True))

                    # Check persisted receiver library entries and actual compiled Kernel content,
                    # not only a success response or toast.
                    units = data(receiver.request.get(BASE + '/api/teacher/library/units'))['units']
                    stored = next(unit for unit in units if unit['id'] == imported['unitId'])
                    assert stored['questionCount'] == 1 and stored['title'] == title
                    assert all(unit['id'] != original['unitId'] for unit in units)
                    student = request(receiver, '/api/students', {'displayName': '共享验收学生'}, 201, role='teacher')['value']
                    sc = context()
                    request(sc, '/api/auth/student-link-login', {'loginToken': student['loginToken']})
                    started = request(sc, '/api/kernel/runs', {'operationId': 'shared_' + key, 'spec': {'kind': 'registered', 'specId': stored['specId'], 'specVersion': stored['specVersion']}}, role='student')['value']
                    boot = data(sc.request.get(BASE + '/api/kernel/runs/' + started['run']['runId'] + '/bootstrap', headers={'x-portal': 'student'}))
                    questions = [item['publicPayload'] for item in boot['publicItems'] if item['kind'].startswith('ownclass.question.')]
                    assert len(questions) == 1 and frozen in questions[0]['stemMd'] and changed not in questions[0]['stemMd']
                    b.goto(BASE + '/t/library?tab=units')
                    b.wait_for_load_state('networkidle')
                    expect(b.get_by_role('button', name='单元信息 ' + title, exact=True)).to_be_visible()
                    b.screenshot(path=str(out / (mode + '-imported-library.png')), full_page=True)
                    dimensions = b.evaluate('({content:document.documentElement.scrollWidth, viewport:innerWidth})')
                    assert dimensions['content'] <= dimensions['viewport'] + 1, dimensions

                    # Owner deletion is a real UI action; imported receiver content survives.
                    denied = receiver.request.delete(BASE + '/api/teacher/shared/' + quote(filename))
                    assert denied.status == 403
                    a.goto(BASE + '/t/shared')
                    a.wait_for_load_state('networkidle')
                    a.get_by_role('searchbox', name='搜索共享文件').fill(key)
                    activate(a.get_by_role('button', name='删除共享文件 ' + filename, exact=True))
                    activate(a.get_by_role('alertdialog').get_by_role('button', name='确认删除', exact=True))
                    expect(a.get_by_text('已删除共享文件', exact=True)).to_be_visible()
                    filename = None
                    assert any(unit['id'] == imported['unitId'] for unit in data(receiver.request.get(BASE + '/api/teacher/library/units'))['units'])
                    # Exercise the actual ordinary ImportPage options too, after the shared
                    # round-trip. Setup only the destination; preview/commit use UI controls.
                    course = request(receiver, '/api/teacher/courses', {'title': '导入目标课程 ' + key}, 201)['data']
                    folder = request(receiver, '/api/teacher/library/folders', {'name': '导入目标文件夹 ' + key}, 201)['data']
                    section = request(receiver, '/api/teacher/courses/' + course['id'] + '/catalog', {'action': 'createFolder', 'title': '导入目标章节', 'parentId': None}, 201)['data']
                    options_md = markdown.replace('shared_' + key, 'options_' + key).replace('q_' + key, 'optq_' + key)
                    b.goto(BASE + '/t/import')
                    b.wait_for_load_state('networkidle')
                    activate(b.get_by_role('button', name='粘贴内容', exact=True))
                    b.get_by_role('textbox', name='文档内容').fill(options_md)
                    activate(b.get_by_role('button', name='加入清单', exact=True))
                    b.get_by_label('目标文件夹', exact=True).select_option(folder['id'])
                    activate(b.get_by_role('checkbox', name='同时加入课程', exact=True))
                    b.get_by_role('combobox', name='选择课程', exact=True).select_option(course['id'])
                    b.get_by_role('combobox', name='课程内位置', exact=True).select_option(section['id'])
                    activate(b.get_by_role('checkbox', name='对学生可见', exact=True))
                    activate(b.get_by_role('button', name='预览', exact=True))
                    confirm = b.get_by_role('button', name='确认导入', exact=True)
                    expect(confirm).to_be_enabled()
                    with b.expect_response(lambda response: response.request.method == 'POST' and response.url.endswith('/api/teacher/import/commit')) as options_event:
                        activate(confirm)
                    options_report = data(options_event.value)
                    assert options_report['folderId'] == folder['id'] and options_report['courseId'] == course['id']
                    b.wait_for_url('**/t/library**')
                    expect(b.get_by_text('导入完成', exact=False).first).to_be_visible()
                    listed = data(receiver.request.get(BASE + '/api/teacher/library/units'))['units']
                    option_unit = next(unit for unit in listed if unit['id'] == options_report['unitId'])
                    assert option_unit['folderId'] == folder['id'] and option_unit['questionCount'] == 1
                    catalog = data(receiver.request.get(BASE + '/api/teacher/courses/' + course['id']))['items']
                    option_item = next(item for item in catalog if item['refId'] == options_report['unitId'])
                    assert option_item['parentId'] == section['id'] and option_item['visible'] is False
                    b.screenshot(path=str(out / (mode + '-formal-import-options.png')), full_page=True)
                    assert not errors, errors
                    result.update(passed=True, observed='UI发布、冻结快照、跨教师导入、Kernel题面与删除；正式导入页文件夹/课程/章节/隐藏选项均验证')
                except Exception as error:
                    result['error'] = str(error).split('Call log:')[0]
                    for index, page in enumerate(pages):
                        try: page.screenshot(path=str(out / f'{mode}-failure-{index}.png'), full_page=True)
                        except Exception: pass
                finally:
                    if filename is not None and publisher is not None:
                        publisher.request.delete(BASE + '/api/teacher/shared/' + quote(filename))
                    for ctx in contexts: ctx.close()
                    result['pageErrors'] = errors
                    results.append(result)
                    print(json.dumps(result, ensure_ascii=True), flush=True)
        finally:
            browser.close()
            (out / 'results.json').write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding='utf-8')
    if len(results) != 2 or not all(result['passed'] for result in results):
        raise SystemExit(1)


if __name__ == '__main__':
    run()
