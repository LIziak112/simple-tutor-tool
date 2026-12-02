"""Real course/lecture/lesson acceptance in desktop and touch Chromium.

Start ``OwnClass portal QA (temporary database)`` first, then run:
    python -I e2e/course_learning_ui.py

The Stage-C host currently has no teacher write endpoint for lecture documents. This
script therefore uses teacher APIs for every supported setup action and inserts only
the three lecture resource rows into the isolated QA SQLite database. It discovers
the active temporary database by the unique teacher login created for each scenario;
it never opens the normal development database. Set OWNCLASS_QA_DB_PATH to override
that discovery when using a custom isolated QA fixture.
"""

import json
import os
import re
import secrets
import sqlite3
import sys
import tempfile
import time
import uuid
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from portal_acceptance import BASE, browser_for, request

REPORT_DIR = Path("reports/portal-retest/course-learning-ui-production" if BASE.startswith("https:") else "reports/portal-retest/course-learning-ui")
REPORT_DIR.mkdir(parents=True, exist_ok=True)

LECTURE_MD = """---
kind: practice
unit: ui_visible_unit
title: UI 可见练习
lecture: UI 第一讲真实讲义
---

::::question{id=q_visible type=choice difficulty=1}
1 + 1 = ?
- [x] 2
- [ ] 3
::::
"""

LESSON_MD = """---
kind: lesson
unit: ui_embedded_lesson
title: UI 第二讲讲练
---

# UI 第二讲讲练

先阅读，再完成题目。

::::question{id=q_lesson type=choice difficulty=1}
2 + 2 = ?
- [ ] 3
- [x] 4
::::
"""


def same_origin_context(browser, *, mobile):
    context = browser.new_context(
        viewport={"width": 390 if mobile else 1280, "height": 844},
        is_mobile=mobile,
        has_touch=mobile,
        locale="zh-CN",
        service_workers="block",
        ignore_https_errors=BASE.startswith("https:"),
    )
    expected_netloc = urlsplit(BASE).netloc
    context.route(
        "**/*",
        lambda route: route.continue_()
        if urlsplit(route.request.url).netloc == expected_netloc
        else route.abort(),
    )
    return context


def qa_db_for_teacher(login_name):
    explicit = os.environ.get("OWNCLASS_QA_DB_PATH")
    if explicit:
        candidates = [Path(explicit)]
    else:
        candidates = sorted(
            Path(tempfile.gettempdir()).glob(
                "ownclass-production-qa-*/ownclass.db" if BASE.startswith("https:")
                else "ownclass-portal-qa-*/ownclass.db"
            ),
            key=lambda candidate: candidate.stat().st_mtime,
            reverse=True,
        )
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        for candidate in candidates:
            if not candidate.is_file():
                continue
            try:
                with sqlite3.connect(candidate, timeout=2) as db:
                    row = db.execute(
                        "SELECT namespace_id FROM host_accounts WHERE username = ?",
                        (login_name,),
                    ).fetchone()
                if row:
                    return candidate, row[0]
            except sqlite3.Error:
                continue
        time.sleep(0.1)
    raise AssertionError(
        "Could not locate the isolated QA database for the newly registered teacher. "
        "Set OWNCLASS_QA_DB_PATH when the fixture does not use start-portal-qa.mjs."
    )


def insert_lecture_rows(db_path, namespace_id, rows):
    with sqlite3.connect(db_path, timeout=10) as db:
        db.execute("PRAGMA busy_timeout = 10000")
        db.executemany(
            """INSERT INTO host_library_lectures
               (id, namespace_id, folder_id, kind, title, markdown, deleted_at, updated_at)
               VALUES (?, ?, NULL, ?, ?, ?, NULL, ?)""",
            [
                (lecture_id, namespace_id, kind, title, markdown, "2026-11-27T10:00:00.000Z")
                for lecture_id, kind, title, markdown in rows
            ],
        )
        db.commit()


