"""Single-launch Chromium multi-context JSON-RPC daemon for OwnClass ink E2E suites."""

import contextlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import traceback

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent


def load_suite_module(module_name: str, filename: str):
    spec = importlib.util.spec_from_file_location(module_name, HERE / filename)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot load suite module {filename}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SUITES = {
    "formal-ink": load_suite_module("native_formal_ink_browser", "native-formal-ink-browser.py").run_case,
    "cross-211-215": load_suite_module("stage_211_215_cross_browser", "stage-211-215-cross-browser.py").run_case,
    "offline-211": load_suite_module("stage_211_question_ink_offline", "stage-211-question-ink-offline.py").run_case,
}


def resolve_executable(playwright) -> str:
    candidates = [
        os.environ.get("OWNCLASS_CHROMIUM", "").strip(),
        playwright.chromium.executable_path,
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/usr/bin/google-chrome",
    ]
    for path in candidates:
        if path and os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    raise RuntimeError("No executable Chromium binary found for ink-browser-daemon")


def main() -> None:
    protocol_out = sys.stdout
    with sync_playwright() as playwright:
        executable_path = resolve_executable(playwright)
        browser = playwright.chromium.launch(headless=True, executable_path=executable_path)
        try:
            protocol_out.write(json.dumps({"ready": True, "chromium": executable_path}) + "\n")
            protocol_out.flush()
            for raw_line in sys.stdin:
                line = raw_line.strip()
                if not line:
                    continue
                req_id = None
                try:
                    req = json.loads(line)
                    req_id = req.get("id")
                    suite = req.get("suite")
                    payload = req.get("payload") or {}
                    runner = SUITES.get(suite)
                    if runner is None:
                        raise ValueError(f"Unknown ink suite: {suite!r}")
                    with contextlib.redirect_stdout(sys.stderr):
                        result = runner(browser, payload)
                    response = {"id": req_id, "ok": True, "result": result}
                except Exception:
                    response = {"id": req_id, "ok": False, "error": traceback.format_exc()}
                protocol_out.write(json.dumps(response) + "\n")
                protocol_out.flush()
        finally:
            browser.close()


if __name__ == "__main__":
    main()
