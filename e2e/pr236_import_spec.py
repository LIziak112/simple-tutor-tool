"""Exercise the built teacher import panel against a production loopback server."""

import json
import re
import sys
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


def check_panel(case):
    origin = case["origin"]
    assert urlsplit(origin).hostname == "127.0.0.1"
    documents = case["documents"]
    topic = "数据与方程"
    material = "\n\n".join([
        "## DSL 规范", documents["rules.md"].strip(),
        "## 完整样例", documents["example.md"].strip(),
        "## 出题提示词模板", documents["prompt.md"].strip(),
    ])
    def native_clipboard_text(text):
        return re.sub(r"(?<!\r)\n", "\r\n", text) if sys.platform == "win32" else text

    def check_copied_payload(page):
        payload = page.evaluate("window.specClipboardPayload")
        assert isinstance(payload, str), "the panel must call navigator.clipboard.writeText"
        assert material in payload
        assert topic in payload and "## 输出要求" in payload
        copied = page.evaluate("navigator.clipboard.readText()")
        assert native_clipboard_text(material) in copied
        assert copied == native_clipboard_text(payload), "native clipboard differs outside the platform line endings"
        return copied

    prefix = "/api/public/spec/"
    spec_calls = []
    invalid_prompt = None

    def route_request(route):
        url = route.request.url
        if not url.startswith(origin + "/"):
            route.abort()
            return
        path = urlsplit(url).path
        if path.startswith(prefix):
            assert route.request.method == "GET"
            assert "authorization" not in route.request.all_headers()
            spec_calls.append(path[len(prefix):])
            if path == prefix + "prompt.md" and invalid_prompt is not None:
                route.fulfill(**invalid_prompt)
                return
        route.continue_()

    with sync_playwright() as playwright:
        with playwright.chromium.launch(executable_path=case["chromium"], headless=True) as browser:
            with browser.new_context(service_workers="block") as context:
                context.grant_permissions(["clipboard-read", "clipboard-write"], origin=origin)
                context.route("**/*", route_request)
                page = context.new_page()
                page.goto(origin + "/t/login")
                page.get_by_label("登录名", exact=True).fill(case["teacher"]["loginName"])
                page.get_by_label("密码", exact=True).fill(case["teacher"]["password"])
                page.get_by_role("button", name="登录", exact=True).click()
                navigation = page.get_by_role("navigation", name="教师端导航")
                navigation.get_by_role("link", name="资源库").click()
                page.get_by_role("link", name="导入内容").click()

                def open_panel():
                    expect(page.get_by_role("heading", name="导入内容")).to_be_visible()
                    page.evaluate("""() => {
                        const clipboard = navigator.clipboard;
                        const writeText = clipboard.writeText.bind(clipboard);
                        clipboard.writeText = text => {
                            window.specClipboardPayload = text;
                            return writeText(text);
                        };
                    }""")
                    page.get_by_role("button", name=re.compile("AI 出题助手")).click()
                    return page.get_by_role("region", name="AI 出题助手")

                panel = open_panel()
                panel.get_by_role("button", name="讲义", exact=True).click()
                panel.get_by_label("主题 / 考点（可选）").fill(topic)
                panel.get_by_role("button", name="一键复制给 AI").click()
                expect(panel.get_by_role("status")).to_contain_text("已复制")
                copied = check_copied_payload(page)
                assert sorted(spec_calls) == sorted(documents)

                failures = [
                    ({"status": 503, "body": "unavailable"}, "HTTP 503"),
                    ({"status": 200, "content_type": "text/markdown", "body": " \n\t"}, "响应为空"),
                    ({"status": 200, "content_type": "text/html", "body": "<h1>Wrong body</h1>"}, "响应格式无效"),
                ]
                for invalid_prompt, message in failures:
                    page.reload()
                    panel = open_panel()
                    expect(panel.get_by_role("alert")).to_contain_text(message)
                    expect(panel.get_by_role("button", name="一键复制给 AI")).to_be_disabled()
                    assert page.evaluate("navigator.clipboard.readText()") == copied

                invalid_prompt = None
                panel.get_by_role("button", name="重试", exact=True).click()
                expect(panel.get_by_role("alert")).to_have_count(0)
                panel.get_by_role("button", name="讲义", exact=True).click()
                panel.get_by_label("主题 / 考点（可选）").fill(topic)
                panel.get_by_role("button", name="一键复制给 AI").click()
                expect(panel.get_by_role("status")).to_contain_text("已复制")
                assert check_copied_payload(page) == copied


if __name__ == "__main__":
    check_panel(json.load(sys.stdin))
