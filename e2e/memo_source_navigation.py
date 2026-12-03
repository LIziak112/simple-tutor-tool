"""Browser assertion for the synthetic W3 fixtures started by the Node test runner."""

import json
import sys
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


def check_source(case):
    base = case["origin"]
    assert urlsplit(base).hostname == "127.0.0.1"
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True, executable_path=case["chromium"])
        context = browser.new_context(
            service_workers="block", viewport={"width": 1280, "height": 850}
        )
        context.route(
            "**/*",
            lambda route: route.continue_() if route.request.url.startswith(base + "/") else route.abort(),
        )
        login = context.request.post(
            base + "/api/auth/student-link-login",
            data={"loginToken": case["token"]},
        )
        assert login.ok, f"Synthetic login failed at {login.status}"
        page = context.new_page()
        page.goto(base + "/s/memos")
        if case.get("unavailableMemo"):
            denied = page.get_by_role("listitem").filter(has_text=case["unavailableMemo"])
            expect(denied.get_by_text("来源当前不可用", exact=True)).to_be_visible()
            expect(denied.get_by_role("button", name="查看来源", exact=False)).to_have_count(0)
            expect(denied.locator("a[href*='/attempts/']")).to_have_count(0)
        if case.get("unanchoredMemo"):
            no_source = page.get_by_role("listitem").filter(has_text=case["unanchoredMemo"])
            expect(no_source).to_be_visible()
            expect(no_source.get_by_role("button", name="查看来源", exact=False)).to_have_count(0)
            expect(no_source.get_by_text("来源当前不可用", exact=True)).to_have_count(0)
        card = page.get_by_role("listitem").filter(has_text=case["memo"])
        page.get_by_text(case["memo"], exact=True).wait_for(timeout=15_000)
        with page.expect_response(lambda response: response.url.endswith("/source-target")) as source:
            card.get_by_role("button", name="查看来源", exact=False).click()
        assert source.value.ok
        # Older memo controls expose a follow-up link after resolving ownership.
        page.wait_for_function(
            """() => location.pathname !== '/s/memos' ||
              document.querySelector("main a[href*='/attempts/']") !== null"""
        )
        if urlsplit(page.url).path == "/s/memos":
            card.locator("a[href*='/attempts/']").click()
        paper_link = page.get_by_role("link", name="打开整卷", exact=True)
        question = page.get_by_role("region", name=case["position"], exact=True)
        page.locator("[aria-current='location']").or_(question).first.wait_for(timeout=15_000)
        pills = page.locator("[aria-current='location']").evaluate_all(
            "(elements) => elements.map(element => element.getAttribute('aria-label'))"
        )
        position = question.get_by_role("heading").inner_text() if question.count() else None
        print(f"{case['id']} path={urlsplit(page.url).path} active={pills} shown={position!r} expected={case['position']}", flush=True)
        expect(question).to_be_in_viewport()
        expect(question.get_by_text(case["stem"], exact=True)).to_be_visible()
        expect(paper_link).to_have_attribute("href", f"/s/attempts/{case['attemptId']}")
        page.reload()
        expect(question.get_by_text(case["stem"], exact=True)).to_be_in_viewport()
        browser.close()


if __name__ == "__main__":
    check_source(json.load(sys.stdin))
