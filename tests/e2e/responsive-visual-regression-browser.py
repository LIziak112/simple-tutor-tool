"""Real headless Chromium 4-viewport responsive & touch-target regression verifier."""

import glob
import json
import os
from pathlib import Path
import sys
from urllib.parse import quote

from playwright.sync_api import sync_playwright


def resolve_executable(playwright) -> str:
    pw_cached = sorted(
        glob.glob(str(Path.home() / ".cache/ms-playwright/chromium-*/chrome-linux64/chrome")),
        reverse=True,
    )
    candidates = [
        os.environ.get("OWNCLASS_CHROMIUM", "").strip(),
        *pw_cached,
        playwright.chromium.executable_path,
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/usr/bin/google-chrome",
    ]
    for path in candidates:
        if path and os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    raise RuntimeError("No executable Chromium binary found")


def auth_student(ctx, origin: str, link_token: str) -> None:
    res = ctx.request.get(f"{origin}/api/public/s/{quote(link_token, safe='')}")
    if not res.ok:
        raise RuntimeError(f"Student link login failed: {res.status}")


def auth_teacher(ctx, origin: str, login_name: str, password: str) -> None:
    res = ctx.request.post(
        f"{origin}/api/public/teacher/login",
        data={"loginName": login_name, "password": password},
    )
    if not res.ok:
        raise RuntimeError(f"Teacher login failed: {res.status}")


def assert_no_horizontal_overflow(page, label: str) -> None:
    metrics = page.evaluate(
        """() => ({
            innerWidth: window.innerWidth,
            scrollWidth: document.documentElement.scrollWidth,
            bodyScrollWidth: document.body.scrollWidth,
        })"""
    )
    if metrics["scrollWidth"] > metrics["innerWidth"] + 1:
        raise AssertionError(
            f"[{label}] Horizontal overflow: scrollWidth={metrics['scrollWidth']} > innerWidth={metrics['innerWidth']}"
        )


def assert_single_line_badges(page, selector: str, label: str) -> None:
    boxes = page.evaluate(
        """(sel) => Array.from(document.querySelectorAll(sel)).map((el) => {
            const rect = el.getBoundingClientRect();
            const cs = window.getComputedStyle(el);
            return {
                text: (el.textContent || '').trim(),
                width: rect.width,
                height: rect.height,
                whiteSpace: cs.whiteSpace,
            };
        }).filter((b) => b.width > 0 && b.height > 0)""",
        selector,
    )
    if not boxes:
        raise AssertionError(f"[{label}] Expected visible badges matching {selector}, found 0")
    for b in boxes:
        if b["whiteSpace"] != "nowrap":
            raise AssertionError(f"[{label}] Badge missing whitespace-nowrap: {b}")


def assert_touch_target(locator, label: str, min_px: float = 43.5) -> None:
    box = locator.bounding_box()
    if box is None:
        raise AssertionError(f"[{label}] Element is not visible (bounding_box is None)")
    if box["width"] < min_px or box["height"] < min_px:
        raise AssertionError(
            f"[{label}] Coarse touch target < 44x44px: width={box['width']:.1f}, height={box['height']:.1f}"
        )


