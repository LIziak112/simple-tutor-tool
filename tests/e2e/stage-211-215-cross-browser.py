"""Verify the student-tool scopes and teacher reflow on the same synthetic run."""
import json
import sys
from urllib.parse import quote, urlsplit

from playwright.sync_api import expect, sync_playwright


def login(browser, origin, role, case):
    context = browser.new_context(service_workers="block", viewport={"width": 1400, "height": 950})
    context.set_default_timeout(12_000)
    context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(origin + "/") else route.abort())
    response = (
        context.request.get(f"{origin}/api/public/s/{quote(case['token'], safe='')}")
        if role == "student"
        else context.request.post(origin + "/api/public/teacher/login", data={"loginName": "wave3_teacher", "password": case["password"]})
    )
    if not response.ok:
        context.close()
        raise AssertionError(f"Synthetic {role} login failed")
    return context


def trace_in(page, surface):
    surface.scroll_into_view_if_needed()
    box = surface.bounding_box()
    assert box and box["width"] >= 40 and box["height"] >= 15
    x, y = box["x"] + box["width"] * 0.14, box["y"] + box["height"] * 0.36
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + box["width"] * 0.12, y + box["height"] * 0.20, steps=6)
    page.mouse.up()


def count_ink(canvas, region):
    bounds = region.bounding_box()
    assert bounds
    return canvas.evaluate("""(canvas, bounds) => {
        const box = canvas.getBoundingClientRect();
        const toX = x => (x - box.left) * canvas.width / box.width;
        const toY = y => (y - box.top) * canvas.height / box.height;
        const x0 = Math.max(0, Math.ceil(toX(bounds.x)));
        const y0 = Math.max(0, Math.ceil(toY(bounds.y)));
        const x1 = Math.min(canvas.width, Math.floor(toX(bounds.x + bounds.width)));
        const y1 = Math.min(canvas.height, Math.floor(toY(bounds.y + bounds.height)));
        if (x1 <= x0 || y1 <= y0) return 0;
        const pixels = canvas.getContext('2d').getImageData(x0, y0, x1 - x0, y1 - y0).data;
        let count = 0;
        for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) count++;
        return count;
    }""", bounds)


def check_teacher_placement(q):
    canvas = q.get_by_role("img", name="题干圈画画布", exact=True)
    expect(canvas).to_have_attribute("data-stroke-count", "2")
    expect(canvas).to_have_css("pointer-events", "none")
    stem = q.get_by_text("作答第 1 题", exact=True).first
    options = q.locator("li")
    a = options.filter(has_text="第一个选项").first
    b = options.filter(has_text="第二个选项").first
    a_box, b_box = a.bounding_box(), b.bounding_box()
    assert a_box and b_box
    assert b_box["y"] >= a_box["y"] + a_box["height"]
    canvas.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
    counts = [count_ink(canvas, region) for region in (stem, a, b)]
    assert counts[0] > 50 and counts[1] > 50 and counts[2] == 0, counts
    print(f"Chromium teacher rows: nontransparent stem/A/B pixels {counts}")


