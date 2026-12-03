"""Exercise the published reading page and inspect its IndexedDB with synthetic accounts."""

import json
import sys
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


DELIVERY = "/api/student/events/deliver"
PENDING_JS = """async ([account, lecture]) => {
    if (!(await indexedDB.databases()).some(db => db.name === "tutor-events")) return [];
    const request = indexedDB.open("tutor-events");
    const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    try {
        const prefix = "events:v2:" + JSON.stringify([location.origin, account, "lecture", lecture]) + ":";
        const range = IDBKeyRange.bound(prefix, prefix + "\\uffff");
        const read = db.transaction("pending", "readonly").objectStore("pending").getAll(range);
        const pending = await new Promise((resolve, reject) => {
            read.onsuccess = () => resolve(read.result);
            read.onerror = () => reject(read.error);
        });
        return pending.flatMap(batch => batch.eventIds);
    } finally {
        db.close();
    }
}"""


def check(case):
    origin = case["origin"]
    assert urlsplit(origin).hostname == "127.0.0.1"
    alpha, beta = case["alpha"], case["beta"]
    first, second = case["first"], case["second"]
    receipts = []
    old_calls = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True, executable_path=case["chromium"])
        context = browser.new_context(service_workers="block")
        page = context.new_page()
        fault = "abort"

        def route_delivery(route):
            url = urlsplit(route.request.url)
            path = url.path
            if not route.request.url.startswith(origin + "/"):
                route.abort()
                return
            if path == "/api/student/events":
                old_calls.append(path)
            if path != DELIVERY:
                route.continue_()
                return
            request = route.request.post_data_json
            scope = request["delivery"]
            ids = scope["eventIds"]
            if fault == "abort":
                route.abort()
                return
            response = route.fetch()
            if response.ok:
                reply = response.json()
                receipt = reply["data"]
                receipts.append((scope["ownerId"], scope["lectureId"], ids, receipt))
                if fault == "omit" and scope["ownerId"] == alpha["id"] and scope["lectureId"] == first["id"]:
                    receipt_ids = receipt["acknowledgedIds"]
                    reply["data"] = {**receipt, "acknowledgedIds": receipt_ids[:-1]}
                    route.fulfill(response=response, json=reply)
                    return
            route.fulfill(response=response)

        context.route("**/*", route_delivery)

        def login(account):
            response = context.request.post(
                origin + "/api/auth/student-link-login",
                data={"loginToken": account["linkToken"]},
            )
            assert response.ok, f"Synthetic link login returned {response.status}"

        def open_lecture(lecture):
            page.goto(origin + "/s/lectures/" + lecture["id"])
            expect(page.get_by_role("heading", name=lecture["title"], exact=True).first).to_be_visible()

        def pending(account, lecture):
            return page.evaluate(PENDING_JS, [account["id"], lecture["id"]])

        def wait_pending(account, lecture, predicate):
            return page.wait_for_function(
                f"async args => {{ const ids = await ({PENDING_JS})(args); return ({predicate}) ? ids : false; }}",
                arg=[account["id"], lecture["id"]],
                timeout=15_000,
            ).json_value()

        def delivery_for(account, lecture, ids=()):
            def matches(response):
                if not response.ok or urlsplit(response.url).path != DELIVERY:
                    return False
                scope = response.request.post_data_json["delivery"]
                return scope["ownerId"] == account["id"] and scope["lectureId"] == lecture["id"] and (
                    not ids or bool(set(ids) & set(scope["eventIds"]))
                )
            return matches

        login(alpha)
        open_lecture(first)
        context.set_offline(True)
        offline = wait_pending(alpha, first, "ids.length > 0")
        assert not receipts

        fault = "omit"
        with page.expect_response(delivery_for(alpha, first, offline), timeout=15_000) as incomplete:
            context.set_offline(False)
        reply = incomplete.value.json()["data"]
        assert reply["accepted"] > 0
        missing = incomplete.value.request.post_data_json["delivery"]["eventIds"][-1]
        assert missing not in reply["acknowledgedIds"]
        assert missing in pending(alpha, first)
        retained = set(pending(alpha, first))

        with page.expect_response(delivery_for(alpha, second), timeout=15_000):
            open_lecture(second)
        wait_pending(alpha, second, "ids.length === 0")
        assert retained <= set(pending(alpha, first))

        login(beta)
        with page.expect_response(delivery_for(beta, first), timeout=15_000):
            open_lecture(first)
        wait_pending(beta, first, "ids.length === 0")
        assert retained <= set(pending(alpha, first))
        assert not any(set(ids) & retained for owner, _, ids, _ in receipts if owner == beta["id"])

        fault = "pass"
        login(alpha)
        with page.expect_response(delivery_for(alpha, first, [missing]), timeout=15_000) as replay:
            open_lecture(first)
        assert replay.value.json()["data"]["accepted"] == 0
        assert missing in replay.value.json()["data"]["acknowledgedIds"]
        wait_pending(alpha, first, "ids.length === 0")
        assert not old_calls
        print("Chromium: offline IndexedDB, incomplete 2xx retained, two scopes isolated, same-ID replay retired")
        browser.close()


if __name__ == "__main__":
    check(json.load(sys.stdin))