def setup_course(teacher_context, student_context, suffix):
    username = "course_ui_" + suffix
    request(
        teacher_context,
        "/api/auth/register-teacher",
        {
            "username": username,
            "password": secrets.token_urlsafe(24),
            "displayName": "课程验收教师",
        },
        201,
    )
    student = request(
        teacher_context,
        "/api/teacher/students",
        {"displayName": "课程验收学生", "loginName": "course_student_" + suffix},
        201,
        "teacher",
    )["data"]
    request(
        student_context,
        "/api/auth/student-link-login",
        {"loginToken": student["linkToken"]},
    )

    visible_unit = request(
        teacher_context,
        "/api/teacher/import/commit",
        {"markdown": LECTURE_MD, "filename": "visible-course-unit.md"},
        role="teacher",
    )["data"]
    lesson_unit = request(
        teacher_context,
        "/api/teacher/import/commit",
        {"markdown": LESSON_MD, "filename": "course-lesson.md"},
        role="teacher",
    )["data"]
    course_title = "UI 真实课程 " + suffix
    course = request(
        teacher_context,
        "/api/teacher/courses",
        {"name": course_title, "description": "验证真实讲义、讲练与撤权"},
        201,
        "teacher",
    )["data"]
    course_id = course["id"]
    request(
        teacher_context,
        f"/api/teacher/courses/{course_id}/members",
        {"studentIds": [student["student"]["id"]]},
        role="teacher",
    )

    db_path, namespace_id = qa_db_for_teacher(username)
    lecture_id = str(uuid.uuid4())
    lesson_id = str(uuid.uuid4())
    hidden_id = str(uuid.uuid4())
    lecture_title = "UI 第一讲真实讲义"
    lesson_title = "UI 第二讲讲练"
    hidden_title = "UI 隐藏讲义不得出现"
    lecture_body = "# UI 第一讲真实讲义\n\n这是学生真正可读的 UI 讲义正文。"
    insert_lecture_rows(
        db_path,
        namespace_id,
        [
            (lecture_id, "lecture", lecture_title, lecture_body),
            (lesson_id, "lesson", lesson_title, LESSON_MD),
            (hidden_id, "lecture", hidden_title, "# UI 隐藏讲义不得出现"),
        ],
    )

    visible_items = request(
        teacher_context,
        f"/api/teacher/courses/{course_id}/items",
        {
            "items": [
                {"kind": "section", "title": "UI 第一章"},
                {"kind": "lecture", "refId": lecture_id},
                {"kind": "unit", "refId": visible_unit["unitId"]},
                {"kind": "lecture", "refId": lesson_id},
            ],
            "visible": True,
        },
        201,
        "teacher",
    )["data"]
    request(
        teacher_context,
        f"/api/teacher/courses/{course_id}/items",
        {"items": [{"kind": "unit", "refId": lesson_unit["unitId"]}], "visible": False},
        201,
        "teacher",
    )
    request(
        teacher_context,
        f"/api/teacher/courses/{course_id}/items",
        {"items": [{"kind": "lecture", "refId": hidden_id}], "visible": False},
        201,
        "teacher",
    )
    lesson_item_id = next(
        item["id"] for item in visible_items["added"] if item.get("refId") == lesson_id
    )
    return {
        "course_id": course_id,
        "course_title": course_title,
        "student_id": student["student"]["id"],
        "unit_id": visible_unit["unitId"],
        "unit_title": "UI 可见练习",
        "lecture_id": lecture_id,
        "lecture_title": lecture_title,
        "lecture_text": "这是学生真正可读的 UI 讲义正文。",
        "lesson_id": lesson_id,
        "lesson_title": lesson_title,
        "lesson_item_id": lesson_item_id,
        "hidden_title": hidden_title,
    }


def press(locator, mobile):
    locator.tap() if mobile else locator.click()


def assert_no_horizontal_overflow(page):
    sizes = page.evaluate(
        "({content: document.documentElement.scrollWidth, viewport: innerWidth})"
    )
    assert sizes["content"] <= sizes["viewport"] + 1, sizes


