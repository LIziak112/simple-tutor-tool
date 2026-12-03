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
            service_workers="block", has_touch=case.get("fixedOnly", False) or case.get("index") == 1,
            viewport={"width": 1400, "height": 950},
        )
        context.route("**/*", lambda route: route.continue_()
                      if route.request.url.startswith(origin + "/") else route.abort())
        for pair in case["cookie"].split("; "):
            name, value = pair.split("=", 1)
            context.add_cookies([{"name": name, "value": value, "url": origin}])
        page = context.new_page()
        if case.get("teacherGrade"):
            page.goto(origin + "/t/data/attempts/" + case["attemptId"])
            target = page.locator("#grade-" + case["nodeId"])
            label = "判对（人工 · 1 分）" if case["outcome"] == "correct" else "判错（人工 · 0 分）"
            with page.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/commands")) as grade:
                target.get_by_role("button", name=label, exact=True).click()
            assert grade.value.ok, grade.value.text()
            print("Teacher graded the submitted order from the normal grading page.")
            sys.exit(0)

        page.goto(origin + (case["path"] if "path" in case else "/s/assignments/" + case["assignmentId"]))
        if case.get("selfGrade") or case.get("readSelfGrade"):
            review = page.locator("#node-" + case["nodeId"]).get_by_role("region", name="排序自评")
            expect(review.get_by_text("参考顺序", exact=True)).to_be_visible()
            if case.get("readSelfGrade"):
                expect(review.get_by_role("status")).to_contain_text("已自评 错误")
                sys.exit(0)
            is_correct = case["outcome"] == "correct"
            label = "自评正确" if is_correct else "自评错误"
            with page.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/commands")) as grade:
                review.get_by_role("button", name=label, exact=True).click()
            assert grade.value.ok, grade.value.text()
            expect(review.get_by_role("status")).to_contain_text("已自评 " + ("正确" if is_correct else "错误"))
            page.reload()
            expect(review.get_by_role("status")).to_contain_text("已自评")
            print("Learner compared the released reference, self-reviewed and reloaded the recorded decision.")
            sys.exit(0)

        question = page.locator("#node-" + case["nodeId"])
        if case.get("readCourseMark"):
            expect(question.get_by_text("需要订正", exact=True).first).to_be_visible()
            expect(question.get_by_role("region", name="排序自评")).to_have_count(0)
            sys.exit(0)
        if case.get("submitOne"):
            if case["submitOne"] == "order":
                question.locator('[data-candidate-id="it-4"]').press("Enter")
            else:
                question.get_by_text("乙", exact=True).click()
            with page.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/commands")) as sent:
                question.get_by_role("button", name="提交本题", exact=True).click()
            assert sent.value.ok, sent.value.text()
            with page.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/submit")) as settled:
                page.get_by_role("button", name="确认交卷", exact=True).click()
            assert settled.value.ok, settled.value.text()
            if "expectScoreAuto" in case:
                score = settled.value.json()["data"]["scoreAuto"]
                assert score == case["expectScoreAuto"], f"Host scoreAuto {score!r} != {case['expectScoreAuto']!r}"
            expect(page.get_by_text("已交卷 · 只读", exact=True)).to_be_visible()
            sys.exit(0)
        board = question.get_by_role("region", name="目标排序序列")
        expect(board).to_be_visible()
        expect(question.get_by_role("region", name="排序自评")).to_have_count(0)
        if case.get("fixedOnly"):
            expect(board.get_by_role("listitem")).to_have_count(5)
            expect(board.get_by_text("固定项", exact=True)).to_have_count(5)
            expect(board.get_by_role("button")).to_have_count(0)
            spare = question.locator('[data-candidate-id="it-6"]')
            expect(spare).to_be_disabled()
            spare.press("Enter")
            spare.tap(force=True)
            expect(board.locator("[data-item-id]")).to_have_count(5)
            with page.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/commands")) as sent:
                question.get_by_role("button", name="提交本题", exact=True).click()
            assert sent.value.ok, sent.value.text()
            value = sent.value.request.post_data_json["entries"][0]["payload"]["value"]
            assert value, "Fixed-only submission sent an empty scalar"
            assert json.loads(value) == {"kind": "ordering", "sequence": case["sequence"]}
            page.get_by_role("button", name="确认交卷", exact=True).click()
            expect(page.get_by_text("已交卷 · 只读", exact=True)).to_be_visible()
            page.reload()
            expect(board.locator("[data-item-id]")).to_have_count(len(case["sequence"]))
            assert board.locator("[data-item-id]").evaluate_all("items => items.map(item => item.dataset.itemId)") == case["sequence"]
            print("Explicit zero: five fixed rows, no added candidate, structured submission and reload.")
            sys.exit(0)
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
        if case["index"] != 2:
            other.locator("[data-candidate-id]").first.click()
        other_node = other.locator("xpath=ancestor::*[starts-with(@id,'node-')][1]")
        with page.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/commands")) as other_submit:
            other_node.get_by_role("button", name="提交本题", exact=True).click()
        assert other_submit.value.ok, other_submit.value.text()
        if case["index"] == 2:
            assert other_submit.value.request.post_data_json["entries"][0]["payload"] == {"kind": "scalar", "value": ""}
        page.get_by_role("button", name="确认交卷", exact=True).click()
        expect(page.get_by_text("已交卷 · 只读", exact=True)).to_be_visible()
        page.reload()
        expect(board.locator("[data-item-id]")).to_have_count(len(case["sequence"]))
        assert sequence() == case["sequence"]
        expect(board.get_by_role("button")).to_have_count(0)
        print(f"ordering {case['index']}: accepted structured submission and read-only reload")
    finally:
        browser.close()
