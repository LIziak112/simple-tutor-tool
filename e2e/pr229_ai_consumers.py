"""Exercise the mounted #240 and #241 pages using synthetic loopback sessions."""

import json
import re
import sys
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


def put_and_read(page, path, button):
    with page.expect_response(
        lambda response: urlsplit(response.url).path == path
        and response.request.method == "PUT"
    ) as pending:
        button.click()
    response = pending.value
    assert response.ok, response.status
    return response.request.post_data_json, response.json()["data"]


def policy(page, case):
    origin = case["origin"]
    settings = "/api/teacher/ai/settings"
    override = f"/api/teacher/students/{case['studentId']}/ai-policy"
    page.goto(origin + "/t/settings?section=ai")
    guided = page.get_by_role("radio", name="仅启发", exact=True)
    expect(page.get_by_role("radio", name="开放伴学", exact=True)).to_be_checked()
    guided.check()
    save = page.get_by_role("button", name="保存 AI 设置", exact=True)
    data, receipt = put_and_read(page, settings, save)
    assert set(data) == {"defaultMode", "baseUpdatedAt"}
    assert receipt["defaultMode"] == "guided_only"
    expect(save).to_be_disabled()

    page.get_by_role("button", name="伴学提示词模板", exact=True).click()
    page.get_by_role("button", name="模板：仅启发", exact=True).click()
    page.get_by_role("textbox", name="仅启发模板正文", exact=True).fill("浏览器合成提示")
    data, receipt = put_and_read(page, settings, save)
    assert set(data) == {"promptsGuided", "baseUpdatedAt"}
    assert receipt["defaultMode"] == "guided_only"
    assert receipt["promptsGuided"] == "浏览器合成提示"
    expect(guided).to_be_checked()

    page.goto(origin + "/t/students")
    card = page.get_by_role("listitem").filter(
        has=page.locator(f'a[href="/t/students/{case["studentId"]}"]')
    )
    card.get_by_role("button", name="AI 伴学策略", exact=True).click()
    dialog = page.get_by_role("dialog")
    dialog.get_by_role("radio", name="完成后可用", exact=True).check()
    save = dialog.get_by_role("button", name="保存 AI 策略", exact=True)
    data, receipt = put_and_read(page, override, save)
    assert data == {"mode": "post_submit_only"}
    assert receipt["resolution"] == {"usable": False, "reason": "student_closed"}
    expect(dialog.get_by_text("作答中不可用（来自学生设置）", exact=False)).to_be_visible()
    dialog.get_by_role("radio", name=re.compile("^继承")).check()
    data, receipt = put_and_read(page, override, save)
    assert data == {"mode": "inherit"}
    assert receipt["resolution"] == {
        "usable": True, "mode": "guided_only", "reason": "teacher_default"
    }
    expect(dialog.get_by_text("仅启发（跟随你的默认设置）", exact=False)).to_be_visible()
    return {"settingsWrites": 2, "overrideWrites": 2}


def diagnostics(page, case, requests):
    root = "/api/student/ai/connections"
    page.goto(case["origin"] + "/s/settings/ai")
    page.get_by_role("button", name="查看配置", exact=True).click()
    page.get_by_role("button", name="测试连接", exact=True).click()
    expect(page.get_by_text("连接测试成功", exact=False)).to_be_visible()
    page.get_by_role("button", name="修改配置", exact=True).click()
    expect(page.get_by_label("API Key", exact=True)).to_have_value("")
    page.get_by_role("button", name="获取模型列表", exact=True).click()
    page.get_by_role("combobox", name="选择可用模型", exact=True).click()
    page.get_by_role("option", name="audit-model", exact=True).click()
    page.get_by_role("button", name="测试当前配置", exact=True).click()
    expect(page.get_by_text("测试通过", exact=False)).to_be_visible()
    page.once("dialog", lambda dialog: dialog.accept())
    page.get_by_role("button", name="取消修改", exact=True).click()
    page.get_by_role("button", name="查看配置", exact=True).click()
    expect(page.get_by_text("original-model", exact=True).first).to_be_visible()
    return {
        "savedTests": requests.count(("POST", f"{root}/{case['connectionId']}/test")),
        "modelLists": requests.count(("POST", f"{root}/models")),
        "draftTests": requests.count(("POST", f"{root}/probe")),
        "saves": sum(1 for method, path in requests if (path.startswith(root) and method in {"PATCH", "DELETE"})
                     or (path == root and method == "POST")),
    }


def run(browser, case):
    origin = case["origin"]
    assert urlsplit(origin).hostname == "127.0.0.1"
    with browser.new_context(service_workers="block", viewport={"width": 1280, "height": 900}) as context:
        context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(origin + "/") else route.abort())
        name, equals, value = case["cookie"].partition("=")
        assert equals and value
        context.add_cookies([{"name": name, "value": value, "url": origin}])
        page = context.new_page()
        page.set_default_timeout(9_000)
        requests = []
        page.on("request", lambda request: requests.append((request.method, urlsplit(request.url).path)))
        return policy(page, case) if case["action"] == "policy" else diagnostics(page, case, requests)


if __name__ == "__main__":
    args = json.load(sys.stdin)
    with sync_playwright() as playwright:
        with playwright.chromium.launch(executable_path=args["chromium"], headless=True) as browser:
            print(json.dumps(run(browser, args)))
