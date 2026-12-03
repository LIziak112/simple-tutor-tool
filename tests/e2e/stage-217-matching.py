"""Check the normal #217 workspaces against an isolated loopback server."""
import json
import os
import sys
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


def check_student(context, case):
    origin = case["origin"]
    page = context.new_page()
    requests = []
    page.on("request", lambda request: requests.append(urlsplit(request.url).path))
    page.goto(origin + "/s/assignments/" + case["assignmentId"])
    question = page.locator("#node-" + case["nodeId"])
    expect(question.get_by_role("button", name="提交本题", exact=True)).to_be_visible()
    pool = question.get_by_role("region", name="配对候选项池", exact=True)
    expect(pool.get_by_role("listitem")).to_have_count(7)
    expect(pool.get_by_text("During deep sleep", exact=False)).to_be_visible()
    expect(question.get_by_role("combobox")).to_have_count(5)
    expect(question.get_by_role("textbox", name="填写答案", exact=True)).to_have_count(0)

    def slot(n):
        return question.get_by_role("combobox", name=f"第 {n} 空配对选择", exact=True)

    expect(slot(3)).to_have_value("opt-7")
    with page.expect_response(
        lambda response: "/answer-drafts/" in response.url and response.request.method == "PUT"
    ) as saved:
        slot(1).select_option(case["submittedPairs"]["slot-1"])
        slot(1).blur()
    assert saved.value.ok, (saved.value.status, saved.value.text(), saved.value.request.post_data_json)
    expect(slot(2).locator('option[value="opt-2"]')).to_be_disabled()
    expect(page.get_by_text("草稿已存到本机", exact=True)).to_be_visible()
    page.reload()
    expect(slot(1)).to_have_value(case["submittedPairs"]["slot-1"])
    expect(slot(2)).to_have_value("")
    assert not any(path.endswith("/commands") for path in requests)

    for n in range(2, 6):
        slot(n).select_option(case["submittedPairs"][f"slot-{n}"])
    with page.expect_response(lambda response: response.url.endswith("/commands")) as submit:
        question.get_by_role("button", name="提交本题", exact=True).click()
    assert submit.value.ok
    entries = submit.value.request.post_data_json["entries"]
    assert len(entries) == 1 and entries[0]["slotId"] == case["slotId"]
    assert entries[0]["payload"]["kind"] == "scalar"
    assert json.loads(entries[0]["payload"]["value"]) == {
        "kind": "matching", "pairs": case["submittedPairs"],
    }
    page.get_by_role("button", name="确认交卷", exact=True).click()
    expect(page.get_by_text("已交卷 · 只读", exact=True)).to_be_visible()
    assert not any(path == "/api/v3/drafts" or path.startswith("/api/v3/drafts/") for path in requests), requests
    print("Chromium student: seven candidates and five selects, non-repeat, partial reload, exact scalar and whole-paper submission")


def check_teacher(context, case):
    page = context.new_page()
    page.goto(case["origin"] + "/t/data/attempts/" + case["attemptId"])
    question = page.locator("#grade-" + case["nodeId"])
    expect(question.get_by_text("待人工批改", exact=True)).to_be_visible()
    expect(question.get_by_text("第 1 空 = A ten-minute nap", exact=False)).to_be_visible()
    expect(question.get_by_text("第 2 空 = During deep sleep", exact=False)).to_be_visible()
    expect(question.get_by_text("第 1 空 = During deep sleep", exact=False)).to_be_visible()
    question.get_by_role("button", name="查看题干圈画", exact=True).click()
    expect(question.get_by_text("旧稿原底图 · 只读回看", exact=True)).to_be_visible()
    expect(question.get_by_role("img", name="旧稿题干原底图", exact=True)).to_be_visible()
    ink = question.get_by_role("img", name="旧稿圈画笔迹", exact=True)
    expect(ink).to_have_attribute("data-stroke-count", "1")
    expect(ink).to_have_css("pointer-events", "none")
    print("Chromium teacher after restart: stable-ID student/reference labels, pending review, original base and one read-only stroke")


if __name__ == "__main__":
    case = json.load(sys.stdin)
    origin = case["origin"]
    assert urlsplit(origin).hostname == "127.0.0.1"
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True, executable_path=os.environ.get("CHROMIUM", "/usr/bin/chromium"))
        context = browser.new_context(service_workers="block", viewport={"width": 1400, "height": 950})
        context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(origin + "/") else route.abort())
        try:
            if case["phase"] == "student":
                assert context.request.post(origin + "/api/auth/student-link-login", data=case["studentLogin"]).ok
                check_student(context, case)
            else:
                assert context.request.post(origin + "/api/public/teacher/login", data=case["teacherLogin"]).ok
                check_teacher(context, case)
        finally:
            browser.close()
