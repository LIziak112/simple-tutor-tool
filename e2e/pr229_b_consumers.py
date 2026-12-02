"""Exercise mounted #229 B consumers on a synthetic loopback server."""

import json
import re
import sys
from urllib.parse import quote, urlsplit

from playwright.sync_api import expect, sync_playwright


def login(page, origin, account):
    page.goto(origin + "/p/login")
    page.get_by_label("登录名").fill(account["loginName"])
    page.get_by_label("密码", exact=True).fill(account["password"])
    page.get_by_role("button", name="登录", exact=True).click()
    expect(page).to_have_url(re.compile(re.escape(origin) + r"/p/learn(?:/home)?$"))


def mounted(browser, case):
    origin = case["origin"]
    assert urlsplit(origin).hostname == "127.0.0.1"
    old = []
    starts = []
    with browser.new_context(service_workers="block", viewport={"width": 1280, "height": 850}) as context:
        context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(origin + "/") else route.abort())
        page = context.new_page()
        page.set_default_timeout(15_000)
        if case["action"] == "library":
            cookie = case["cookie"].split("=", 1)
            context.add_cookies([{"name": cookie[0], "value": cookie[1], "url": origin}])
            page.goto(origin + "/t/library")
            page.get_by_role("tab", name="讲义库").click()
            expect(page.get_by_text("编目甲讲义", exact=True)).to_be_visible()
            expect(page.get_by_text(re.compile(r"被 1 个课程引用"))).to_be_visible()
            search = page.get_by_label("搜索资源库")
            search.fill("乙讲义")
            expect(page.get_by_text("编目乙讲义", exact=True)).to_be_visible()
            expect(page.get_by_text("编目甲讲义", exact=True)).to_have_count(0)
            page.get_by_role("checkbox", name="选择讲义 编目乙讲义").check()
            page.get_by_role("button", name="加入课程…").click()
            expect(page.get_by_text("编目引用课程", exact=True)).to_be_visible()
            page.keyboard.press("Escape")
            page.get_by_role("button", name="编辑讲义 编目乙讲义").click()
            expect(page.get_by_text("未分类正文", exact=False).first).to_be_visible()
            return {}
        login(page, origin, case)
        unit_path = f"/p/learn/courses/{case['courseId']}/units/{case['unitId']}"
        old_unit_path = unit_path.replace("/p/learn/", "/api/student/")
        record_list = origin + "/p/learn/records"

        def record_request(request):
            path = urlsplit(request.url).path
            if request.method == "GET" and (path == old_unit_path or re.fullmatch(r"/api/student/attempts/[^/]+", path)):
                old.append(path)
            if request.method == "POST" and path == old_unit_path + "/attempt":
                starts.append(path)

        page.on("request", record_request)
        if case["action"] == "personal-start":
            page.get_by_role("link", name=re.compile(case["emptyName"])).first.click()
            page.get_by_role("link", name=re.compile("personal_empty")).click()
            try:
                expect(page.get_by_text("未开始", exact=True)).to_be_visible()
            except AssertionError:
                print(page.locator("body").aria_snapshot(timeout=1000), file=sys.stderr)
                print(urlsplit(page.url).path, file=sys.stderr)
                raise
            expect(page.get_by_text("第 1 次作答", exact=True)).to_have_count(0)
            assert len(starts) == 0
            page.goto(origin + "/p/learn")
            page.get_by_role("link", name=re.compile("个人工作台课程")).first.click()
            page.get_by_role("link", name=re.compile(case["unitLabel"])).click()
            expect(page).to_have_url(origin + unit_path)
            expect(page.get_by_text("未开始", exact=True)).to_be_visible()
            with page.expect_response(lambda r: r.url == origin + old_unit_path + "/attempt" and r.request.method == "POST") as opened:
                page.get_by_role("button", name="开始练习", exact=True).click()
            assert opened.value.ok
            attempt = opened.value.json()["data"]
            expect(page.get_by_text("本人工作台合成题", exact=True)).to_be_visible()
            expect(page.get_by_role("button", name="确认交卷", exact=True)).to_be_disabled()
            page.reload()
            expect(page.get_by_role("button", name="继续作答", exact=True)).to_be_visible()
            with page.expect_response(lambda r: r.url == origin + old_unit_path + "/attempt" and r.request.method == "POST") as resumed:
                page.get_by_role("button", name="继续作答", exact=True).click()
            assert resumed.value.json()["data"]["runId"] == attempt["runId"]
            page.locator("label").filter(has=page.get_by_role("radio", name="甲")).click()
            page.get_by_role("button", name="提交本题", exact=True).click()
            confirm = page.get_by_role("button", name="确认交卷", exact=True)
            expect(confirm).to_be_enabled()
            confirm.click()
            expect(page.get_by_text("已交卷，当前为只读结果", exact=True)).to_be_visible()
            page.get_by_role("link", name="返回课程目录", exact=True).click()
            expect(page).to_have_url(origin + f"/p/learn/courses/{case['courseId']}")
            page.get_by_role("link", name=re.compile(case["unitLabel"])).click()
            expect(page.get_by_text("已交卷", exact=True)).to_be_visible()
            assert len(starts) == 2
        else:
            attempt = {"attemptId": case["attemptId"]}
        page.goto(record_list)
        page.get_by_role("link", name=re.compile("查看结果.*personal_workspace")).click()
        expected_path = "/p/learn/attempts/" + quote(attempt["attemptId"])
        expect(page).to_have_url(re.compile(re.escape(origin + expected_path) + r"\?"))
        expect(page.get_by_text("本人工作台合成题", exact=True)).to_be_visible()
        expect(page.get_by_text("回答正确", exact=True).first).to_be_visible()
        page.reload()
        expect(page.get_by_text("本人工作台合成题", exact=True)).to_be_visible()
        page.get_by_role("link", name="返回记录", exact=True).click()
        expect(page).to_have_url(re.compile(re.escape(record_list) + r"(?:\?.*)?$"))
        assert not old
        if case["action"] == "personal-restart":
            assert not starts
            page.get_by_role("button", name="退出登录", exact=True).click()
            expect(page).to_have_url(re.compile(re.escape(origin + "/p/login")))
            login(page, origin, case["other"])
            page.goto(origin + expected_path)
            expect(page.get_by_role("alert").get_by_text(re.compile("不存在或无权访问"))).to_be_visible()
            expect(page.get_by_text("本人工作台合成题", exact=True)).to_have_count(0)
            page.goto(record_list)
            expect(page.get_by_role("link", name=re.compile("查看结果.*personal_workspace"))).to_have_count(0)
        return attempt


if __name__ == "__main__":
    args = json.load(sys.stdin)
    with sync_playwright() as playwright:
        with playwright.chromium.launch(executable_path=args["chromium"], headless=True) as browser:
            result = mounted(browser, args)
    print(json.dumps(result))
