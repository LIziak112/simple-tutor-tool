"""Exercise the mounted #229 A portal consumers against a synthetic loopback server."""

import json
import sys
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


def browser_case(browser, case):
    origin = case["origin"]
    assert urlsplit(origin).hostname == "127.0.0.1"
    with browser.new_context(service_workers="block", viewport={"width": 1280, "height": 850}) as context:
        context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(origin + "/") else route.abort())
        name, separator, value = case["cookie"].partition("=")
        assert separator and value
        context.add_cookies([{"name": name, "value": value, "url": origin}])
        page = context.new_page()
        page.set_default_timeout(12_000)
        page.goto(origin + case["path"])
        if case["action"] == "lesson":
            redo = page.get_by_role("button", name="再做一次", exact=True)
            expect(redo).to_be_enabled()
            redo.click()
            with page.expect_response(lambda res: "/lesson/redo?" in res.url and res.request.method == "POST") as response:
                page.get_by_role("button", name="开始新一次", exact=True).click()
            assert response.value.ok, response.value.status
            expect(page).to_have_url(origin + case["runPath"])
            return response.value.request.post_data_json
        if case["action"] == "teacher":
            review = page.get_by_role("region", name="错题与存疑")
            review.get_by_role("button", name="自标不会", exact=True).click()
            expect(review.get_by_text("答对但存疑", exact=True)).to_be_visible()
            expect(review.get_by_text("答错后订正", exact=True)).to_have_count(0)
            review.get_by_role("button", name="已订正", exact=True).click()
            expect(review.get_by_text("答错后订正", exact=True)).to_be_visible()
            expect(review.get_by_text("答对但存疑", exact=True)).to_have_count(0)
            link = review.locator('a[href="/t/data/attempts/' + case["attemptId"] + '"]')
            expect(link).to_have_count(1)
            link.click()
            expect(page).to_have_url(origin + "/t/data/attempts/" + case["attemptId"])
            return {}
        if case["action"] == "course":
            page.get_by_role("tab", name="进度").click()
            table = page.get_by_role("table")
            expect(table.get_by_text("目录成员", exact=True)).to_be_visible()
            expect(table.get_by_text(case["unitTitle"], exact=True)).to_be_visible()
            expect(table.get_by_text("做对 1 / 3 题", exact=False)).to_be_visible()
            page.get_by_role("tab", name="目录").click()
            page.get_by_role("button", name="学生可见预览").click()
            preview = page.get_by_role("complementary", name="学生可见预览")
            preview.get_by_role("combobox").click()
            page.get_by_role("option", name="目录成员").click()
            expect(preview.get_by_text("目录讲义", exact=True)).to_be_visible()
            expect(preview.get_by_text(case["unitTitle"], exact=True)).to_be_visible()
            return {}
        page.get_by_text("题目复盘", exact=True).click()
        review = page.locator("details").filter(has=page.get_by_text("题目复盘", exact=True))
        row = review.get_by_role("listitem").filter(has_text=case["stem"])
        if case["action"] == "flag":
            row.get_by_role("button", name="标记存疑", exact=True).click()
            expect(row.get_by_role("button", name="取消存疑标记", exact=True)).to_be_visible()
            expect(review.get_by_role("textbox")).to_have_count(0)
        else:
            row.get_by_role("textbox").fill(case["text"])
            row.get_by_role("button", name="保存订正").click()
            expect(review.get_by_text("已保存", exact=True)).to_be_visible()
            page.reload()
            page.get_by_text("题目复盘", exact=True).click()
            expect(row.get_by_role("textbox")).to_have_value(case["text"])
            expect(review.get_by_role("button", name="标记存疑", exact=True)).to_have_count(0)
        return {}


if __name__ == "__main__":
    args = json.load(sys.stdin)
    with sync_playwright() as playwright:
        with playwright.chromium.launch(executable_path=args["chromium"], headless=True) as chromium:
            result = browser_case(chromium, args)
    print(json.dumps(result))
