"""Exercise queued #211 writes on a real synthetic student workbench."""
import json
from pathlib import Path
from runpy import run_path
import sys
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

helpers = run_path(str(Path(__file__).with_name("stage-211-215-cross-browser.py")))
login, trace_in, count_ink = (helpers[name] for name in ("login", "trace_in", "count_ink"))


def check(browser, case):
    origin = case["origin"]
    assert urlsplit(origin).hostname == "127.0.0.1"
    student = login(browser, origin, "student", case)
    try:
        page = student.new_page()
        page.goto(origin + "/s/assignments/" + case["assignmentId"])
        first, second, neighbor = case["nodes"][:3]
        writes = []
        commands = []
        blocked = set()

        def record(request):
            path = urlsplit(request.url).path
            if request.method != "POST":
                return
            if path.startswith("/api/v3/annotations/"):
                writes.append((path.rsplit("/", 1)[-1], request.post_data_json))
            if path.endswith("/commands"):
                commands.append(request.post_data_json)

        def annotation_route(route):
            node = urlsplit(route.request.url).path.rsplit("/", 1)[-1]
            if node in blocked:
                route.abort("internetdisconnected")
            else:
                route.continue_()

        page.on("request", record)
        page.route("**/api/v3/annotations/**", annotation_route)

        def card(node):
            return page.locator("#node-" + node)

        def open_ink(node):
            q = card(node)
            trigger = q.locator('[data-tool-trigger="ownclass.annotation"] button').first
            if trigger.get_attribute("aria-pressed") != "true":
                trigger.click()
            expect(page.get_by_role("toolbar", name="题干圈画工具栏", exact=True)).to_be_visible()
            expect(page.get_by_role("button", name="完成标画", exact=True)).to_be_visible()
            return q, q.get_by_role("img", name="题干圈画画布", exact=True)

        def close_ink():
            page.get_by_role("button", name="完成标画", exact=True).click()
            expect(page.get_by_role("toolbar", name="题干圈画工具栏", exact=True)).to_have_count(0)

        def get_saved(node):
            response = student.request.get(
                f"{origin}/api/v3/annotations/{case['runId']}/{node}", headers={"x-portal": "student"})
            assert response.ok
            return response.json()["value"]

        def local_pending(q):
            expect(q.get_by_text("本机已存 · 待云端确认", exact=True)).to_be_visible()
            expect(q.get_by_role("button", name="重试保存圈画", exact=True)).to_be_visible()

        def write_pair(node, number, reload_offline):
            q, layer = open_ink(node)
            expect(layer).to_have_attribute("data-stroke-count", "0")
            stem = q.get_by_text(f"作答第 {number} 题", exact=True).first
            option = q.locator("[data-question-ink-anchor]").filter(has_text="第一个选项").first
            trace_in(page, stem)
            expect(q.get_by_text("题干圈画已保存", exact=True)).to_be_visible()
            assert get_saved(node)["revision"] == 1

            blocked.add(node)
            if not reload_offline:
                student.set_offline(True)
            trace_in(page, option)
            expect(layer).to_have_attribute("data-stroke-count", "2")
            local_pending(q)
            if reload_offline:
                page.reload()
                q, layer = open_ink(node)
                expect(layer).to_have_attribute("data-stroke-count", "2")
                local_pending(q)
                assert count_ink(layer, option) > 0
                assert get_saved(node)["revision"] == 1
                other_question, other_layer = open_ink(neighbor)
                expect(other_layer).to_have_attribute("data-stroke-count", "0")
                expect(other_question.get_by_text("本机已存 · 待云端确认")).to_have_count(0)
                assert get_saved(neighbor)["revision"] == 0
                close_ink()
                q, layer = open_ink(node)
                expect(layer).to_have_attribute("data-stroke-count", "2")
                local_pending(q)
                blocked.remove(node)
                q.get_by_role("button", name="重试保存圈画", exact=True).click()
            else:
                student.set_offline(False)
                page.reload()
                assert get_saved(node)["revision"] == 1
                blocked.remove(node)
                q, layer = open_ink(node)

            expect(q.get_by_text("题干圈画已保存", exact=True)).to_be_visible()
            expect(layer).to_have_attribute("data-stroke-count", "2")
            assert count_ink(layer, stem) > 0 and count_ink(layer, option) > 0
            assert get_saved(node)["revision"] == 2
            attempted = [body for ident, body in writes if ident == node and body["expectedRevision"] == 1]
            assert len(attempted) >= 2, attempted
            assert all(body == attempted[0] for body in attempted), attempted
            expect(q.get_by_text("本机已存 · 待云端确认", exact=True)).to_have_count(0)
            print(f"Chromium q{number}: refresh {'before' if reload_offline else 'after'} reconnect; old cloud GET did not replace local ink; replayed one exact mutation, persisted revision 2")
            close_ink()

        write_pair(first, 1, reload_offline=True)
        write_pair(second, 2, reload_offline=False)

        q, layer = open_ink(first)
        expect(layer).to_have_attribute("data-stroke-count", "2")
        blocked.add(first)
        page.get_by_role("button", name="更多标画操作", exact=True).click()
        page.get_by_role("menuitem", name="清空标画", exact=True).click()
        page.get_by_role("button", name="确认清空", exact=True).click()
        local_pending(q)
        page.reload()
        q, layer = open_ink(first)
        local_pending(q)
        expect(layer).to_have_count(0)
        assert get_saved(first)["revision"] == 2
        blocked.remove(first)
        q.get_by_role("button", name="重试保存圈画", exact=True).click()
        expect(q.get_by_text("题干圈画已保存", exact=True)).to_be_visible()
        expect(layer).to_have_attribute("data-stroke-count", "0")
        saved_after_clear = get_saved(first)
        saved_strokes = saved_after_clear["draft"]["strokes"]
        assert (
            saved_after_clear["revision"] == 3
            and len(saved_strokes) == 2
            and all(stroke.get("deleted") is True for stroke in saved_strokes)
        ), saved_after_clear
        print("Chromium: pending empty snapshot hid the old cloud strokes; explicit tombstone clear persisted at revision 3")

        assert student.request.get(origin + "/api/public/s/wave3-synthetic-other").ok
        page.goto(origin + "/s/runs/" + case["otherRunId"])
        other_question, other_layer = open_ink(case["otherNodeId"])
        expect(other_layer).to_have_attribute("data-stroke-count", "0")
        expect(other_question.get_by_text("本机已存 · 待云端确认")).to_have_count(0)
        assert not commands, commands
        print("Chromium: neighboring question and alternate account stayed blank; zero submission commands")
        return {"ok": True}
    finally:
        student.close()


def run_case(browser, payload):
    return check(browser, payload)


if __name__ == "__main__":
    case = json.load(sys.stdin)
    assert urlsplit(case["origin"]).hostname == "127.0.0.1"
    with sync_playwright() as playwright:
        launch_opts = {"headless": True}
        if case.get("chromium"):
            launch_opts["executable_path"] = case["chromium"]
        browser = playwright.chromium.launch(**launch_opts)
        try:
            run_case(browser, case)
        finally:
            browser.close()
