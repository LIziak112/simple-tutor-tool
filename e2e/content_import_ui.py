"""Real replacement and batch import workflows on desktop/touch, loopback QA only."""
import json
import re
import secrets
import sys
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect

sys.path.insert(0, str(Path(__file__).resolve().parent))
from portal_acceptance import BASE, browser_for, request


def run():
    assert urlsplit(BASE).hostname in ('localhost', '127.0.0.1')
    output = Path('reports/portal-retest') / ('content-import-production' if BASE.startswith('https:') else 'content-import-dev')
    output.mkdir(parents=True, exist_ok=True)
    results = []
    with sync_playwright() as p:
        browser = browser_for(p)
        try:
            for mobile in (False, True):
                mode = 'touch' if mobile else 'desktop'
                contexts = []
                result = {'mode': mode, 'passed': False}
                errors, failed = [], []
                try:
                    def context():
                        ctx = browser.new_context(viewport={'width': 390 if mobile else 1280, 'height': 844}, is_mobile=mobile, has_touch=mobile, reduced_motion='reduce', locale='zh-CN', service_workers='block', ignore_https_errors=BASE.startswith('https:'))
                        ctx.route('**/*', lambda route: route.continue_() if urlsplit(route.request.url).netloc == urlsplit(BASE).netloc else route.abort())
                        contexts.append(ctx)
                        return ctx

                    def activate(locator):
                        locator.tap() if mobile else locator.click()

                    def data(response):
                        assert response.status == 200, (response.url, response.status, response.text())
                        body = response.json()
                        assert body['ok'] is True, body
                        return body.get('data', body.get('value'))

                    tc, sc = context(), context()
                    key = secrets.token_hex(6)
                    request(tc, '/api/auth/register-teacher', {'username': 'import_'+key, 'password': secrets.token_urlsafe(24), 'displayName': 'Synthetic import QA'}, 201)
                    learner = request(tc, '/api/teacher/students', {'displayName': 'Synthetic import learner'}, 201)['data']
                    request(sc, '/api/auth/student-link-login', {'loginToken': learner['linkToken']})
                    course = request(tc, '/api/teacher/courses', {'name': 'Import QA course'}, 201)['data']
                    request(tc, '/api/teacher/courses/' + course['id'] + '/members', {'studentIds': [learner['student']['id']]})
                    folder = request(tc, '/api/teacher/library/folders', {'name': 'Original QA folder'}, 201)['data']
                    old_md = f'---\nkind: lesson\nunit: old_{key}\n---\n\n# 原讲练页\n\n::::question{{id=old_q type=choice difficulty=1}}\n冻结旧题 {key}\n- [x] A\n- [ ] B\n::::\n'
                    old = request(tc, '/api/teacher/import/commit', {'filename': 'original.md', 'markdown': old_md, 'folderId': folder['id'], 'addToCourse': {'courseId': course['id'], 'visible': True}})['data']
                    lecture_id = old['lectures'][0]['id']
                    attempt_url = '/api/student/lectures/' + lecture_id + '/lesson/attempt?courseId=' + course['id']
                    draft = request(sc, attempt_url, {})['data']
                    before = data(sc.request.get(BASE + '/api/kernel/runs/' + draft['runId'] + '/bootstrap'))
                    page = tc.new_page()
                    page.set_default_timeout(20000)
                    page.on('pageerror', lambda error: errors.append(str(error)))
                    page.on('response', lambda response: failed.append({'url': response.url, 'status': response.status}) if response.status >= 400 and '/api/' in response.url else None)
                    page.goto(BASE + '/t/import'); page.wait_for_load_state('networkidle')
                    activate(page.get_by_role('button', name='粘贴内容', exact=True))
                    new_md = old_md.replace('old_'+key, 'new_'+key).replace('原讲练页', '替换后的讲练页').replace('old_q', 'new_q').replace('冻结旧题', '替换后的新题')
                    page.get_by_role('textbox', name='文档内容', exact=True).fill(new_md)
                    activate(page.get_by_role('button', name='加入清单', exact=True))
                    activate(page.get_by_role('button', name=re.compile('^预览')))
                    replacement_select = page.get_by_label('替换目标', exact=True)
                    expect(replacement_select).to_be_visible()
                    with page.expect_response(lambda response: response.url.endswith('/api/teacher/import/preview') and response.request.post_data_json.get('replaceLectureId') == lecture_id) as preview_event:
                        replacement_select.select_option(lecture_id)
                    preview = data(preview_event.value)
                    assert any(action['kind'] == 'updateLecture' and action['folderName'] == 'Original QA folder' for action in preview['actions'])
                    assert any(warning['code'] == 'LESSON_EMBEDDED_UNIT_SUPERSEDED' for warning in preview['warnings'])
                    expect(page.get_by_role('button', name='确认导入', exact=True)).to_be_enabled()
                    page.screenshot(path=str(output / (mode + '-replacement-preview.png')), full_page=True)
                    activate(page.get_by_role('button', name='确认导入', exact=True))
                    dialog = page.get_by_role('dialog', name='确认替换讲练页', exact=True)
                    expect(dialog).to_contain_text('已交卷与进行中作答不受影响')
                    with page.expect_response(lambda response: response.url.endswith('/api/teacher/import/commit')) as replaced_event:
                        activate(dialog.get_by_role('button', name='确认替换', exact=True))
                    replaced = data(replaced_event.value)
                    assert replaced['lectures'][0]['id'] == lecture_id and replaced['folderId'] == folder['id']
                    assert replaced['unitId'] != old['unitId']
                    page.wait_for_url('**/t/library**')
                    after = data(sc.request.get(BASE + '/api/kernel/runs/' + draft['runId'] + '/bootstrap'))
                    assert after['publicItems'] == before['publicItems']
                    assert request(sc, attempt_url, {})['data']['runId'] == draft['runId']
                    page.goto(BASE + '/t/import'); page.wait_for_load_state('networkidle')
                    files = []
                    for ordinal in (1, 2):
                        md = f'---\nkind: practice\nunit: batch_{ordinal}_{key}\n---\n\n::::question{{id=same_q type=choice difficulty=1}}\n独立批次题 {ordinal}\n- [x] A\n- [ ] B\n::::\n'
                        files.append({'name': f'batch-{ordinal}.md', 'mimeType': 'text/markdown', 'buffer': md.encode('utf-8')})
                    page.locator('input[type=file][accept*="markdown"]').first.set_input_files(files)
                    with page.expect_response(lambda response: response.url.endswith('/api/teacher/import/preview-batch')) as batch_event:
                        activate(page.get_by_role('button', name=re.compile('^预览')))
                    batch_preview = data(batch_event.value)
                    assert len(batch_preview['files']) == 2 and all(not file['hasError'] for file in batch_preview['files'])
                    commits = []
                    page.on('response', lambda response: commits.append(response) if response.url.endswith('/api/teacher/import/commit') else None)
                    expect(page.get_by_role('button', name='导入全部', exact=True)).to_be_enabled()
                    activate(page.get_by_role('button', name='导入全部', exact=True))
                    expect(page.get_by_role('status').filter(has_text='导入完成')).to_contain_text('成功 2 / 跳过 0 / 失败 0')
                    assert len(commits) == 2
                    commit_data = [data(response) for response in commits]
                    batch_id = commits[0].request.post_data_json['batchId']
                    assert commits[1].request.post_data_json['batchId'] == batch_id
                    report = data(tc.request.get(BASE + '/api/teacher/import/batches/' + batch_id))
                    assert len(report['files']) == 2
                    assert [file['importId'] for file in report['files']] == [row['importId'] for row in commit_data]
                    assert commit_data[0]['unitId'] != commit_data[1]['unitId']
                    page.screenshot(path=str(output / (mode + '-batch-result.png')), full_page=True)
                    assert page.evaluate('document.documentElement.scrollWidth') <= page.viewport_size['width'] + 1
                    assert not failed, failed
                    assert not errors, errors
                    result.update({'passed': True, 'preservedLectureId': True, 'preservedFrozenDraft': True, 'batchFiles': 2, 'persistedReports': 2, 'pageErrors': errors, 'failedApi': failed})
                except Exception as error:
                    result['error'] = str(error)
                    raise
                finally:
                    results.append(result)
                    for ctx in contexts:
                        ctx.close()
                    (output / 'results.json').write_text(json.dumps({'base': BASE, 'results': results}, ensure_ascii=False, indent=2), encoding='utf-8')
        finally:
            browser.close()
    print(json.dumps(results, ensure_ascii=True, indent=2))


if __name__ == '__main__':
    run()