def assert_workspace_topbar_readable(page):
    title = page.get_by_role("heading", name="作答工作区", exact=True)
    expect(title).to_be_visible()
    workspace_header = title.locator("xpath=ancestor::header[1]")
    expect(workspace_header).to_be_visible()
    header_box = workspace_header.bounding_box()
    assert header_box is not None
    assert header_box["height"] < 300, header_box

    title_box = title.bounding_box()
    assert title_box is not None
    assert title_box["width"] >= 64 and title_box["height"] <= 24, title_box
    assert title.evaluate("element => getComputedStyle(element).whiteSpace") == "nowrap"

    spec_badge = workspace_header.locator("span.font-mono").first
    expect(spec_badge).to_be_visible()
    spec_text = spec_badge.inner_text().strip()
    assert re.fullmatch(r"course_[0-9a-f]{64}@[0-9]+\.[0-9]+\.[0-9]+", spec_text), spec_text
    spec_box = spec_badge.bounding_box()
    assert spec_box is not None
    assert spec_box["width"] >= 96 and spec_box["height"] <= 96, spec_box


def run_mode(browser, mobile):
    teacher = same_origin_context(browser, mobile=mobile)
    student = same_origin_context(browser, mobile=mobile)
    try:
        suffix = secrets.token_hex(5)
        fixture = setup_course(teacher, student, suffix)
        teacher_page = teacher.new_page()
        student_page = student.new_page()
        runtime_errors = []
        failed_requests = []
        def on_request_failed(failed):
            if failed.failure != "net::ERR_ABORTED":
                failed_requests.append({"url": failed.url, "failure": failed.failure})

        for page in (teacher_page, student_page):
            page.set_default_timeout(12_000)
            page.on("pageerror", lambda error: runtime_errors.append(str(error)))
            page.on("requestfailed", on_request_failed)

        # Teacher-configured course content is visible in the actual teacher course UI.
        teacher_page.goto(BASE + f"/t/courses/{fixture['course_id']}")
        teacher_page.wait_for_load_state("networkidle")
        expect(teacher_page.get_by_text(fixture["course_title"], exact=True)).to_be_visible()
        expect(teacher_page.get_by_text(fixture["lecture_title"], exact=True)).to_be_visible()
        expect(teacher_page.get_by_text(fixture["lesson_title"], exact=True)).to_be_visible()

        # Student sees the real projected course catalog, but no hidden lecture.
        student_page.goto(BASE + "/s/courses")
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_text(fixture["course_title"], exact=True)).to_be_visible()
        course_link = student_page.locator(
            f'a[href="/s/courses/{fixture["course_id"]}"]'
        ).first
        expect(course_link).to_be_visible()
        press(course_link, mobile)
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_text("UI 第一章", exact=True)).to_be_visible()
        expect(student_page.get_by_text(fixture["lecture_title"], exact=True)).to_be_visible()
        expect(
            student_page.get_by_role(
                "link", name=f"打开讲练 {fixture['lesson_title']}", exact=True
            )
        ).to_be_visible()
        expect(student_page.get_by_text(fixture["hidden_title"], exact=True)).to_have_count(0)

        # A normal course unit must enter and complete the formal Kernel course flow.
        unit_link = student_page.locator(
            f'a[href="/s/courses/{fixture["course_id"]}/units/{fixture["unit_id"]}"]'
        ).first
        expect(unit_link).to_be_visible()
        press(unit_link, mobile)
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_role("heading", name="课程练习", exact=True)).to_be_visible()
        assert_no_horizontal_overflow(student_page)
        assert_workspace_topbar_readable(student_page)
        expect(student_page.get_by_text("第 1 次作答", exact=True)).to_be_visible()
        unit_correct_choice = student_page.locator(
            'label:has(input[type="radio"][value="A"])'
        )
        expect(unit_correct_choice).to_be_visible()
        press(unit_correct_choice, mobile)
        press(student_page.get_by_role("button", name="提交本题", exact=True), mobile)
        expect(student_page.get_by_text("判定结果：correct", exact=True)).not_to_be_visible()
        unit_finish = student_page.get_by_role("button", name="确认交卷", exact=True)
        expect(unit_finish).to_be_enabled()
        press(unit_finish, mobile)
        expect(
            student_page.get_by_text("已交卷，当前为只读结果。", exact=True)
        ).to_be_visible()
        expect(student_page.get_by_text("判定结果：correct", exact=True)).to_be_visible()
        unit_first_run = request(
            student,
            f"/api/student/courses/{fixture['course_id']}/units/{fixture['unit_id']}/attempt",
            {},
            role="student",
        )["data"]["runId"]
        student_page.reload()
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_text("判定结果：correct", exact=True)).to_be_visible()
        unit_redo = student_page.get_by_role("button", name="再做一次", exact=True)
        expect(unit_redo).to_be_visible()
        press(unit_redo, mobile)
        expect(student_page.get_by_text("第 2 次作答", exact=True)).to_be_visible()
        unit_second_run = request(
            student,
            f"/api/student/courses/{fixture['course_id']}/units/{fixture['unit_id']}/attempt",
            {},
            role="student",
        )["data"]["runId"]
        assert unit_first_run != unit_second_run, (unit_first_run, unit_second_run)
        student_page.goto(BASE + "/s/v3/runs/" + unit_first_run)
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_text("判定结果：correct", exact=True)).to_be_visible()
        mode = "touch" if mobile else "desktop"
        student_page.screenshot(path=str(REPORT_DIR / f"{mode}-unit.png"), full_page=True)
        student_page.goto(BASE + f"/s/courses/{fixture['course_id']}")
        student_page.wait_for_load_state("networkidle")

        # Open and read a normal lecture through its real course link.
        press(
            student_page.get_by_role(
                "link", name=f"阅读讲义 {fixture['lecture_title']}", exact=True
            ),
            mobile,
        )
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_text(fixture["lecture_text"], exact=True)).to_be_visible()
        student_page.goto(BASE + f"/s/courses/{fixture['course_id']}")
        student_page.wait_for_load_state("networkidle")

        # The visible lesson entry must reach the Kernel course flow, not the retired landing client.
        press(
            student_page.get_by_role(
                "link", name=f"打开讲练 {fixture['lesson_title']}", exact=True
            ),
            mobile,
        )
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_role("heading", name="讲练作答", exact=True)).to_be_visible()
        assert_no_horizontal_overflow(student_page)
        assert_workspace_topbar_readable(student_page)
        expect(student_page.get_by_text("第 1 次作答", exact=True)).to_be_visible()
        correct_choice = student_page.locator(
            'label:has(input[type="radio"][value="B"])'
        )
        expect(correct_choice).to_be_visible()
        press(correct_choice, mobile)
        press(student_page.get_by_role("button", name="提交本题", exact=True), mobile)
        expect(student_page.get_by_text("判定结果：correct", exact=True)).not_to_be_visible()
        finish = student_page.get_by_role("button", name="确认交卷", exact=True)
        expect(finish).to_be_enabled()
        press(finish, mobile)
        expect(
            student_page.get_by_text("已交卷，当前为只读结果。", exact=True)
        ).to_be_visible()
        expect(student_page.get_by_text("判定结果：correct", exact=True)).to_be_visible()

        first_run = request(
            student,
            f"/api/student/lectures/{fixture['lesson_id']}/lesson/attempt?courseId={fixture['course_id']}",
            {},
            role="student",
        )["data"]["runId"]
        student_page.reload()
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_text("判定结果：correct", exact=True)).to_be_visible()

        # Explicit redo creates a second formal run while the first submitted run stays readable.
        redo = student_page.get_by_role("button", name="再做一次", exact=True)
        expect(redo).to_be_visible()
        press(redo, mobile)
        expect(student_page.get_by_text("第 2 次作答", exact=True)).to_be_visible()
        second_run = request(
            student,
            f"/api/student/lectures/{fixture['lesson_id']}/lesson/attempt?courseId={fixture['course_id']}",
            {},
            role="student",
        )["data"]["runId"]
        assert first_run != second_run, (first_run, second_run)
        student_page.goto(BASE + "/s/v3/runs/" + first_run)
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_text("判定结果：correct", exact=True)).to_be_visible()

        # Hiding the entry removes it from both course and lecture navigation.
        request(
            teacher,
            f"/api/teacher/courses/{fixture['course_id']}/catalog",
            {
                "action": "setVisibility",
                "ids": [fixture["lesson_item_id"]],
                "visible": False,
            },
            role="teacher",
        )
        student_page.goto(BASE + f"/s/courses/{fixture['course_id']}")
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_text(fixture["lesson_title"], exact=True)).to_have_count(0)
        student_page.goto(BASE + "/s/lectures")
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_text(fixture["lesson_title"], exact=True)).to_have_count(0)

        # Restoring visibility then revoking membership removes the whole course entry.
        request(
            teacher,
            f"/api/teacher/courses/{fixture['course_id']}/catalog",
            {
                "action": "setVisibility",
                "ids": [fixture["lesson_item_id"]],
                "visible": True,
            },
            role="teacher",
        )
        removed = teacher.request.delete(
            BASE + f"/api/teacher/courses/{fixture['course_id']}/members",
            data={"studentIds": [fixture["student_id"]]},
            headers={"x-portal": "teacher"},
        )
        assert removed.status == 200, removed.text()
        student_page.goto(BASE + "/s/courses")
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_text(fixture["course_title"], exact=True)).to_have_count(0)
        student_page.goto(BASE + "/s/lectures")
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_text(fixture["lesson_title"], exact=True)).to_have_count(0)

        # Submitted owner history survives both hiding and membership revocation.
        student_page.goto(BASE + "/s/v3/runs/" + unit_first_run)
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_text("判定结果：correct", exact=True)).to_be_visible()
        student_page.goto(BASE + "/s/v3/runs/" + first_run)
        student_page.wait_for_load_state("networkidle")
        expect(student_page.get_by_text("判定结果：correct", exact=True)).to_be_visible()
        assert_no_horizontal_overflow(student_page)
        assert not runtime_errors, runtime_errors
        assert not failed_requests, failed_requests
        mode = "touch" if mobile else "desktop"
        student_page.screenshot(path=str(REPORT_DIR / f"{mode}.png"), full_page=True)
        return {
            "mode": mode,
            "passed": True,
            "unitFirstRun": unit_first_run,
            "unitSecondRun": unit_second_run,
            "unitRedoCreatedNewRun": unit_first_run != unit_second_run,
            "firstRun": first_run,
            "secondRun": second_run,
            "redoCreatedNewRun": first_run != second_run,
        }
    except Exception as error:
        mode = "touch" if mobile else "desktop"
        page = locals().get("student_page")
        diagnostic = {"mode": mode, "error": repr(error)}
        if page is not None:
            diagnostic["url"] = page.url
            diagnostic["text"] = page.locator("body").inner_text()[:4000]
            page.screenshot(path=str(REPORT_DIR / f"{mode}-failure.png"), full_page=True)
        (REPORT_DIR / f"{mode}-failure.json").write_text(
            json.dumps(diagnostic, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        raise
    finally:
        student.close()
        teacher.close()


def main():
    results = []
    with sync_playwright() as playwright:
        browser = browser_for(playwright)
        try:
            for mobile in (False, True):
                results.append(run_mode(browser, mobile))
        finally:
            browser.close()
            (REPORT_DIR / "results.json").write_text(
                json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8"
            )
    print(json.dumps(results, ensure_ascii=False))


if __name__ == "__main__":
    main()
