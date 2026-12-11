"""Probe the ordinary formal-answer page with real pointer strokes."""

import json
import re
import sys
from urllib.parse import quote, urlsplit

from playwright.sync_api import expect, sync_playwright


def ensure_formal_pad_open(question):
    btn = question.get_by_role("button", name="手写", exact=True)
    btn.wait_for(state="visible")
    if btn.get_attribute("aria-expanded") != "true":
        btn.click()
    canvas = question.locator('[data-tool-surface="ownclass.ink"] canvas')
    canvas.wait_for(state="visible")
    return canvas


def check_formal_ink(browser, case):
    origin = case["origin"]
    assert urlsplit(origin).hostname == "127.0.0.1"
    expected = case["expected"]
    assert expected in ("lost", "recovered"), f"Unsupported expected={expected!r}"
    context = browser.new_context(service_workers="block", viewport={"width": 1280, "height": 850})
    try:
        drop_draft = expected == "lost"
        if drop_draft:
            context.add_init_script("""(() => {
              const originalPut = IDBObjectStore.prototype.put;
              IDBObjectStore.prototype.put = function (value, ...rest) {
                const recKey = value && typeof value === 'object' && typeof value.key === 'string' ? value.key : '';
                if (this.name === 'ink_vault_kv' &&
                    sessionStorage.getItem('formal-ink-drop-draft') === '1' &&
                    recKey.startsWith('ownclass:formal-answer:v1:') &&
                    recKey.includes('"ink"')) {
                  return { onsuccess: null, onerror: null, result: recKey };
                }
                return originalPut.call(this, value, ...rest);
              };
              const originalFetch = window.fetch.bind(window);
              window.fetch = function (input, init) {
                const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url);
                const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
                if (sessionStorage.getItem('formal-ink-drop-draft') === '1' &&
                    url.includes('/answer-drafts/') &&
                    (method === 'PUT' || method === 'POST')) {
                  return Promise.reject(new TypeError('Failed to fetch'));
                }
                return originalFetch(input, init);
              };
            })()""")

        def route_handler(route):
            url = route.request.url
            if not url.startswith(origin + "/"):
                route.abort()
            elif drop_draft and "/answer-drafts/" in url and route.request.method in ("PUT", "POST"):
                route.abort("failed")
            else:
                route.continue_()

        context.route("**/*", route_handler)
        login = context.request.get(
            f"{origin}/api/public/s/{quote(case['token'], safe='')}",
        )
        assert login.ok, f"Synthetic login failed at {login.status}"
        page = context.new_page()
        question = page.locator(f'#node-{case["nodeId"]}')
        canvas = question.locator('[data-tool-surface="ownclass.ink"] canvas')
        submit_events = []
        page.on("request", lambda request: submit_events.append(request) if request.method == "POST"
                and (request.url.endswith("/commands") or request.url.endswith("/artifacts/freeze")) else None)
        page.goto(origin + "/s/runs/" + case["runId"])
        if drop_draft:
            page.evaluate("() => sessionStorage.setItem('formal-ink-drop-draft', '1')")

        def open_pad():
            ensure_formal_pad_open(question)

        def draw():
            canvas.scroll_into_view_if_needed()
            box = canvas.bounding_box()
            assert box is not None
            x, y = box["x"] + 40, box["y"] + 65
            page.mouse.move(x, y)
            page.mouse.down()
            page.mouse.move(x + 95, y + 35, steps=8)
            page.mouse.up()

        def pixels():
            return canvas.evaluate(
                """canvas => {
                    const ctx = canvas.getContext('2d');
                    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
                    let painted = 0;
                    for (let index = 3; index < data.length; index += 4) painted += data[index] > 0;
                    return painted;
                }"""
            )

        open_pad()
        assert pixels() == 0
        draw()
        before = pixels()
        assert before > 0
        page.reload()
        open_pad()
        after = pixels()
        assert not submit_events
        print(f"Chromium: before reload={before}, after reload={after}, unsent freeze/delivery requests=0", flush=True)
        assert (after > 0) == (expected == "recovered")
        if drop_draft:
            drop_draft = False
            page.evaluate("() => sessionStorage.removeItem('formal-ink-drop-draft')")
        if not after:
            draw()
        with page.expect_response(
            lambda response: response.url.endswith("/commands") and response.request.method == "POST"
        ) as ack:
            question.get_by_role("button", name="提交本题").click()
        answer = ack.value.json()
        assert answer["ok"], answer
        ref = next(entry["payload"]["ref"] for entry in answer["value"]["fact"]["entries"]
                   if entry["payload"]["kind"] == "artifact_ref")
        return ref
    finally:
        context.close()