def run_suite(payload: dict) -> dict:
    origin = payload["origin"]
    student_link_token = payload["studentLinkToken"]
    teacher_login_name = payload["teacherLoginName"]
    teacher_password = payload["teacherPassword"]
    screenshot_dir = payload.get("screenshotDir")
    if screenshot_dir:
        Path(screenshot_dir).mkdir(parents=True, exist_ok=True)

    summary = {}
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            executable_path=resolve_executable(pw),
            headless=True,
        )
        try:
            # 1. Phone (390x844, coarse pointer): mobile bottom tabs <= 4, >= 44x44px, 3-card shelf cap, mobile courses link
            phone_ctx = browser.new_context(
                viewport={"width": 390, "height": 844},
                has_touch=True,
                is_mobile=True,
                device_scale_factor=2,
            )
            auth_student(phone_ctx, origin, student_link_token)
            p_phone = phone_ctx.new_page()
            p_phone.goto(f"{origin}/s/home", wait_until="domcontentloaded")
            p_phone.get_by_test_id("student-home-course-shelf").wait_for(state="visible")
            assert_no_horizontal_overflow(p_phone, "phone:/s/home")

            shelf_cards = p_phone.locator('[data-testid="student-home-course-shelf"] > li')
            if shelf_cards.count() != 3:
                raise AssertionError(f"Expected 3 capped student home cards, got {shelf_cards.count()}")

            bottom_nav = p_phone.get_by_role("navigation", name="底部快捷导航")
            bottom_tabs = bottom_nav.get_by_role("link")
            tab_count = bottom_tabs.count()
            if tab_count < 1 or tab_count > 4:
                raise AssertionError(f"Expected 1..4 mobile bottom tabs, got {tab_count}")
            for i in range(tab_count):
                assert_touch_target(bottom_tabs.nth(i), f"phone:bottom-tab-{i}")
            assert_touch_target(p_phone.get_by_role("button", name="打开导航"), "phone:menu-btn")

            if screenshot_dir:
                p_phone.screenshot(
                    path=str(Path(screenshot_dir) / "01-phone-student-home.png"),
                    full_page=True,
                )

            p_phone.goto(f"{origin}/s/courses", wait_until="domcontentloaded")
            p_phone.get_by_role("list", name="课程列表").wait_for(state="visible")
            assert_no_horizontal_overflow(p_phone, "phone:/s/courses")
            if p_phone.get_by_test_id("student-course-preview-pane").count() != 0:
                raise AssertionError("Phone viewport (<1024px) must not mount desktop split preview pane")

            search_input = p_phone.get_by_role("searchbox", name="搜索课程")
            assert_touch_target(search_input, "phone:course-search-input")
            search_input.fill("物理")
            clear_btn = p_phone.get_by_role("button", name="清空搜索")
            assert_touch_target(clear_btn, "phone:clear-search-btn")
            clear_btn.click()

            pin_btn = p_phone.get_by_role("button", name="置顶 高三物理电磁学 到首页")
            assert_touch_target(pin_btn, "phone:pin-star-btn")
            summary["phone_390x844"] = "ok"
            phone_ctx.close()

            # 2. iPad Portrait (820x1180, coarse pointer): default 64px auto-collapsed rail -> expand to 208px compact rail, 44px touch targets
            ipad_p_ctx = browser.new_context(
                viewport={"width": 820, "height": 1180},
                has_touch=True,
                is_mobile=True,
                device_scale_factor=2,
            )
            auth_teacher(ipad_p_ctx, origin, teacher_login_name, teacher_password)
            p_ipad_p = ipad_p_ctx.new_page()
            p_ipad_p.goto(f"{origin}/t", wait_until="domcontentloaded")
            p_ipad_p.get_by_test_id("teacher-home-class-shelf").wait_for(state="visible")
            if not p_ipad_p.url.endswith("/t/home"):
                raise AssertionError(f"Expected /t to redirect to /t/home, got {p_ipad_p.url}")
            assert_no_horizontal_overflow(p_ipad_p, "ipad-portrait:/t/home")

            collapsed_box = p_ipad_p.locator("aside[data-collapsed='true']").bounding_box()
            if collapsed_box is None or round(collapsed_box["width"]) != 64:
                raise AssertionError(f"Expected 64px default collapsed rail on tablet, got {collapsed_box}")

            expand_btn = p_ipad_p.get_by_role("button", name="展开侧边栏")
            assert_touch_target(expand_btn, "ipad-portrait:sidebar-expand-btn")
            expand_btn.click()

            expanded_box = p_ipad_p.locator("aside[data-collapsed='false']").bounding_box()
            if expanded_box is None or round(expanded_box["width"]) != 208:
                raise AssertionError(f"Expected 208px expanded compact tablet sidebar at 820px, got {expanded_box}")
            assert_touch_target(
                p_ipad_p.get_by_role("link", name="今日"),
                "ipad-portrait:sidebar-nav-today",
            )

            t_shelf_cards = p_ipad_p.locator('[data-testid="teacher-home-class-shelf"] > li')
            if t_shelf_cards.count() != 3:
                raise AssertionError(f"Expected 3 capped teacher home class cards, got {t_shelf_cards.count()}")

            p_ipad_p.goto(f"{origin}/t/courses", wait_until="domcontentloaded")
            p_ipad_p.get_by_role("group", name="学科筛选").wait_for(state="visible")
            assert_no_horizontal_overflow(p_ipad_p, "ipad-portrait:/t/courses")
            assert_single_line_badges(
                p_ipad_p,
                '[role="group"][aria-label="学科筛选"] button',
                "ipad-portrait:teacher-subject-filter-pills",
            )
            if screenshot_dir:
                p_ipad_p.screenshot(path=str(Path(screenshot_dir) / "02-ipad-portrait-teacher-courses.png"))
            summary["ipad_portrait_820x1180"] = "ok"
            ipad_p_ctx.close()

            # 3. iPad Landscape (1180x820, coarse pointer): 64px auto-collapsed / 208px expanded rail + 2-column master-detail preview, synchronous filter switch
            ipad_l_ctx = browser.new_context(
                viewport={"width": 1180, "height": 820},
                has_touch=True,
                is_mobile=True,
                device_scale_factor=2,
            )
            auth_student(ipad_l_ctx, origin, student_link_token)
            p_ipad_l = ipad_l_ctx.new_page()
            p_ipad_l.goto(f"{origin}/s/courses", wait_until="domcontentloaded")
            preview = p_ipad_l.get_by_test_id("student-course-preview-pane")
            preview.wait_for(state="visible")
            assert_no_horizontal_overflow(p_ipad_l, "ipad-landscape:/s/courses")

            p_ipad_l.get_by_role("button", name="展开侧边栏").click()
            aside_l = p_ipad_l.locator("aside[data-collapsed='false']").bounding_box()
            if aside_l is None or round(aside_l["width"]) != 208:
                raise AssertionError(f"Expected 208px compact sidebar at 1180px, got {aside_l}")

            # Filter to 化学 and verify preview updates immediately without detaching
            p_ipad_l.get_by_role("group", name="学科筛选").get_by_role("button", name="化学").click()
            p_ipad_l.get_by_role("heading", name="有机化学推断专项").wait_for(state="visible")
            if screenshot_dir:
                p_ipad_l.screenshot(path=str(Path(screenshot_dir) / "03-ipad-landscape-student-workbench.png"))
            summary["ipad_landscape_1180x820"] = "ok"
            ipad_l_ctx.close()

            # 4. Desktop (1440x900, fine pointer): 236px expanded sidebar by default + 3-theme switch + dark surface RGB & paperSurface invariants
            desk_ctx = browser.new_context(
                viewport={"width": 1440, "height": 900},
                has_touch=False,
                is_mobile=False,
                device_scale_factor=1,
                reduced_motion="reduce",
            )
            auth_student(desk_ctx, origin, student_link_token)
            p_desk = desk_ctx.new_page()
            p_desk.goto(f"{origin}/s/courses", wait_until="domcontentloaded")
            p_desk.get_by_test_id("student-course-preview-pane").wait_for(state="visible")
            assert_no_horizontal_overflow(p_desk, "desktop:/s/courses")

            aside_d = p_desk.locator("aside[data-collapsed='false']").bounding_box()
            if aside_d is None or round(aside_d["width"]) != 236:
                raise AssertionError(f"Expected 236px full sidebar at 1440px, got {aside_d}")

            p_desk.get_by_role("button", name="切换到深夜主题").click()
            p_desk.wait_for_timeout(220)
            dark_tokens = p_desk.evaluate(
                """() => {
                    const cs = getComputedStyle(document.documentElement);
                    const items = Array.from(document.querySelectorAll('ul[aria-label="课程列表"] > li'));
                    const searchInput = document.querySelector('input[aria-label="搜索课程"]');
                    const previewPane = document.querySelector('[data-testid="student-course-preview-pane"]');
                    return {
                        theme: document.documentElement.dataset.theme,
                        paperSurface: cs.getPropertyValue('--paper-surface').trim().toLowerCase(),
                        subjMathFg: cs.getPropertyValue('--subj-math-fg').trim().toLowerCase(),
                        activeCardBg: items[0] ? getComputedStyle(items[0]).backgroundColor : null,
                        inactiveCardBg: items[1] ? getComputedStyle(items[1]).backgroundColor : null,
                        searchInputBg: searchInput ? getComputedStyle(searchInput).backgroundColor : null,
                        previewPaneBg: previewPane ? getComputedStyle(previewPane).backgroundColor : null,
                    };
                }"""
            )
            if dark_tokens["theme"] != "dark" or dark_tokens["paperSurface"] != "#f1efe9":
                raise AssertionError(f"Dark theme invariant broken: {dark_tokens}")
            if not dark_tokens["subjMathFg"]:
                raise AssertionError(f"Missing --subj-math-fg in dark theme: {dark_tokens}")
            if dark_tokens["activeCardBg"] != "rgb(23, 27, 38)":
                raise AssertionError(
                    f"Expected active dark master card bg rgb(23, 27, 38) (--focal-surface), got {dark_tokens}"
                )
            for key in ("inactiveCardBg", "searchInputBg", "previewPaneBg"):
                if dark_tokens[key] != "rgb(28, 30, 34)":
                    raise AssertionError(
                        f"Expected {key} to settle at dark --card rgb(28, 30, 34), got {dark_tokens}"
                    )
            if screenshot_dir:
                p_desk.screenshot(path=str(Path(screenshot_dir) / "04-desktop-dark-student-workbench.png"))
            summary["desktop_1440x900"] = "ok"
            desk_ctx.close()
        finally:
            browser.close()
    return summary


if __name__ == "__main__":
    raw = sys.stdin.read()
    res = run_suite(json.loads(raw))
    sys.stdout.write(json.dumps({"ok": True, "summary": res}) + "\n")
