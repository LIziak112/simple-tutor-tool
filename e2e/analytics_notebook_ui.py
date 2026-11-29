"""Real matrix and source-notebook flow, desktop and touch, disposable loopback QA only."""
import argparse
import json
import secrets
import sys
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect

sys.path.insert(0, str(Path(__file__).resolve().parent))
from portal_acceptance import BASE, browser_for, request


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--touch-only', action='store_true')
    args = parser.parse_args()
    assert urlsplit(BASE).hostname in ('localhost', '127.0.0.1')
    output = Path('reports/portal-retest') / ('analytics-notebook-production' if BASE.startswith('https:') else 'analytics-notebook-dev')
    output.mkdir(parents=True, exist_ok=True)
    results = []
    with sync_playwright() as p:
        browser = browser_for(p)
        try:
            for mobile in ((True,) if args.touch_only else (False, True)):
                mode = 'touch' if mobile else 'desktop'
                contexts = []
                errors, failed = [], []
                result = {'mode': mode, 'passed': False}
                try:
                    def context():
                        ctx = browser.new_context(viewport={'width': 390 if mobile else 1280, 'height': 844}, is_mobile=mobile, has_touch=mobile,
                                                  reduced_motion='reduce', locale='zh-CN', service_workers='block', ignore_https_errors=BASE.startswith('https:'))
                        ctx.route('**/*', lambda route: route.continue_() if urlsplit(route.request.url).netloc == urlsplit(BASE).netloc else route.abort())
                        contexts.append(ctx)
                        return ctx

                    def activate(locator):
                        locator.tap() if mobile else locator.click()

                    tc, sc = context(), context()
                    key = secrets.token_hex(6)
                    request(tc, '/api/auth/register-teacher', {'username': 'notebook_'+key, 'password': secrets.token_urlsafe(24), 'displayName': 'Synthetic notebook QA'}, 201)
                    learner = request(tc, '/api/teacher/students', {'displayName': 'Synthetic notebook learner'}, 201)['data']
                    request(sc, '/api/auth/student-link-login', {'loginToken': learner['linkToken']})
                    stem = '同源笔记题 ' + key
                    md = f'---\nkind: practice\nunit: source_{key}\ntitle: Source QA\n---\n\n::::question{{id=question_same type=choice difficulty=1}}\n{stem}\n- [x] 2\n- [ ] 3\n::::\n'
                    unit = request(tc, '/api/teacher/import/commit', {'markdown': md, 'filename': 'notebook-synthetic.md'})['data']
                    student, teacher = sc.new_page(), tc.new_page()
                    for page in (student, teacher):
                        page.set_default_timeout(15000)
                        page.on('pageerror', lambda error: errors.append(str(error)))
                        page.on('response', lambda response: failed.append({'url': response.url, 'status': response.status, 'method': response.request.method}) if response.status >= 400 and '/api/' in response.url else None)
                    titles = []
                    for ordinal in (1, 2):
                        title = '同源作业 ' + str(ordinal)
                        titles.append(title)
                        assignment = request(tc, '/api/teacher/assignments', {'title': title, 'unitIds': [unit['unitId']], 'studentIds': [learner['student']['id']]}, 201)['data']['assignments'][0]
                        student.goto(BASE + '/s/assignments/' + assignment['id'])
                        activate(student.get_by_role('button', name='开始作答', exact=True))
                        choice = student.locator('label:has(input[type=radio][value=B])')
                        expect(choice).to_be_visible(); activate(choice)
                        activate(student.get_by_role('button', name='提交本题', exact=True))
                        finish = student.get_by_role('button', name='确认交卷', exact=True)
                        expect(finish).to_be_enabled(); activate(finish)
                        expect(student.get_by_text('判定结果：incorrect', exact=True)).to_be_visible()
                    overview = tc.request.get(BASE + '/api/teacher/analytics/overview?days=all').json()['data']
                    assert len(overview['matrix']['assignmentColumns']) == 2, overview
                    assert len(overview['matrix']['cells']) == 2
                    assert all(cell['status'] == 'graded' for cell in overview['matrix']['cells'])
                    teacher.goto(BASE + '/t/insights?days=all'); teacher.wait_for_load_state('networkidle')
                    matrix = teacher.get_by_role('region', name='完成矩阵', exact=True)
                    for title in titles:
                        expect(matrix.get_by_role('columnheader').filter(has_text=title)).to_be_visible()
                    teacher.screenshot(path=str(output / (mode + '-matrix.png')), full_page=True)
                    focus = teacher.get_by_role('region', name='下节课重点', exact=True)
                    focus_geometry = focus.evaluate('(el) => ({scroll:el.scrollWidth,client:el.clientWidth,width:el.getBoundingClientRect().width,viewport:innerWidth})')
                    result['focusGeometry'] = focus_geometry
                    assert focus_geometry['scroll'] <= focus_geometry['client'] + 1, focus_geometry
                    expect(focus.get_by_text('未标注知识点', exact=True)).to_be_visible()
                    student.goto(BASE + '/s/wrong'); student.wait_for_load_state('networkidle')
                    expect(student.get_by_text('共 1 题', exact=True)).to_be_visible()
                    expect(student.get_by_text('最近作答：B · 做错 2 次', exact=True)).to_be_visible()
                    activate(student.get_by_role('link', name='查看题目笔记', exact=True))
                    expect(student.get_by_role('heading', name='题目笔记本', exact=True)).to_be_visible()
                    expect(student.get_by_role('article', name='第 2 次作答', exact=True)).to_be_visible()
                    expect(student.get_by_label('已提交证据', exact=True).get_by_text('B', exact=True)).to_be_visible()
                    activate(student.get_by_role('button', name='上一轮', exact=True))
                    expect(student.get_by_role('article', name='第 1 次作答', exact=True)).to_be_visible()
                    expect(student.get_by_text(stem, exact=True)).to_be_visible()
                    expect(student.get_by_label('已提交证据', exact=True).get_by_text('B', exact=True)).to_be_visible()
                    activate(student.get_by_role('button', name='下一轮', exact=True))
                    expect(student.get_by_role('article', name='第 2 次作答', exact=True)).to_be_visible()
                    student.screenshot(path=str(output / (mode + '-notebook.png')), full_page=True)
                    question_id = student.url.rsplit('/', 1)[-1]
                    notebook = sc.request.get(BASE + '/api/student/notebook/questions/' + question_id).json()['data']
                    assert len(notebook['rounds']) == 2
                    assert all(round['kernelEvidence']['deliveries'][0]['entries'][0]['payload']['value'] == 'B' for round in notebook['rounds'])
                    assert all(round['evidence'] is None for round in notebook['rounds'])
                    for page in (teacher, student):
                        assert page.evaluate('document.documentElement.scrollWidth') <= page.viewport_size['width'] + 1, (mode, page.url)
                    def expected_missing_chat(failure):
                        return failure['method'] == 'GET' and failure['status'] == 404 and urlsplit(failure['url']).path == '/api/v3/cognitive/chats/student_wrong_book_companion'
                    learning_failures = [failure for failure in failed if not expected_missing_chat(failure)]
                    unrelated_failures = [failure for failure in failed if expected_missing_chat(failure)]
                    assert not learning_failures, learning_failures
                    assert not errors, errors
                    result.update({'passed': True, 'assignmentColumns': 2, 'wrongQuestions': 1, 'notebookRounds': 2, 'realEvidence': True, 'pageErrors': errors, 'failedApi': learning_failures, 'unrelatedCognitiveApiFailures': unrelated_failures})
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
