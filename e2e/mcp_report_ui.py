"""Real MCP report create/read/delete UI checks, desktop and touch, disposable loopback QA only."""
import argparse
import json
import secrets
import sys
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect

sys.path.insert(0, str(Path(__file__).resolve().parent))
from portal_acceptance import BASE, browser_for, request


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', default='reports/portal-retest/mcp-report-ui')
    parser.add_argument('--inspect-student', action='store_true')
    args = parser.parse_args()
    assert urlsplit(BASE).hostname in ('localhost', '127.0.0.1')
    output = Path(args.output)
    output.mkdir(parents=True, exist_ok=True)
    results = []
    with sync_playwright() as p:
        browser = browser_for(p)
        try:
            for mobile in (False, True):
                mode = 'touch' if mobile else 'desktop'
                contexts, errors, failed = [], [], []
                outcome = {'mode': mode, 'teacherUiPassed': False, 'studentUiPassed': False, 'passed': False}
                try:
                    def context():
                        ctx = browser.new_context(viewport={'width': 390 if mobile else 1280, 'height': 844}, is_mobile=mobile, has_touch=mobile, reduced_motion='reduce', locale='zh-CN', service_workers='block', ignore_https_errors=BASE.startswith('https:'))
                        ctx.route('**/*', lambda route: route.continue_() if urlsplit(route.request.url).netloc == urlsplit(BASE).netloc else route.abort())
                        contexts.append(ctx)
                        return ctx

                    def activate(locator):
                        locator.scroll_into_view_if_needed()
                        locator.tap() if mobile else locator.click()

                    teacher_context, student_context = context(), context()
                    key = secrets.token_hex(6)
                    request(teacher_context, '/api/auth/register-teacher', {'username': 'report_'+key, 'password': secrets.token_urlsafe(24), 'displayName': 'Synthetic report QA'}, 201)
                    learner = request(teacher_context, '/api/teacher/students', {'displayName': '报告验收学生'}, 201)['data']
                    request(student_context, '/api/auth/student-link-login', {'loginToken': learner['linkToken']})
                    if args.inspect_student:
                        page = student_context.new_page()
                        page.goto(BASE + '/s/home'); page.wait_for_load_state('networkidle')
                        outcome['studentHomeEntryCount'] = page.locator('a[href="/s/reports"]').count()
                        page.screenshot(path=str(output / (mode+'-student-home-missing.png')), full_page=True)
                        page.goto(BASE + '/s/reports'); page.wait_for_load_state('networkidle')
                        outcome['studentReportPageUrl'] = page.url
                        outcome['studentReportPageText'] = page.locator('body').inner_text()
                        page.screenshot(path=str(output / (mode+'-student-report-missing.png')), full_page=True)
                        assert outcome['studentHomeEntryCount'] > 0, 'Student home has no report entry'
                        expect(page.get_by_role('heading', name='AI 报告', exact=True)).to_be_visible()
                        outcome['studentUiPassed'] = True
                        outcome['passed'] = True
                        continue
                    token = request(teacher_context, '/api/teacher/api-token', {})['data']['token']
                    title = '报告验收 ' + key
                    report_text = '教师与学生读取同一份合成报告。' + key
                    rpc = teacher_context.request.post(BASE + '/mcp', headers={'Authorization': 'Bearer '+token, 'Accept': 'application/json, text/event-stream', 'Content-Type': 'application/json'}, data={'jsonrpc': '2.0', 'id': key, 'method': 'tools/call', 'params': {'name': 'save_report', 'arguments': {'studentId': learner['student']['id'], 'title': title, 'markdown': '# 合成学习报告\n\n'+report_text}}})
                    assert rpc.status == 200, ('MCP save_report', rpc.status)
                    payload = json.loads(next(line[6:] for line in rpc.text().splitlines() if line.startswith('data: '))) if 'text/event-stream' in rpc.headers.get('content-type', '') else rpc.json()
                    assert 'error' not in payload and not payload['result'].get('isError'), payload
                    saved = payload['result'].get('structuredContent') or json.loads(payload['result']['content'][0]['text'])
                    teacher, student = teacher_context.new_page(), student_context.new_page()
                    for page in (teacher, student):
                        page.set_default_timeout(12000)
                        page.on('pageerror', lambda error: errors.append(str(error)))
                        page.on('response', lambda response: failed.append({'url': response.url, 'status': response.status}) if response.status >= 400 and '/api/' in response.url else None)
                    teacher.goto(BASE + '/t/students/' + learner['student']['id'])
                    teacher.wait_for_load_state('networkidle')
                    (output / (mode+'-teacher-dom.txt')).write_text(teacher.locator('body').inner_text(), encoding='utf-8')
                    activate(teacher.get_by_role('button', name='AI 报告', exact=True))
                    row = teacher.locator('section[aria-label="AI 报告"] li').filter(has_text=title)
                    expect(row).to_be_visible()
                    activate(row.locator('button[aria-expanded]'))
                    expect(row.get_by_text(report_text, exact=True)).to_be_visible()
                    teacher.screenshot(path=str(output / (mode+'-teacher-detail.png')), full_page=True)
                    assert teacher.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
                    outcome['teacherDetailRead'] = True
                    student.goto(BASE + '/s/home')
                    student.wait_for_load_state('networkidle')
                    (output / (mode+'-student-home-dom.txt')).write_text(student.locator('body').inner_text(), encoding='utf-8')
                    activate(student.locator('a[href="/s/reports"]'))
                    student.wait_for_load_state('networkidle')
                    (output / (mode+'-student-report-dom.txt')).write_text(student.locator('body').inner_text(), encoding='utf-8')
                    try:
                        report_link = student.get_by_role('link').filter(has_text=title)
                        expect(report_link).to_be_visible(timeout=4000)
                        activate(report_link)
                        expect(student.get_by_role('heading', name=title, exact=True)).to_be_visible()
                        expect(student.get_by_text(report_text, exact=True)).to_be_visible()
                        student.reload()
                        expect(student.get_by_role('heading', name=title, exact=True)).to_be_visible()
                        expect(student.get_by_text(report_text, exact=True)).to_be_visible()
                        assert student.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
                        outcome['studentUiPassed'] = True
                    except Exception as error:
                        outcome['studentUiFailure'] = str(error)
                    student.screenshot(path=str(output / (mode+'-student-detail.png')), full_page=True)
                    # API reads verify persistence separately; they never count as student UI success.
                    student_api = student_context.request.get(BASE + '/api/student/reports/' + saved['id'])
                    assert student_api.status == 200
                    assert student_api.json()['data']['markdown'].endswith(report_text)
                    outcome['studentApiRead'] = True
                    activate(teacher.get_by_role('button', name='删除报告 '+title, exact=True))
                    dialog = teacher.get_by_role('dialog')
                    expect(dialog.get_by_text('删除这份报告？', exact=True)).to_be_visible()
                    activate(dialog.get_by_role('button', name='确认删除', exact=True))
                    expect(teacher.get_by_text('还没有 AI 报告', exact=True)).to_be_visible()
                    teacher.reload()
                    activate(teacher.get_by_role('button', name='AI 报告', exact=True))
                    expect(teacher.get_by_text('还没有 AI 报告', exact=True)).to_be_visible()
                    teacher.screenshot(path=str(output / (mode+'-teacher-deleted.png')), full_page=True)
                    if outcome['studentUiPassed']:
                        student.reload()
                        expect(student.get_by_role('heading', name='报告不存在或已删除', exact=True)).to_be_visible()
                        expect(student.get_by_text(report_text, exact=True)).to_have_count(0)
                        student.screenshot(path=str(output / (mode+'-student-deleted-detail.png')), full_page=True)
                        activate(student.get_by_role('link', name='返回报告列表', exact=True))
                        expect(student.get_by_text('还没有 AI 报告', exact=True)).to_be_visible()
                        expect(student.get_by_role('link').filter(has_text=title)).to_have_count(0)
                        student.reload()
                        expect(student.get_by_text('还没有 AI 报告', exact=True)).to_be_visible()
                        student.screenshot(path=str(output / (mode+'-student-deleted.png')), full_page=True)
                    for ctx, route in ((teacher_context, '/api/teacher/reports/'), (student_context, '/api/student/reports/')):
                        assert ctx.request.get(BASE + route + saved['id']).status == 404
                    assert not errors, errors
                    unexpected_failed = [row for row in failed if not (row['status'] == 404 and row['url'] == BASE + '/api/student/reports/' + saved['id'])]
                    assert not unexpected_failed, unexpected_failed
                    outcome.update({'teacherUiPassed': True, 'deletePersisted': True, 'pageErrors': errors, 'failedApi': failed})
                    outcome['passed'] = outcome['teacherUiPassed'] and outcome['studentUiPassed']
                except Exception as error:
                    outcome['error'] = str(error)
                finally:
                    results.append(outcome)
                    for ctx in contexts:
                        ctx.close()
                    (output / 'results.json').write_text(json.dumps({'base': BASE, 'results': results}, ensure_ascii=False, indent=2), encoding='utf-8')
        finally:
            browser.close()
    print(json.dumps(results, ensure_ascii=True, indent=2))
    if not all(row['passed'] for row in results):
        raise SystemExit(1)


if __name__ == '__main__':
    main()