def check_combined_run(browser, case):
    origin = case["origin"]
    assert urlsplit(origin).hostname == "127.0.0.1"
    student = login(browser, origin, "student", case)
    teacher = None
    try:
        page = student.new_page()
        writes = []
        commands = []

        def record_write(request):
            if not request.url.startswith(origin + "/") or request.method in {"GET", "HEAD", "OPTIONS"}:
                return
            writes.append((request.method, urlsplit(request.url).path))
            if writes[-1][1].endswith("/commands") and request.method == "POST":
                commands.append(request.post_data_json)

        page.on("request", record_write)
        page.goto(origin + "/s/assignments/" + case["assignmentId"])

        material = page.locator("aside").filter(has=page.get_by_text("图书统计", exact=True)).first
        expect(material.get_by_text("（1）", exact=True)).to_be_visible()
        expect(material.get_by_text("{{slot-1}}", exact=False)).to_have_count(0)
        material.get_by_role("button", name="圈画材料", exact=True).click()
        material_canvas = material.locator("canvas[aria-label='阅读材料自由圈画层']")
        trace_in(page, material.get_by_text("第二段原文。", exact=True))
        expect(material_canvas).to_have_attribute("data-stroke-count", "1")
        expect(material.get_by_text("仅保存在本机 · 已存", exact=True)).to_be_visible()
        assert not writes, writes
        material.get_by_role("button", name="完成圈画 (1)", exact=True).click()

        q = page.locator("#node-" + case["nodes"][0])
        a = q.locator("label").filter(has_text="第一个选项").first
        radio = a.get_by_role("radio")
        expect(radio).not_to_be_checked()
        q.get_by_role("button", name="圈画", exact=True).click()
        annotation = q.get_by_role("img", name="题干圈画画布", exact=True)
        expect(annotation).to_have_css("pointer-events", "auto")
        trace_in(page, q.get_by_text("作答第 1 题", exact=True).first)
        expect(annotation).to_have_attribute("data-stroke-count", "1")
        trace_in(page, a)
        expect(annotation).to_have_attribute("data-stroke-count", "2")
        expect(q.get_by_text("题干圈画已保存", exact=True)).to_be_visible()
        page.get_by_role("button", name="完成标画", exact=True).click()
        expect(annotation).to_have_css("pointer-events", "none")
        expect(radio).not_to_be_checked()

        q.get_by_role("button", name="草稿", exact=True).click()
        paper = q.get_by_role("img", name="独立演算纸画布", exact=True)
        expect(paper).to_be_visible()
        trace_in(page, paper)
        expect(paper).to_have_attribute("data-stroke-count", "1")
        expect(q.get_by_text("本机已存 · 云端已确认 v1", exact=True)).to_be_visible()
        expect(radio).not_to_be_checked()
        with page.expect_response(
            lambda response: "/answer-drafts/" in response.url and response.request.method == "PUT"
        ) as saved:
            a.click()
            radio.blur()
        assert saved.value.ok, (saved.value.status, saved.value.text())
        expect(radio).to_be_checked()
        expect(page.get_by_text("草稿已存到本机", exact=True)).to_be_visible()
        assert not commands, commands

        page.reload()
        expect(radio).to_be_checked()
        expect(material_canvas).to_have_attribute("data-stroke-count", "1")
        q.get_by_role("button", name="圈画", exact=True).click()
        expect(annotation).to_have_attribute("data-stroke-count", "2")
        page.get_by_role("button", name="完成标画", exact=True).click()
        expect(annotation).to_have_css("pointer-events", "none")
        q.get_by_role("button", name="草稿", exact=True).click()
        expect(paper).to_have_attribute("data-stroke-count", "1")
        assert not commands, commands
        print("Chromium student: shared material （1） and 1 local stroke, 2 annotation strokes, 1 scratch stroke and selected answer survived reload; zero pre-submit commands")

        for node in case["nodes"]:
            question = page.locator("#node-" + node)
            question.locator("label").filter(has_text="第一个选项").first.click()
            question.get_by_role("button", name="提交本题", exact=True).click()
            expect(question.get_by_text("回答正确", exact=True).first).to_be_visible()

        deliveries = [command for command in commands if command["kind"] == "submit_delivery"]
        assert len(deliveries) == len(case["nodes"]), deliveries
        assert all(len(command["entries"]) == 1 and command["entries"][0]["payload"]["kind"] == "scalar"
                   for command in deliveries), deliveries
        assert not any("/artifacts" in path for _, path in writes), writes
        page.get_by_role("button", name="交卷", exact=True).click()
        expect(page.get_by_text("已交卷 · 只读", exact=True)).to_be_visible()
        records = student.request.get(origin + "/api/student/records", headers={"x-portal": "student"})
        assert records.ok
        attempt_id = next(row["attemptId"] for row in records.json()["data"]["records"] if row["runId"] == case["runId"])
        print(f"Chromium student: {len(deliveries)} single-scalar deliveries, no artifact writes from any local material stroke")

        teacher = login(browser, origin, "teacher", case)
        review = teacher.new_page()
        review.goto(origin + "/t/data/attempts/" + attempt_id)
        q = review.locator("#grade-" + case["nodes"][0])
        q.get_by_role("button", name="查看题干圈画", exact=True).click()
        check_teacher_placement(q)
        q.get_by_text("随交演算纸 · 已封存 v1 · 只读回看", exact=True).click()
        sealed = q.get_by_role("img", name="已封存演算纸原稿", exact=True)
        expect(sealed).to_have_attribute("data-stroke-count", "1")
        expect(sealed).to_have_css("pointer-events", "none")
        assert count_ink(sealed, sealed) > 0
        expect(review.locator("canvas[aria-label='阅读材料自由圈画层']")).to_have_count(0)
        print("Chromium teacher: sealed one-stroke scratch remains visible and read-only; no local material ink")
        return {"ok": True, "attemptId": attempt_id}
    finally:
        if teacher is not None:
            teacher.close()
        student.close()


def run_case(browser, payload):
    return check_combined_run(browser, payload)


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
