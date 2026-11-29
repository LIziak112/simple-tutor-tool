"""Real management and preference operations on disposable loopback QA only."""
import json
import re
import secrets
import sys
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect

sys.path.insert(0, str(Path(__file__).resolve().parent))
from portal_acceptance import BASE, browser_for, request


def main():
    assert BASE in ('http://127.0.0.1:15173', 'https://localhost:15174')
    out = Path('reports/portal-retest/management-' + ('production' if BASE.startswith('https:') else 'dev'))
    out.mkdir(parents=True, exist_ok=True)
    results = []
    with sync_playwright() as p:
        browser = browser_for(p)
        try:
            for mobile in (False, True):
                mode = 'touch' if mobile else 'desktop'
                contexts = []
                def context():
                    ctx = browser.new_context(viewport={'width': 390 if mobile else 1280, 'height': 844}, is_mobile=mobile, has_touch=mobile, locale='zh-CN', reduced_motion='reduce', service_workers='block', ignore_https_errors=BASE.startswith('https:'))
                    ctx.route('**/*', lambda route: route.continue_() if urlsplit(route.request.url).netloc == urlsplit(BASE).netloc else route.abort())
                    contexts.append(ctx)
                    return ctx
                tc, sc = context(), context()
                t, s = tc.new_page(), sc.new_page()
                errors = []
                for page in (t, s):
                    page.set_default_timeout(10000)
                    page.on('pageerror', lambda error: errors.append(str(error)))
                def go(page, path):
                    page.goto(BASE + path)
                    page.wait_for_load_state('networkidle')
                def activate(locator):
                    locator.scroll_into_view_if_needed()
                    locator.tap() if mobile else locator.click()
                def check(name, fn):
                    item = {'mode': mode, 'operation': name, 'passed': False}
                    try:
                        fn()
                        item['passed'] = True
                    except Exception as error:
                        item['error'] = str(error).split('Call log:')[0][:700]
                    results.append(item)
                    print(json.dumps(item, ensure_ascii=True), flush=True)
                key = secrets.token_hex(6)
                name, course_name = '管理验收学生 ' + key, '管理验收课程 ' + key
                login, password = 'manage_student_' + key, 'synthetic-initial-password123'
                request(tc, '/api/auth/register-teacher', {'username': 'manage_' + key, 'password': 'synthetic-teacher-password123', 'displayName': 'Management QA'}, 201)
                student = request(tc, '/api/teacher/students', {'displayName': name, 'loginName': login, 'password': password}, 201)['data']
                course = request(tc, '/api/teacher/courses', {'name': course_name}, 201)['data']
                request(sc, '/api/auth/student-link-login', {'loginToken': student['linkToken']})
                sid = student['student']['id']
                def student_card():
                    return t.locator('li').filter(has=t.get_by_role('link', name=name, exact=True))
                def manage_courses(join):
                    go(t, '/t/students')
                    activate(student_card().get_by_role('button', name='管理课程', exact=True))
                    dialog = t.get_by_role('dialog')
                    option = dialog.get_by_role('checkbox', name=re.compile(re.escape(course_name)))
                    if option.is_checked() != join:
                        activate(option)
                    activate(dialog.get_by_role('button', name='保存', exact=True))
                    expect(dialog).not_to_be_visible()
                    t.reload()
                    if join:
                        expect(student_card().get_by_text(course_name, exact=True)).to_be_visible()
                    else:
                        expect(student_card().get_by_text(course_name, exact=True)).to_have_count(0)
                    go(s, '/s/courses')
                    if join:
                        expect(s.get_by_text(course_name, exact=True)).to_be_visible()
                    else:
                        expect(s.get_by_text(course_name, exact=True)).to_have_count(0)
                check('课程成员加入，教师重载与学生回读', lambda: manage_courses(True))
                def course_archive():
                    go(t, '/t/courses')
                    card = t.locator('li').filter(has_text=course_name)
                    activate(card.get_by_role('button', name='归档', exact=True))
                    expect(t.get_by_text(course_name, exact=True)).to_have_count(0)
                    activate(t.get_by_role('button', name='查看已归档', exact=True))
                    expect(t.get_by_text(course_name, exact=True)).to_be_visible()
                    go(s, '/s/courses')
                    expect(s.get_by_text(course_name, exact=True)).to_have_count(0)
                    activate(card.get_by_role('button', name='恢复', exact=True))
                    expect(t.get_by_text(course_name, exact=True)).to_have_count(0)
                    activate(t.get_by_role('button', name='只看未归档', exact=True))
                    expect(t.get_by_text(course_name, exact=True)).to_be_visible()
                    go(s, '/s/courses')
                    expect(s.get_by_text(course_name, exact=True)).to_be_visible()
                check('归档并恢复课程，学生可见性同步', course_archive)
                check('移出课程，教师重载与学生不可见', lambda: manage_courses(False))
                def course_delete():
                    go(t, '/t/courses')
                    activate(t.locator('li').filter(has_text=course_name).get_by_role('button', name='删除', exact=True))
                    dialog = t.get_by_role('dialog')
                    activate(dialog.get_by_role('button', name='确认删除', exact=True))
                    expect(dialog).not_to_be_visible()
                    t.reload()
                    expect(t.get_by_text(course_name, exact=True)).to_have_count(0)
                    value = tc.request.get(BASE + '/api/teacher/courses').json()
                    assert not any(item['id'] == course['id'] for item in value['data']['courses'])
                check('删除无作答课程并核对服务器', course_delete)
                def reset_password():
                    nonlocal password
                    go(t, '/t/students')
                    activate(student_card().get_by_role('button', name='重置密码', exact=True))
                    dialog = t.get_by_role('dialog')
                    expect(dialog.get_by_role('heading', name=name+' 的新密码', exact=True)).to_be_visible()
                    new_password = dialog.locator('p.font-mono').inner_text()
                    activate(dialog.get_by_role('button', name='完成', exact=True))
                    expect(dialog).not_to_be_visible()
                    auth = context()
                    denied = auth.request.post(BASE + '/api/public/student/login', data={'loginName': login, 'password': password})
                    assert denied.status in (401, 403), 'old password accepted after reset'
                    accepted = auth.request.post(BASE + '/api/public/student/login', data={'loginName': login, 'password': new_password})
                    assert accepted.status == 200, ('new password rejected', accepted.status)
                    password = new_password
                check('重置学生密码，新密码可用旧密码失效', reset_password)
                def password_toggle():
                    go(t, '/t/students')
                    activate(student_card().get_by_role('button', name='密码登录：已开启', exact=True))
                    expect(student_card().get_by_role('button', name='密码登录：已关闭', exact=True)).to_be_visible()
                    t.reload()
                    expect(student_card().get_by_role('button', name='密码登录：已关闭', exact=True)).to_be_visible()
                    auth = context()
                    response = auth.request.post(BASE + '/api/public/student/login', data={'loginName': login, 'password': password})
                    try:
                        assert response.status in (401, 403), 'disabled password login still authenticates: '+str(response.status)
                    finally:
                        activate(student_card().get_by_role('button', name='密码登录：已关闭', exact=True))
                        expect(student_card().get_by_role('button', name='密码登录：已开启', exact=True)).to_be_visible()
                check('关闭密码登录，新的登录请求被拒绝', password_toggle)
                def reset_link():
                    go(t, '/t/students')
                    activate(student_card().get_by_role('button', name='重置链接', exact=True))
                    dialog = t.get_by_role('dialog')
                    expect(dialog.get_by_role('heading', name=name+' 的新专属链接', exact=True)).to_be_visible()
                    new_link = dialog.locator('p.font-mono').inner_text()
                    token = urlsplit(new_link).path.rsplit('/', 1)[-1]
                    activate(dialog.get_by_role('button', name='完成', exact=True))
                    expect(dialog).not_to_be_visible()
                    auth = context()
                    old = auth.request.get(BASE + '/api/public/s/' + student['linkToken'])
                    assert old.status in (401, 403, 404), 'old link accepted after rotation'
                    new = auth.request.get(BASE + '/api/public/s/' + token)
                    assert new.status == 200, ('new link failed', new.status)
                    student['linkToken'] = token
                check('重置学生链接，新链接可用旧链接失效', reset_link)
                def link_toggle():
                    go(t, '/t/students')
                    activate(student_card().get_by_role('button', name='专属链接：已开启', exact=True))
                    expect(student_card().get_by_role('button', name='专属链接：已关闭', exact=True)).to_be_visible()
                    auth = context()
                    response = auth.request.get(BASE + '/api/public/s/' + student['linkToken'])
                    try:
                        assert response.status in (401, 403, 404), 'disabled link login still authenticates: '+str(response.status)
                    finally:
                        activate(student_card().get_by_role('button', name='专属链接：已关闭', exact=True))
                        expect(student_card().get_by_role('button', name='专属链接：已开启', exact=True)).to_be_visible()
                check('关闭专属链接，新的登录请求被拒绝', link_toggle)
                def student_archive():
                    go(t, '/t/students')
                    activate(student_card().get_by_role('button', name='归档', exact=True))
                    expect(t.get_by_role('link', name=name, exact=True)).to_have_count(0)
                    activate(t.get_by_role('button', name='显示已归档', exact=True))
                    expect(t.get_by_role('link', name=name, exact=True)).to_be_visible()
                    activate(student_card().get_by_role('button', name='取消归档', exact=True))
                    activate(t.get_by_role('button', name='只看未归档', exact=True))
                    t.reload()
                    expect(t.get_by_role('link', name=name, exact=True)).to_be_visible()
                check('归档及恢复学生，列表重载', student_archive)
                def preferences():
                    request(sc, '/api/public/student/login', {'loginName': login, 'password': password})
                    go(s, '/s/settings')
                    activate(s.locator('label:has(input[name="practice-default-layout"][value="single"])'))
                    activate(s.locator('label:has(input[name="practice-default-feedback"][value="after_attempt"])'))
                    activate(s.get_by_role('button', name='保存做题方式', exact=True))
                    expect(s.get_by_text('做题方式已保存', exact=True)).to_be_visible()
                    activate(s.locator('input[name="ai-display-layout"][value="dialog"]'))
                    activate(s.get_by_role('button', name='保存显示方式', exact=True))
                    expect(s.get_by_text('显示方式已保存', exact=True)).to_be_visible()
                    s.reload()
                    expect(s.locator('input[name="practice-default-layout"][value="single"]')).to_be_checked()
                    expect(s.locator('input[name="practice-default-feedback"][value="after_attempt"]')).to_be_checked()
                    expect(s.locator('input[name="ai-display-layout"][value="dialog"]')).to_be_checked()
                    width = 390 if mobile else 1280
                    assert s.evaluate('document.documentElement.scrollWidth') <= width + 1
                    s.screenshot(path=str(out / (mode+'-preferences.png')), full_page=True)
                check('保存做题及AI显示偏好，刷新回读', preferences)
                results.append({'mode': mode, 'operation': '浏览器运行时错误', 'passed': not errors, 'errors': errors})
                for ctx in contexts:
                    ctx.close()
        finally:
            browser.close()
            (out / 'results.json').write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding='utf8')
    if any(not item['passed'] for item in results):
        raise SystemExit(1)


if __name__ == '__main__':
    main()
