"""Exercise the #228 focus-card click against the synthetic native v3 server."""

import json
import sys
from urllib.parse import quote, urlsplit

from playwright.sync_api import expect, sync_playwright


def check_navigation(case):
    origin = case["origin"]
    assert urlsplit(origin).hostname == "127.0.0.1"
    paper = origin + "/t/data/attempts/" + case["attemptId"]
    fragment = "#grade-" + quote(case["nodeId"], safe="")
    destination = paper + fragment

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True, executable_path=case["chromium"])
        context = browser.new_context(service_workers="block", viewport={"width": 1280, "height": 750})
        context.route("**/*", lambda request: request.continue_()
                      if request.request.url.startswith(origin + "/") else request.abort())
        name, separator, value = case["cookie"].partition("=")
        assert separator and value
        context.add_cookies([{"name": name, "value": value, "url": origin}])

        def check_paper(page):
            expect(page).to_have_url(destination, timeout=20_000)
            directory = page.get_by_role("navigation", name="批改目录")
            links = directory.get_by_role("link")
            expect(links).to_have_count(2)
            expect(links.nth(1)).to_have_attribute("href", fragment)
            questions = page.locator('section[id^="grade-"]')
            expect(questions.get_by_text(case["stem"], exact=True)).to_have_count(2)
            target = page.locator(fragment)
            expect(target).to_have_count(1)
            expect(target).to_be_focused()
            expect(target).to_be_in_viewport()

        page = context.new_page()
        page.goto(origin + "/t/insights?days=all")
        focus = page.get_by_role("region", name="下节课重点")
        link = focus.get_by_role("link", name="查看作答详情")
        expect(link).to_have_attribute("href", urlsplit(paper).path + fragment, timeout=20_000)
        link.click()
        check_paper(page)
        page.reload()
        check_paper(page)
        page.go_back()
        expect(link).to_be_visible()
        page.go_forward()
        check_paper(page)
        page.close()

        page = context.new_page()
        page.goto(destination)
        check_paper(page)
        page.close()
        for suffix in ("", "#grade-missing"):
            page = context.new_page()
            page.goto(paper + suffix)
            expect(page.get_by_role("navigation", name="批改目录").get_by_role("link")).to_have_count(2)
            expect(page.locator('section[id^="grade-"]:focus')).to_have_count(0)
            page.close()
        browser.close()
    print("Chromium: click, reload, back/forward and direct URL focused question 2/2; absent and unknown fragments focused none.")


if __name__ == "__main__":
    check_navigation(json.load(sys.stdin))