def check_durable_replay(browser, case):
    origin = case["origin"]
    assert urlsplit(origin).hostname == "127.0.0.1"
    context = browser.new_context(service_workers="block", viewport={"width": 1280, "height": 850})
    try:
        context.add_init_script("""(() => {
          const originalPut = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function (value, ...rest) {
            const fault = sessionStorage.getItem('formal-draft-test-fault');
            const recKey = value && typeof value === 'object' && typeof value.key === 'string' ? value.key : '';
            const recVal = value && typeof value === 'object' && typeof value.value === 'string' ? value.value : '';
            if (this.name === 'ink_vault_kv' && recKey.startsWith('ownclass:formal-answer:v1:')) {
              if ((fault === 'scalar' && recKey.includes('"scalar"')) ||
                  (fault === 'frozen' && recKey.includes('"submission"') && JSON.parse(recVal).state === 'frozen')) {
                try { this.transaction.abort(); } catch {}
                throw new DOMException('Synthetic local draft write failure', 'QuotaExceededError');
              }
            }
            return originalPut.call(this, value, ...rest);
          };
        })()""")
        commands = []
        freezes = []
        facts = []

        def handle(route):
            url = route.request.url
            if not url.startswith(origin + "/"):
                route.abort()
            elif url.endswith("/commands") and route.request.method == "POST":
                commands.append(route.request.post_data_json)
                if len(commands) == 1:
                    route.abort("failed")
                else:
                    response = route.fetch()
                    result = response.json()
                    assert result["ok"], result
                    facts.append(result["value"]["fact"])
                    route.abort("failed")
            else:
                route.continue_()

        context.route("**/*", handle)
        page = context.new_page()
        page.on("dialog", lambda dialog: dialog.accept())
        page.on("response", lambda response: freezes.append(response) if
                response.url.endswith("/artifacts/freeze") and response.ok else None)

        def open_run(token, run_id):
            login = context.request.get(f"{origin}/api/public/s/{quote(token, safe='')}")
            assert login.ok, f"Synthetic login failed at {login.status}"
            page.goto(origin + "/s/runs/" + run_id)

        def cache(node_id, kind):
            return page.evaluate("""async ([nodeId, kind]) => {
              await new Promise((r) => setTimeout(r, 20));
              const prefix = 'ownclass:formal-answer:v1:';
              return await new Promise((resolve, reject) => {
                const openReq = indexedDB.open('ownclass_plane3_offline_v2');
                openReq.onerror = () => reject(openReq.error);
                openReq.onsuccess = () => {
                  const db = openReq.result;
                  if (!db.objectStoreNames.contains('ink_vault_kv')) {
                    db.close();
                    resolve(null);
                    return;
                  }
                  const tx = db.transaction(['ink_vault_kv'], 'readonly');
                  const req = tx.objectStore('ink_vault_kv').getAll();
                  req.onerror = () => { db.close(); reject(req.error); };
                  req.onsuccess = () => {
                    const rows = req.result || [];
                    db.close();
                    for (const row of rows) {
                      if (!row || typeof row.key !== 'string' || !row.key.startsWith(prefix)) continue;
                      const [, recordKind, identifier] = JSON.parse(row.key.slice(prefix.length));
                      if (kind === recordKind && (identifier === nodeId || identifier.startsWith(nodeId + ':'))) {
                        resolve(JSON.parse(row.value));
                        return;
                      }
                    }
                    resolve(null);
                  };
                };
              });
            }""", [node_id, kind])

        def write_fault(value):
            page.evaluate("(value) => sessionStorage.setItem('formal-draft-test-fault', value)", value)

        def card(node_id):
            return page.locator(f"#node-{node_id}")

        def ink_pad(question):
            return ensure_formal_pad_open(question)

        def pixels(canvas):
            return canvas.evaluate("""canvas =>
              canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
                .some((value, index) => index % 4 === 3 && value > 0)""")

        open_run(case["token"], case["runId"])
        question = card(case["nodeId"])
        scalar = question.get_by_label("最终答案")
        scalar.fill("4")
        expect(page.get_by_text("草稿已存到本机")).to_be_visible()
        write_fault("scalar")
        scalar.fill("5")
        expect(page.get_by_text("本机草稿保存失败")).to_be_visible()
        expect(page.get_by_text("草稿已存到本机")).to_have_count(0)
        assert cache(case["nodeId"], "scalar") == "4"
        page.get_by_role("button", name="重试保存草稿").click()
        expect(page.get_by_text("本机草稿保存失败")).to_be_visible()
        write_fault("")
        page.get_by_role("button", name="重试保存草稿").click()
        expect(page.get_by_text("草稿已存到本机")).to_be_visible()
        assert cache(case["nodeId"], "scalar") == "5"

        canvas = ink_pad(question)
        canvas.scroll_into_view_if_needed()
        box = canvas.bounding_box()
        assert box is not None
        x, y = box["x"] + 40, box["y"] + 65
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x + 95, y + 35, steps=8)
        page.mouse.up()
        assert pixels(canvas)
        ink = cache(case["nodeId"], "ink")
        assert len(ink["strokes"][0]["points"]) > 1

        page.reload()
        expect(scalar).to_have_value("5")
        assert pixels(ink_pad(question))
        assert not pixels(ink_pad(card(case["neighborNodeId"])))
        expect(card(case["neighborNodeId"]).get_by_label("最终答案")).to_have_value("")
        assert not commands and not freezes

        open_run(case["otherToken"], case["otherRunId"])
        other = card(case["otherNodeId"])
        expect(other.get_by_label("最终答案")).to_have_value("")
        assert not pixels(ink_pad(other))
        open_run(case["token"], case["runId"])
        expect(scalar).to_have_value("5")
        assert pixels(ink_pad(question))
        assert cache(case["nodeId"], "ink") == ink

        write_fault("frozen")
        submit = question.get_by_role("button", name="提交本题")
        submit.click()
        expect(page.get_by_text("提交记录未能存到本机，请重试。")).to_be_visible()
        prepared = cache(case["nodeId"], "submission")
        assert prepared["state"] == "prepared"
        assert prepared["operationId"]
        assert not commands and len(freezes) == 1

        page.reload()
        assert cache(case["nodeId"], "submission") == prepared
        expect(scalar).to_have_value("5")
        assert pixels(ink_pad(question))
        write_fault("")
        with page.expect_event("requestfailed", predicate=lambda req: req.url.endswith("/commands")):
            submit.click()
        frozen = cache(case["nodeId"], "submission")
        assert frozen["state"] == "frozen"
        assert frozen["operationId"] == prepared["operationId"]
        assert len(freezes) == 2 and len(commands) == 1
        page.reload()
        assert cache(case["nodeId"], "submission") == frozen
        with page.expect_event("requestfailed", predicate=lambda req: req.url.endswith("/commands")):
            submit.click()
        assert len(facts) == 1 and len(freezes) == 2 and commands[1] == commands[0]
        assert cache(case["nodeId"], "submission") == frozen
        page.reload()
        expect(page.get_by_text("已提交 1 / 4 题", exact=True)).to_be_visible()
        assert len(commands) == 2 and len(freezes) == 2
        print("Chromium: local draft quota failure, account/question isolation, pending-ID recovery and exact replay passed.",
              flush=True)
        return {"command": commands[0], "factId": facts[0]["factId"], "ink": ink}
    finally:
        context.close()


