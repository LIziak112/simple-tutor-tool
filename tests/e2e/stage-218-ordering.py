"""Exercise the formal v3 ordering input using native keyboard and touch events."""
import json
import sys
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

case = json.load(sys.stdin)
origin = case["origin"]
assert urlsplit(origin).hostname == "127.0.0.1"

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(
        executable_path=case["chromium"], headless=True, chromium_sandbox=True
    )
    try:
        context = browser.new_context(
            service_workers="block", has_touch=case["index"] == 1,
            viewport={"width": 1400, "height": 950},
        )
        context.route("**/*", lambda route: route.continue_()
                      if route.request.url.startswith(origin + "/") else route.abort())
        for pair in case["cookie"].split("; "):
            name, value = pair.split("=", 1)
            context.add_cookies([{"name": name, "value": value, "url": origin}])
        page = context.new_page()
        page.goto(origin + "/s/assignments/" + case["assignmentId"])
        question = page.locator("#node-" + case["nodeId"])
        board = question.get_by_role("region", name="目标排序序列")
        expect(board).to_be_visible()
        fixed = board.get_by_role("listitem").first
        expect(fixed).to_contain_text("固定项")
        expect(fixed.get_by_role("button")).to_have_count(0)
        expect(question.get_by_role("textbox", name="填写答案")).to_have_count(0)
        expect(board.locator("[data-item-id]")).to_have_count(1)
        choices = question.get_by_role("region", name="候选段落")
        expect(choices.get_by_role("button")).to_have_count(5 if case["question"] == 0 else 4)
        for index, item_id in enumerate(case["selected"]):
            button = choices.locator(f'[data-candidate-id="{item_id}"]')
            if case["index"] == 1:
                button.tap()
            else:
                button.press("Enter")
            if index == 0:
                expect(page.get_by_text("草稿已存到本机", exact=True)).to_be_visible()
                page.reload()
                expect(board.locator(f'[data-item-id="{item_id}"]')).to_be_visible()
        if case["index"] == 0:
            board.get_by_role("button", name="上移第 3 项").press("Enter")
        if case["index"] == 1:
            board.get_by_role("button", name="上移第 4 项").tap()
            board.get_by_role("button", name="下移第 3 项").tap()

        def sequence():
            return board.locator("[data-item-id]").evaluate_all(
                "items => items.map(item => item.dataset.itemId)"
            )

        assert sequence() == case["sequence"]
        with page.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/commands")) as submit:
            question.get_by_role("button", name="提交本题", exact=True).click()
        assert submit.value.ok, submit.value.text()
        entries = submit.value.request.post_data_json["entries"]
        assert len(entries) == 1 and entries[0]["slotId"] == case["slotId"]
        assert entries[0]["payload"]["kind"] == "scalar"
        assert json.loads(entries[0]["payload"]["value"]) == {
            "kind": "ordering", "sequence": case["sequence"]
        }
        other = page.locator('[data-slot-renderer="ownclass.input.ordering"]').nth(1 - case["question"])
        other.locator("[data-candidate-id]").first.click()
        other_node = other.locator("xpath=ancestor::*[starts-with(@id,'node-')][1]")
        with page.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/commands")) as other_submit:
            other_node.get_by_role("button", name="提交本题", exact=True).click()
        assert other_submit.value.ok, other_submit.value.text()
        page.get_by_role("button", name="确认交卷", exact=True).click()
        expect(page.get_by_text("已交卷 · 只读", exact=True)).to_be_visible()
        page.reload()
        expect(board.locator("[data-item-id]")).to_have_count(len(case["sequence"]))
        assert sequence() == case["sequence"]
        expect(board.get_by_role("button")).to_have_count(0)
        print(f"ordering {case['index']}: accepted structured submission and read-only reload")
    finally:
        browser.close()
