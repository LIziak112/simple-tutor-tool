"""Exercise the mounted admin and settings pages with synthetic loopback accounts."""

import json
import re
import sys
from urllib.parse import urlsplit
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright


def response_for(page, method, path, action):
    with page.expect_response(
        lambda response: response.request.method == method
        and urlsplit(response.url).path == path
    ) as captured:
        action()
    return captured.value


def context_for(browser, origin, cookie):
    context = browser.new_context(service_workers="block", viewport={"width": 1280, "height": 880})
    context.set_default_timeout(10_000)
    context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(origin + "/") else route.abort())
    name, value = cookie.split("=", 1)
    context.add_cookies([{"name": name, "value": value, "url": origin}])
    return context


def admin_workflow(context, origin):
    page = context.new_page()
    page.goto(origin + "/a/teachers")
    expect(page.get_by_role("heading", name="教师管理")).to_be_visible()
    endpoint = "/api/admin/teachers"

    def create(name, password=None):
        page.get_by_role("button", name="创建教师", exact=True).first.click()
        dialog = page.get_by_role("dialog")
        dialog.get_by_label("登录名", exact=True).fill(name)
        if password:
            dialog.get_by_label("初始密码（可选）").fill(password)
        result = response_for(page, "POST", endpoint, dialog.get_by_role("button", name="创建", exact=True).click)
        assert result.status == 201
        receipt = result.json()["data"]
        if password is None:
            issued = page.get_by_test_id("one-time-password")
            expect(issued).to_be_visible()
            assert issued.text_content() == receipt["initialPassword"]
            page.get_by_role("button", name="完成", exact=True).click()
        else:
            assert receipt["initialPassword"] is None
        expect(dialog).to_have_count(0)
        row = page.get_by_role("listitem").filter(has=page.get_by_text(name, exact=True))
        expect(row).to_be_visible()
        return receipt["teacher"]["id"], row

    create("browser_generated")
    teacher_id, row = create("browser_supplied", str(uuid4()))
    target = endpoint + "/" + teacher_id

    for label, confirm, action, status in [
        ("禁用", "确认停用", "/disable", "已禁用"),
        ("启用", "确认启用", "/enable", "正常"),
    ]:
        row.get_by_role("button", name=label, exact=True).click()
        dialog = page.get_by_role("dialog")
        result = response_for(page, "POST", target + action, dialog.get_by_role("button", name=confirm, exact=True).click)
        assert result.status == 200
        expect(dialog).to_have_count(0)
        expect(row.get_by_test_id("teacher-status")).to_have_text(status)

    row.get_by_role("button", name="改登录名", exact=True).click()
    dialog = page.get_by_role("dialog")
    dialog.get_by_label("新登录名").fill("browser_renamed")
    result = response_for(page, "PATCH", target, dialog.get_by_role("button", name="保存", exact=True).click)
    assert result.status == 200
    expect(dialog).to_have_count(0)
    row = page.get_by_role("listitem").filter(has=page.get_by_text("browser_renamed", exact=True))
    expect(row).to_be_visible()
    row.get_by_role("button", name="重置密码", exact=True).click()
    result = response_for(page, "POST", target + "/reset-password", dialog.get_by_role("button", name="重置密码", exact=True).click)
    assert result.status == 200
    issued = page.get_by_test_id("one-time-password")
    expect(issued).to_be_visible()
    assert issued.text_content() == result.json()["data"]["password"]
    page.get_by_role("button", name="完成", exact=True).click()
    page.reload()
    expect(row).to_be_visible()
    expect(issued).to_have_count(0)


def ink_workflow(context, origin, role, path):
    endpoint = f"/api/{role}/ink-profiles"
    new = context.new_page()
    new.goto(origin + path)
    field = new.get_by_label("配置名称")
    field.fill("浏览器起点笔")
    result = response_for(new, "POST", endpoint, new.get_by_role("button", name="保存为新配置", exact=True).click)
    assert result.status == 201
    item = endpoint + "/" + result.json()["data"]["id"]
    expect(new.get_by_role("button", name="保存修改", exact=True)).to_be_visible()
    old = context.new_page()
    old.goto(origin + path)
    old_field = old.get_by_label("配置名称")
    expect(old_field).to_have_value("浏览器起点笔")
    old_field.fill("旧窗口笔")
    field.fill("新窗口笔")
    assert response_for(new, "PUT", item, new.get_by_role("button", name="保存修改", exact=True).click).status == 200
    assert response_for(old, "PUT", item, old.get_by_role("button", name="保存修改", exact=True).click).status == 409
    expect(old.get_by_role("alert").filter(has_text="配置已在其他页面被修改")).to_be_visible()
    expect(old_field).to_have_value("旧窗口笔")
    old.once("dialog", lambda dialog: dialog.accept())
    old.get_by_role("button", name="重新载入配置", exact=True).click()
    expect(old_field).to_have_value("新窗口笔")
    old_field.fill("重载后修改笔")
    assert response_for(old, "PUT", item, old.get_by_role("button", name="保存修改", exact=True).click).status == 200


def text_workflow(context, origin, path, endpoint, open_editor, label, save_label):
    new, old = context.new_page(), context.new_page()
    for page in (new, old):
        page.goto(origin + path)
        open_editor(page).click()
    new_field, old_field = (page.get_by_label(label, exact=True) for page in (new, old))
    old_field.fill("旧窗口草稿")
    new_field.fill("新窗口内容")
    assert response_for(new, "PUT", endpoint, new.get_by_role("button", name=save_label, exact=True).click).status == 200
    assert response_for(old, "PUT", endpoint, old.get_by_role("button", name=save_label, exact=True).click).status == 409
    expect(old.get_by_role("alert").filter(has_text="已在其他页面被修改")).to_be_visible()
    expect(old_field).to_have_value("旧窗口草稿")
    old.get_by_role("button", name="放弃本地更改并重新加载", exact=True).click()
    expect(old_field).to_have_value("新窗口内容")
    old_field.fill("重载后修改")
    assert response_for(old, "PUT", endpoint, old.get_by_role("button", name=save_label, exact=True).click).status == 200


def main(args):
    origin = args["origin"]
    assert urlsplit(origin).hostname == "127.0.0.1"
    with sync_playwright() as playwright:
        with playwright.chromium.launch(executable_path=args["chromium"], headless=True) as browser:
            name = args["flow"]
            with context_for(browser, origin, args["cookie"]) as context:
                if name == "admin":
                    admin_workflow(context, origin)
                elif name == "teacher":
                    ink_workflow(context, origin, "teacher", "/t/ink-feel")
                    text_workflow(
                        context, origin, "/t/settings?section=ai", "/api/teacher/ai/prompts",
                        lambda page: page.get_by_role("button", name="AI 出题助手", exact=False),
                        "出题助手开场指令提示词正文", re.compile(r"^(保存 AI 设置|保存提示词)$"),
                    )
                elif name == "student":
                    ink_workflow(context, origin, "student", "/s/settings/ink-feel")
                    for setting, section, label, save_label in [
                        ("prompts", "复习包 AI 提示词", "单题复习包提示词正文", "保存"),
                        ("quick-buttons", "自定义求助快捷按钮", "第 1 项按钮名称", "保存快捷按钮"),
                    ]:
                        text_workflow(
                            context, origin, "/s/settings", f"/api/student/ai/{setting}",
                            lambda page: page.get_by_text(section, exact=True), label, save_label,
                        )
                else:
                    raise AssertionError("unknown browser flow")


if __name__ == "__main__":
    main(json.load(sys.stdin))