def check_eraser_cancel(browser, case):
    origin = case["origin"]
    assert urlsplit(origin).hostname == "127.0.0.1"
    context = browser.new_context(service_workers="block", viewport={"width": 1440, "height": 950})
    try:
        context.route("**/*", lambda route: route.continue_()
                      if route.request.url.startswith(origin + "/") else route.abort())
        assert context.request.get(
            f"{origin}/api/public/s/{quote(case['token'], safe='')}",
        ).ok
        page = context.new_page()
        page.goto(origin + "/s/runs/" + case["runId"])
        question = page.locator("#node-" + case["nodeId"])
        pad = question.locator('[data-tool-surface="ownclass.ink"]')
        canvas = pad.locator("canvas")
        eraser_name = re.compile(r"^橡皮擦?$")

        def open_pad():
            ensure_formal_pad_open(question)
            canvas.scroll_into_view_if_needed()

        def snapshot():
            return canvas.evaluate("""source => {
                const copy = document.createElement('canvas');
                copy.width = source.width;
                copy.height = source.height;
                const ctx = copy.getContext('2d', { willReadFrequently: true });
                ctx.drawImage(source, 0, 0);
                const rgba = ctx.getImageData(0, 0, copy.width, copy.height).data;
                let pixels = 0;
                for (let i = 3; i < rgba.length; i += 4) if (rgba[i]) pixels++;
                return { png: copy.toDataURL(), pixels };
            }""")

        def begin_stroke(dx, dy):
            box = canvas.bounding_box()
            assert box is not None
            x, y = box["x"] + 70, box["y"] + 65
            page.mouse.move(x, y)
            page.mouse.down()
            page.mouse.move(x + dx, y + dy, steps=8)

        open_pad()
        assert snapshot()["pixels"] == 0
        begin_stroke(66, 20)
        assert snapshot()["pixels"] > 0
        page.mouse.up()
        saved = snapshot()
        assert saved["pixels"] > 0
        page.reload()
        open_pad()
        assert snapshot() == saved

        pad.get_by_role("button", name=eraser_name).click()
        canvas.evaluate("""el => el.addEventListener('pointerdown',
            event => { el.dataset.testPointerId = event.pointerId; }, { once: true })""")
        begin_stroke(12, 3)
        assert snapshot()["pixels"] == 0
        canvas.evaluate("""el => el.dispatchEvent(new PointerEvent('pointercancel',
            { pointerId: Number(el.dataset.testPointerId), pointerType: 'mouse', bubbles: true }))""")
        page.mouse.up()
        assert snapshot() == saved
        page.reload()
        open_pad()
        assert snapshot() == saved

        pad.get_by_role("button", name=eraser_name).click()
        begin_stroke(12, 3)
        page.mouse.up()
        assert snapshot()["pixels"] == 0
        page.reload()
        open_pad()
        assert snapshot()["pixels"] == 0
        print(f"Chromium: cancel restored byte-identical PNG ({saved['pixels']} pixels); confirmed erase survived reload.")
        return {"ok": True, "pixels": saved["pixels"]}
    finally:
        context.close()


def run_case(browser, payload):
    mode = payload.get("mode")
    if mode == "durable-replay":
        return check_durable_replay(browser, payload)
    if mode == "eraser-cancel":
        return check_eraser_cancel(browser, payload)
    return check_formal_ink(browser, payload)


if __name__ == "__main__":
    case = json.load(sys.stdin)
    with sync_playwright() as playwright:
        launch_opts = {"headless": True}
        if case.get("chromium"):
            launch_opts["executable_path"] = case["chromium"]
        browser = playwright.chromium.launch(**launch_opts)
        try:
            out = run_case(browser, case)
            if case.get("mode") != "eraser-cancel":
                print(json.dumps(out), flush=True)
        finally:
            browser.close()
