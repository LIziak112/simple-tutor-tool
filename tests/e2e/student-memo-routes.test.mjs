import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { memoListDataSchema, memoSchema, memoShareStateSchema, memoSourceTargetSchema, sharedMemoSchema, } from "@tutor/contract";
import { z } from "zod";
import { afterEach, beforeEach, describe, it } from "node:test";
import { captureEnvKey, createSeededTemplateCache, expect } from "./fixtures/expect-compat.mjs";
import { cloneBlankV3DataDir, openFastV3Server } from "../harness/in-process-v3-server.mjs";

const teacherAuthShellSchema = z.object({
    ok: z.literal(true),
    data: z.object({ id: z.string().min(1) }).passthrough(),
});
const studentCreateShellSchema = z.object({
    ok: z.literal(true),
    data: z.object({
        student: z.object({ id: z.string().min(1) }).passthrough(),
        linkToken: z.string().min(1),
    }),
});
const memoShellSchema = z.object({ ok: z.literal(true), data: memoSchema });
const memoConflictShellSchema = z.object({
    ok: z.literal(false),
    error: z.literal("MEMO_CLIENT_ID_CONFLICT"),
    message: z.string().min(1),
});
const staleMemoShellSchema = z.object({
    ok: z.literal(false),
    error: z.literal("MEMO_STALE_UPLOAD"),
    message: z.string().min(1),
});
const legacyStudentCreateShellSchema = z.object({
    ok: z.literal(true),
    value: z.object({
        studentId: z.string().min(1),
        loginToken: z.string().min(1),
    }),
});
const publicStudentLoginShellSchema = z.object({
    ok: z.literal(true),
    data: z.object({ id: z.uuid() }).passthrough(),
});
const outerMemoCreateShellSchema = z.object({
    ok: z.literal(true),
    value: z.object({ memoId: z.string().min(1) }).passthrough(),
});
const outerMemoListShellSchema = z.object({
    ok: z.literal(true),
    value: z.array(z.object({
        memoId: z.string().min(1),
        content: z.string(),
        tags: z.array(z.string()),
    }).passthrough()),
});
const principalBindingRowSchema = z
    .object({
    namespace_id: z.string().min(1),
    actor_opaque_id: z.string().min(1),
})
    .strict();
const namespaceRowSchema = z.object({ namespace_id: z.string().min(1) }).strict();
const authorityTableRowSchema = z.object({ name: z.string().min(1) }).strict();
const durableMemoKeyRowSchema = z
    .object({
    client_id_hash: z.string().regex(/^[0-9a-f]{64}$/),
    owner_key_hash: z.string().regex(/^[0-9a-f]{64}$/),
    memo_id: z.string().nullable(),
    memo_seq: z.number().int().positive(),
    origin_erasure_seq: z.number().int().nonnegative(),
    state: z.enum(["active", "deleted", "erased"]),
})
    .strict();
const nativeMemoGenerationRowSchema = z
    .object({
    memo_seq: z.number().int().positive(),
    origin_erasure_seq: z.number().int().nonnegative(),
})
    .strict();
const memoListShellSchema = z.object({
    ok: z.literal(true),
    data: memoListDataSchema,
});
const tagShellSchema = z.object({
    ok: z.literal(true),
    data: z.object({ tags: z.array(z.string()) }),
});
const deleteShellSchema = z.object({
    ok: z.literal(true),
    data: z.object({ id: z.string().min(1) }),
});
const shareShellSchema = z.object({
    ok: z.literal(true),
    data: memoShareStateSchema,
});
const sourceTargetShellSchema = z.object({
    ok: z.literal(true),
    data: memoSourceTargetSchema,
});
const sharedListShellSchema = z.object({
    ok: z.literal(true),
    data: z.object({
        memos: z.array(sharedMemoSchema),
        nextCursor: z.string().nullable(),
    }),
});
function cookiePair(response) {
    const header = response.headers.get("set-cookie");
    if (header === null)
        throw new Error("Expected Set-Cookie header");
    return header.split(";", 1)[0] ?? "";
}
async function json(response) {
    return response.json();
}
async function createTeacher(server, loginName, first) {
    const response = await server.app.request(`http://localhost/api/public/teacher/${first ? "setup" : "register"}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ loginName, password: "MemoRoutePass123!" }),
    });
    expect(response.status).toBe(201);
    const body = teacherAuthShellSchema.parse(await json(response));
    return { id: body.data.id, cookie: cookiePair(response) };
}
async function createStudent(server, teacher, suffix) {
    const response = await server.app.request("http://localhost/api/teacher/students", {
        method: "POST",
        headers: {
            cookie: teacher.cookie,
            "content-type": "application/json",
        },
        body: JSON.stringify({
            displayName: `Memo student ${suffix}`,
            loginName: `memo_student_${suffix}`,
            password: "MemoStudentPass123!",
        }),
    });
    expect(response.status).toBe(201);
    const created = studentCreateShellSchema.parse(await json(response)).data;
    const login = await server.app.request(`http://localhost/api/public/s/${encodeURIComponent(created.linkToken)}`);
    expect(login.status).toBe(200);
    return { id: created.student.id, cookie: cookiePair(login) };
}
const getMemoRoutesSeed = createSeededTemplateCache("ownclass-memo-routes-seed-", async (seedDir) => {
    cloneBlankV3DataDir(seedDir, { dbFileName: "ownclass.sqlite", writeSecretFile: false });
    const seedNow = Date.parse("2026-11-27T00:00:00.000Z");
    const server = openFastV3Server({
        databasePath: join(seedDir, "ownclass.sqlite"),
        blobDir: join(seedDir, "blobs"),
        backupDir: join(seedDir, "backups"),
        clock: {
            nowIso: () => new Date(seedNow).toISOString(),
            monotonicMs: () => seedNow,
        },
    });
    const teacher = await createTeacher(server, "memo_owner", true);
    const otherTeacher = await createTeacher(server, "memo_outsider", false);
    const firstStudent = await createStudent(server, teacher, "first");
    const secondStudent = await createStudent(server, teacher, "second");
    return { server, meta: { teacher, otherTeacher, firstStudent, secondStudent } };
});

async function createFixture(root) {
    let nowMs = Date.parse("2026-11-27T00:00:00.000Z");
    const setNow = (iso) => {
        const parsed = Date.parse(iso);
        if (!Number.isFinite(parsed))
            throw new Error(`Invalid test time: ${iso}`);
        nowMs = parsed;
    };
    const openServer = () => openFastV3Server({
        databasePath: join(root, "ownclass.sqlite"),
        blobDir: join(root, "blobs"),
        backupDir: join(root, "backups"),
        clock: {
            nowIso: () => new Date(nowMs).toISOString(),
            monotonicMs: () => nowMs,
        },
    });
    const seed = await getMemoRoutesSeed();
    cpSync(seed.dir, root, { recursive: true });
    const server = openServer();
    const { teacher, otherTeacher, firstStudent, secondStudent } = seed.meta;
    const fixture = {
        server,
        teacher,
        otherTeacher,
        firstStudent,
        secondStudent,
        setNow,
        restart: () => {
            fixture.server.close();
            fixture.server = openServer();
        },
    };
    return fixture;
}
function studentHeaders(student) {
    return {
        cookie: student.cookie,
        "content-type": "application/json",
        "x-tutor-memo-account": student.id,
    };
}
function reenrollStudent(fixture, namespaceId) {
    const { id, cookie } = fixture.firstStudent;
    expect(fixture.server.sessionStore.findByToken(cookie.split("=")[1] ?? "")).toBeNull();
    // Reuse the stable principal to test that memo tombstones and sequence counters survive enrollment.
    const now = "2026-11-27T00:00:01.000Z";
    fixture.setNow(now);
    fixture.server.handle.app.kernel.store.db.prepare(`INSERT INTO host_students
    (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(id, namespaceId, "Returning memo student", randomUUID(), "2027-11-27T00:00:00Z", now);
    const session = fixture.server.sessionStore.createSession({ subjectType: "student", subjectId: id, namespaceId, nowIso: now });
    return { id, cookie: `tutor_student_session=${session.token}` };
}
async function createMemo(fixture, student, input) {
    const response = await fixture.server.app.request("http://localhost/api/student/memos", {
        method: "POST",
        headers: studentHeaders(student),
        body: JSON.stringify({
            ...input,
            anchor: { kind: "none" },
            device: "desktop",
        }),
    });
    const body = memoShellSchema.parse(await json(response));
    return { status: response.status, memo: body.data };
}
async function createLegacyStudent(fixture) {
    const createdResponse = await fixture.server.app.request("http://localhost/api/students", {
        method: "POST",
        headers: {
            cookie: fixture.teacher.cookie,
            "content-type": "application/json",
            "x-portal": "teacher",
        },
        body: JSON.stringify({ displayName: "Legacy memo student" }),
    });
    expect(createdResponse.status).toBe(201);
    const created = legacyStudentCreateShellSchema.parse(await json(createdResponse)).value;
    const login = await fixture.server.app.request(`http://localhost/api/public/s/${encodeURIComponent(created.loginToken)}`);
    expect(login.status).toBe(200);
    const publicId = publicStudentLoginShellSchema.parse(await json(login)).data.id;
    return {
        id: publicId,
        rawId: created.studentId,
        cookie: cookiePair(login),
    };
}
function adminHeaders(fixture) {
    return {
        cookie: fixture.teacher.cookie,
        "content-type": "application/json",
        "x-portal": "teacher",
    };
}
async function shareMemo(fixture, student, memoId) {
    const response = await fixture.server.app.request(`http://localhost/api/student/memos/${encodeURIComponent(memoId)}/share`, {
        method: "PUT",
        headers: studentHeaders(student),
        body: JSON.stringify({ teacherId: fixture.teacher.id }),
    });
    expect(response.status).toBe(200);
    shareShellSchema.parse(await json(response));
}
function studentNamespaceId(fixture, principalId) {
    return namespaceRowSchema.parse(fixture.server.handle.app.kernel.store.db
        .prepare(`SELECT namespace_id
         FROM host_students
         WHERE student_id = ?`)
        .get(principalId)).namespace_id;
}
function learnerOpaqueId(fixture, principalId) {
    return principalBindingRowSchema.parse(fixture.server.handle.app.kernel.store.db
        .prepare(`SELECT namespace_id, actor_opaque_id
         FROM principal_bindings
         WHERE principal_id = ?`)
        .get(principalId)).actor_opaque_id;
}
async function eraseSubject(fixture, principalId, eraseOpId, opaqueId = learnerOpaqueId(fixture, principalId)) {
    return fixture.server.app.request("http://localhost/api/v3/authority/erasure", {
        method: "POST",
        headers: adminHeaders(fixture),
        body: JSON.stringify({
            eraseOpId,
            scope: {
                scope: "subject",
                learnerOpaqueId: opaqueId,
            },
        }),
    });
}
describe("student memo routes", { timeout: 30_000 }, () => {
    let root;
    let fixture;
    let restoreSecret = () => {};
    beforeEach(async () => {
        restoreSecret = captureEnvKey("OWNCLASS_SECRET_KEY");
        process.env.OWNCLASS_SECRET_KEY = "synthetic-memo-routes-secret-key";
        root = mkdtempSync(join(tmpdir(), "ownclass-memo-routes-"));
        fixture = await createFixture(root);
    });
    afterEach(() => {
        fixture?.server?.close();
        if (root) rmSync(root, { recursive: true, force: true });
        restoreSecret();
    });
    it("requires a student session before validating or reading a memo", async () => {
        const base = "/api/student/memos";
        for (const [method, path] of [
            ["GET", base + "?limit=0"], ["POST", base],
            ["PATCH", base + "/missing"], ["DELETE", base + "/missing"],
        ]) {
            const response = await fixture.server.app.request(path, { method });
            expect(response.status).toBe(401);
            expect(await json(response)).toEqual({ ok: false, error: "UNAUTHORIZED", message: "未登录学生账号。" });
        }
    });
    it("accepts legacy text input and lets only its owner patch the original", async () => {
        const headers = studentHeaders(fixture.firstStudent);
        const created = await fixture.server.app.request("/api/student/memos", {
            method: "POST", headers, body: JSON.stringify({ content: "  Legacy text  ", tags: ["复习"] }),
        });
        expect(created.status).toBe(201);
        const { data: original } = memoShellSchema.parse(await json(created));
        expect(original.text).toBe("Legacy text");
        const path = `/api/student/memos/${original.id}`;
        const patch = { method: "PATCH", body: JSON.stringify({ text: "  Revised text  " }) };
        const foreign = await fixture.server.app.request(path, { ...patch, headers: studentHeaders(fixture.secondStudent) });
        expect(foreign.status).toBe(404);
        expect(await json(foreign)).toMatchObject({ ok: false, error: "MEMO_NOT_FOUND" });
        const edited = await fixture.server.app.request(path, { ...patch, headers });
        expect(edited.status).toBe(200);
        expect(memoShellSchema.parse(await json(edited)).data).toEqual({ ...original, text: "Revised text" });
    });
    it("continues tied timestamps by sequence and keeps cursor responses private", async () => {
        const student = fixture.firstStudent;
        const headers = studentHeaders(student);
        const recordedAt = "2026-11-27T01:00:00.000Z";
        const first = await createMemo(fixture, student, { clientId: randomUUID(), text: "First", recordedAt });
        const second = await createMemo(fixture, student, { clientId: randomUUID(), text: "Second", recordedAt });
        const list = "/api/student/memos?limit=1";
        const response = await fixture.server.app.request(list, { headers });
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        const page = memoListShellSchema.parse(await json(response)).data;
        expect(page.memos.map(memo => memo.id)).toEqual([second.memo.id]);
        if (!page.nextCursor)
            throw new Error("Expected a cursor for the second page");
        const next = await fixture.server.app.request(list + "&cursor=" + encodeURIComponent(page.nextCursor), { headers });
        const last = memoListShellSchema.parse(await json(next)).data;
        expect(last.memos.map(memo => memo.id)).toEqual([first.memo.id]);
        expect(last.nextCursor).toBeNull();
        const invalid = await fixture.server.app.request(list + "&cursor=invalid", { headers });
        expect(invalid.status).toBe(400);
        expect(invalid.headers.get("cache-control")).toBe("private, no-store");
        expect(await json(invalid)).toEqual({ ok: false, error: "VALIDATION_ERROR", message: "随笔分页游标无效。" });
    });
    it("keeps text memo idempotency owner-safe and honors tag, kind, and sequence filters", async () => {
        const sharedClientId = randomUUID();
        const first = await createMemo(fixture, fixture.firstStudent, {
            clientId: sharedClientId,
            text: "Original owner text",
            tags: ["易错", "易错"],
            recordedAt: "2026-11-27T01:00:00.000Z",
        });
        const second = await createMemo(fixture, fixture.firstStudent, {
            clientId: randomUUID(),
            text: "Second memo",
            tags: ["疑问"],
            recordedAt: "2026-11-27T02:00:00.000Z",
        });
        const collisionResponse = await fixture.server.app.request("http://localhost/api/student/memos", {
            method: "POST",
            headers: studentHeaders(fixture.secondStudent),
            body: JSON.stringify({
                clientId: sharedClientId,
                text: "Must reject another owner",
                tags: ["待办"],
                recordedAt: "2026-11-27T03:00:00.000Z",
                anchor: { kind: "none" },
                device: "desktop",
            }),
        });
        const replay = await createMemo(fixture, fixture.firstStudent, {
            clientId: sharedClientId,
            text: "Must not overwrite",
            tags: ["灵感"],
            recordedAt: "2026-11-27T04:00:00.000Z",
        });
        expect(first.status).toBe(201);
        expect(collisionResponse.status).toBe(409);
        expect(memoConflictShellSchema.parse(await json(collisionResponse)).error).toBe("MEMO_CLIENT_ID_CONFLICT");
        expect(replay.status).toBe(200);
        expect(replay.memo).toEqual(first.memo);
        expect(first.memo.tags).toEqual(["易错"]);
        expect(first.memo.text).toBe("Original owner text");
        expect(first.memo.seq).toBe(1);
        expect(second.memo.seq).toBe(2);
        const list = memoListShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos", { headers: { cookie: fixture.firstStudent.cookie } }))).data;
        expect(list.memos.map((memo) => memo.text)).toEqual([
            "Second memo",
            "Original owner text",
        ]);
        const otherOwnerList = memoListShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos", { headers: { cookie: fixture.secondStudent.cookie } }))).data;
        expect(otherOwnerList.memos).toEqual([]);
        const tagged = memoListShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos?tag=%E6%98%93%E9%94%99", { headers: { cookie: fixture.firstStudent.cookie } }))).data;
        expect(tagged.memos.map((memo) => memo.id)).toEqual([first.memo.id]);
        const textOnly = memoListShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos?kind=text&seqFrom=2&seqTo=2", { headers: { cookie: fixture.firstStudent.cookie } }))).data;
        expect(textOnly.memos.map((memo) => memo.id)).toEqual([second.memo.id]);
        const mediaOnly = memoListShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos?kind=voice", { headers: { cookie: fixture.firstStudent.cookie } }))).data;
        expect(mediaOnly.memos).toEqual([]);
        const tags = tagShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos/tags", { headers: { cookie: fixture.firstStudent.cookie } }))).data.tags;
        expect(tags).toEqual(["疑问", "易错"]);
        const forbiddenDelete = await fixture.server.app.request(`http://localhost/api/student/memos/${encodeURIComponent(first.memo.id)}`, { method: "DELETE", headers: { cookie: fixture.secondStudent.cookie } });
        expect(forbiddenDelete.status).toBe(404);
        const deletedResponse = await fixture.server.app.request(`http://localhost/api/student/memos/${encodeURIComponent(first.memo.id)}`, { method: "DELETE", headers: { cookie: fixture.firstStudent.cookie } });
        expect(deletedResponse.status).toBe(200);
        expect(deleteShellSchema.parse(await json(deletedResponse)).data).toEqual({
            id: first.memo.id,
        });
    });
    it("authenticates and validates a share request before looking up its memo", async () => {
        const path = `/api/student/memos/${randomUUID()}/share`;
        const request = { method: "PUT", body: "{}", headers: { "content-type": "application/json" } };
        const unauthenticated = await fixture.server.app.request(path, request);
        expect(unauthenticated.status).toBe(401);
        expect(await json(unauthenticated)).toMatchObject({ ok: false, error: "UNAUTHORIZED" });
        const headers = studentHeaders(fixture.firstStudent);
        const invalid = await fixture.server.app.request(path, { ...request, headers });
        expect(invalid.status).toBe(400);
        expect(await json(invalid)).toMatchObject({ ok: false, error: "VALIDATION_ERROR" });
        const missing = await fixture.server.app.request(path, {
            ...request, headers, body: JSON.stringify({ teacherId: fixture.teacher.id }),
        });
        expect(missing.status).toBe(404);
        expect(await json(missing)).toMatchObject({ ok: false, error: "MEMO_NOT_FOUND" });
    });
    it("shares a legacy memo by public ID and returns that ID on repeated revocation", async () => {
        const student = fixture.firstStudent;
        const namespaceId = studentNamespaceId(fixture, student.id);
        const db = fixture.server.handle.app.kernel.store.db;
        const storedId = "legacy-memo-before-public-ids";
        db.prepare(`INSERT INTO host_memos (memo_id, namespace_id, owner_principal_id, content, tags_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`).run(storedId, namespaceId, student.id, "Legacy share", "[]", "2026-11-27T01:00:00.000Z");
        const headers = { cookie: student.cookie };
        const listed = await fixture.server.app.request("/api/student/memos", { headers });
        const [memo] = memoListShellSchema.parse(await json(listed)).data.memos;
        if (!memo)
            throw new Error("Expected the legacy memo in the student's list");
        expect(memo.id).not.toBe(storedId);
        await shareMemo(fixture, student, memo.id);
        const storedShare = db.prepare("SELECT teacher_id FROM host_memo_shares WHERE namespace_id = ? AND owner_principal_id = ? AND memo_id = ?");
        expect(storedShare.get(namespaceId, student.id, storedId)).toEqual({ teacher_id: fixture.teacher.id });
        for (let attempt = 0; attempt < 2; attempt++) {
            const revoked = await fixture.server.app.request(`/api/student/memos/${memo.id}/share`, { method: "DELETE", headers });
            expect(revoked.status).toBe(200);
            expect(deleteShellSchema.parse(await json(revoked)).data.id).toBe(memo.id);
        }
        expect(storedShare.get(namespaceId, student.id, storedId)).toBeUndefined();
    });
    it("shares one owned memo only with its verified teacher and revokes that projection", async () => {
        const created = await createMemo(fixture, fixture.firstStudent, {
            clientId: randomUUID(),
            text: "Share only this memo",
            tags: ["复习"],
            recordedAt: "2026-11-27T05:00:00.000Z",
        });
        const memoPath = `http://localhost/api/student/memos/${encodeURIComponent(created.memo.id)}`;
        const source = await fixture.server.app.request(`${memoPath}/source-target`, {
            headers: { cookie: fixture.firstStudent.cookie },
        });
        expect(source.status).toBe(200);
        expect(sourceTargetShellSchema.parse(await json(source)).data).toEqual({
            kind: "unavailable",
        });
        const hiddenSource = await fixture.server.app.request(`${memoPath}/source-target`, { headers: { cookie: fixture.secondStudent.cookie } });
        expect(hiddenSource.status).toBe(404);
        const initialState = await fixture.server.app.request(`${memoPath}/share`, {
            headers: { cookie: fixture.firstStudent.cookie },
        });
        expect(initialState.status).toBe(200);
        expect(shareShellSchema.parse(await json(initialState)).data).toEqual({
            teacherId: null,
            availableTeacherId: fixture.teacher.id,
        });
        const wrongTeacher = await fixture.server.app.request(`${memoPath}/share`, {
            method: "PUT",
            headers: studentHeaders(fixture.firstStudent),
            body: JSON.stringify({ teacherId: fixture.otherTeacher.id }),
        });
        expect(wrongTeacher.status).toBe(404);
        const shared = await fixture.server.app.request(`${memoPath}/share`, {
            method: "PUT",
            headers: studentHeaders(fixture.firstStudent),
            body: JSON.stringify({ teacherId: fixture.teacher.id }),
        });
        expect(shared.status).toBe(200);
        expect(shareShellSchema.parse(await json(shared)).data.teacherId).toBe(fixture.teacher.id);
        const teacherList = await fixture.server.app.request(`http://localhost/api/teacher/students/${encodeURIComponent(fixture.firstStudent.id)}/memos`, { headers: { cookie: fixture.teacher.cookie } });
        expect(teacherList.status).toBe(200);
        const projected = sharedListShellSchema.parse(await json(teacherList)).data;
        expect(projected.memos).toHaveLength(1);
        expect(projected.memos[0]).toMatchObject({
            id: created.memo.id,
            text: "Share only this memo",
            tags: ["复习"],
            sourceLabel: null,
        });
        const foreignTeacherList = await fixture.server.app.request(`http://localhost/api/teacher/students/${encodeURIComponent(fixture.firstStudent.id)}/memos`, { headers: { cookie: fixture.otherTeacher.cookie } });
        expect(foreignTeacherList.status).toBe(404);
        const hiddenShare = await fixture.server.app.request(`${memoPath}/share`, {
            headers: { cookie: fixture.secondStudent.cookie },
        });
        expect(hiddenShare.status).toBe(404);
        const revoked = await fixture.server.app.request(`${memoPath}/share`, {
            method: "DELETE",
            headers: { cookie: fixture.firstStudent.cookie },
        });
        expect(revoked.status).toBe(200);
        expect(deleteShellSchema.parse(await json(revoked)).data).toEqual({
            id: created.memo.id,
        });
        const afterRevoke = sharedListShellSchema.parse(await json(await fixture.server.app.request(`http://localhost/api/teacher/students/${encodeURIComponent(fixture.firstStudent.id)}/memos`, { headers: { cookie: fixture.teacher.cookie } }))).data;
        expect(afterRevoke.memos).toEqual([]);
    });
    it("rejects a stale outbox retry after the original memo is deleted", async () => {
        const clientId = randomUUID();
        const created = await createMemo(fixture, fixture.firstStudent, {
            clientId,
            text: "Delete without resurrection",
            recordedAt: "2026-11-27T06:00:00.000Z",
        });
        const deleted = await fixture.server.app.request(`http://localhost/api/student/memos/${encodeURIComponent(created.memo.id)}`, { method: "DELETE", headers: { cookie: fixture.firstStudent.cookie } });
        expect(deleted.status).toBe(200);
        const retried = await fixture.server.app.request("http://localhost/api/student/memos", {
            method: "POST",
            headers: studentHeaders(fixture.firstStudent),
            body: JSON.stringify({
                clientId,
                text: "Delete without resurrection",
                recordedAt: "2026-11-27T06:00:00.000Z",
                anchor: { kind: "none" },
                device: "desktop",
            }),
        });
        expect(retried.status).toBe(409);
        staleMemoShellSchema.parse(await json(retried));
        const listed = memoListShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos", { headers: { cookie: fixture.firstStudent.cookie } }))).data;
        expect(listed.memos).toEqual([]);
    });
    it("persists legacy sequence backfill and never reuses a deleted sequence", async () => {
        const namespaceId = studentNamespaceId(fixture, fixture.firstStudent.id);
        const db = fixture.server.handle.app.kernel.store.db;
        const firstLegacyId = randomUUID();
        const secondLegacyId = randomUUID();
        const insert = db.prepare(`INSERT INTO host_memos
       (memo_id, namespace_id, owner_principal_id, run_id, node_id, content, tags_json, created_at)
       VALUES (?, ?, ?, NULL, NULL, ?, ?, ?)`);
        insert.run(firstLegacyId, namespaceId, fixture.firstStudent.id, "Legacy first", JSON.stringify(["易错"]), "2026-11-27T01:00:00.000Z");
        insert.run(secondLegacyId, namespaceId, fixture.firstStudent.id, "Legacy second", JSON.stringify(["疑问"]), "2026-11-27T02:00:00.000Z");
        const before = memoListShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos", { headers: { cookie: fixture.firstStudent.cookie } }))).data;
        const first = before.memos.find((memo) => memo.text === "Legacy first");
        const second = before.memos.find((memo) => memo.text === "Legacy second");
        expect(first?.seq).toBe(1);
        expect(second?.seq).toBe(2);
        if (first === undefined)
            throw new Error("Missing first legacy memo");
        const deleted = await fixture.server.app.request(`http://localhost/api/student/memos/${encodeURIComponent(first.id)}`, { method: "DELETE", headers: { cookie: fixture.firstStudent.cookie } });
        expect(deleted.status).toBe(200);
        const afterDelete = memoListShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos", { headers: { cookie: fixture.firstStudent.cookie } }))).data;
        expect(afterDelete.memos.find((memo) => memo.text === "Legacy second")?.seq).toBe(2);
        const third = await createMemo(fixture, fixture.firstStudent, {
            clientId: randomUUID(),
            text: "After deleted sequence",
            recordedAt: "2026-11-27T03:00:00.000Z",
        });
        expect(third.memo.seq).toBe(3);
    });
    it("normalizes recordedAt offsets before sorting and since filtering", async () => {
        const early = await createMemo(fixture, fixture.firstStudent, {
            clientId: randomUUID(),
            text: "One UTC",
            recordedAt: "2026-11-27T09:00:00+08:00",
        });
        const late = await createMemo(fixture, fixture.firstStudent, {
            clientId: randomUUID(),
            text: "Three UTC",
            recordedAt: "2026-11-27T03:00:00.000Z",
        });
        expect(early.memo.recordedAt).toBe("2026-11-27T01:00:00.000Z");
        expect(late.memo.recordedAt).toBe("2026-11-27T03:00:00.000Z");
        const ordered = memoListShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos", { headers: { cookie: fixture.firstStudent.cookie } }))).data;
        expect(ordered.memos.map((memo) => memo.text)).toEqual([
            "Three UTC",
            "One UTC",
        ]);
        const since = memoListShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos?since=2026-11-27T02%3A00%3A00.000Z", { headers: { cookie: fixture.firstStudent.cookie } }))).data;
        expect(since.memos.map((memo) => memo.text)).toEqual(["Three UTC"]);
    });
    it("permanently erases text memos and shares across recovery replay", async () => {
        const clientId = randomUUID();
        const created = await createMemo(fixture, fixture.firstStudent, {
            clientId,
            text: "Must never resurrect",
            tags: ["待办"],
            recordedAt: "2026-11-27T06:00:00.000Z",
        });
        const memoPath = `http://localhost/api/student/memos/${encodeURIComponent(created.memo.id)}`;
        const shared = await fixture.server.app.request(`${memoPath}/share`, {
            method: "PUT",
            headers: studentHeaders(fixture.firstStudent),
            body: JSON.stringify({ teacherId: fixture.teacher.id }),
        });
        expect(shared.status).toBe(200);
        shareShellSchema.parse(await json(shared));
        const adminHeaders = {
            cookie: fixture.teacher.cookie,
            "content-type": "application/json",
            "x-portal": "teacher",
        };
        const backup = await fixture.server.app.request("http://localhost/api/admin/backup", {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({ filename: "memo-before-erasure.db" }),
        });
        expect(backup.status).toBe(200);
        const binding = principalBindingRowSchema.parse(fixture.server.handle.app.kernel.store.db
            .prepare(`SELECT namespace_id, actor_opaque_id
           FROM principal_bindings
           WHERE principal_id = ?`)
            .get(fixture.firstStudent.id));
        const erased = await fixture.server.app.request("http://localhost/api/v3/authority/erasure", {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
                eraseOpId: `erase-memos-${randomUUID()}`,
                scope: {
                    scope: "subject",
                    learnerOpaqueId: binding.actor_opaque_id,
                },
            }),
        });
        expect(erased.status).toBe(200);
        const assertErased = async () => {
            expect((await fixture.server.app.request("http://localhost/api/student/memos", { headers: { cookie: fixture.firstStudent.cookie } })).status).toBe(401);
            expect((await fixture.server.app.request(`http://localhost/api/teacher/students/${encodeURIComponent(fixture.firstStudent.id)}/memos`, { headers: { cookie: fixture.teacher.cookie } })).status).toBe(404);
            const db = fixture.server.handle.app.kernel.store.db;
            expect(db.prepare("SELECT 1 FROM host_memos WHERE memo_id = ?").get(created.memo.id)).toBeUndefined();
            expect(db.prepare("SELECT 1 FROM host_memo_shares WHERE memo_id = ?").get(created.memo.id)).toBeUndefined();
        };
        const assertStale = async (student) => {
            const response = await fixture.server.app.request("http://localhost/api/student/memos", {
                method: "POST", headers: studentHeaders(student),
                body: JSON.stringify({ clientId, text: "Must never resurrect", recordedAt: "2026-11-27T06:00:00.000Z",
                    anchor: { kind: "none" }, device: "desktop" }),
            });
            expect(response.status).toBe(409);
            staleMemoShellSchema.parse(await json(response));
        };
        await assertErased();
        await assertStale(reenrollStudent(fixture, binding.namespace_id));
        const restored = await fixture.server.app.request("http://localhost/api/admin/restore", {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({ filename: "memo-before-erasure.db" }),
        });
        expect(restored.status).toBe(200);
        await assertErased();
        await assertStale(reenrollStudent(fixture, binding.namespace_id));
    });
    it("gives the native memo writer the same generation, sequence, and actor-binding guarantees", async () => {
        let student = fixture.firstStudent;
        const createOuterMemo = async (content) => {
            const response = await fixture.server.app.request("http://localhost/api/memos", {
                method: "POST",
                headers: {
                    cookie: student.cookie,
                    "content-type": "application/json",
                    "x-portal": "student",
                },
                body: JSON.stringify({ content, tags: ["易错"] }),
            });
            expect(response.status).toBe(201);
            return outerMemoCreateShellSchema.parse(await json(response)).value.memoId;
        };
        const listOuterMemos = async () => {
            const response = await fixture.server.app.request("http://localhost/api/memos", {
                headers: {
                    cookie: student.cookie,
                    "x-portal": "student",
                },
            });
            expect(response.status).toBe(200);
            return outerMemoListShellSchema
                .parse(await json(response))
                .value.map((memo) => memo.memoId);
        };
        const oldMemoId = await createOuterMemo("Native before erasure");
        const namespaceId = studentNamespaceId(fixture, student.id);
        const opaqueId = learnerOpaqueId(fixture, student.id);
        const eraseOpId = `erase-native-memo-${randomUUID()}`;
        expect((await eraseSubject(fixture, fixture.firstStudent.id, eraseOpId)).status).toBe(200);
        expect((await fixture.server.app.request("http://localhost/api/memos", {
            headers: { cookie: student.cookie, "x-portal": "student" },
        })).status).toBe(401);
        student = reenrollStudent(fixture, namespaceId);
        expect(await listOuterMemos()).not.toContain(oldMemoId);
        const freshMemoId = await createOuterMemo("Native after erasure");
        expect(nativeMemoGenerationRowSchema.parse(fixture.server.handle.app.kernel.store.db
            .prepare(`SELECT memo_seq, origin_erasure_seq
             FROM host_memos
             WHERE memo_id = ?`)
            .get(freshMemoId))).toEqual({ memo_seq: 2, origin_erasure_seq: 2 });
        expect((await eraseSubject(fixture, student.id, eraseOpId, opaqueId)).status).toBe(200);
        expect(await listOuterMemos()).toEqual([freshMemoId]);
        const backup = await fixture.server.app.request("http://localhost/api/admin/backup", {
            method: "POST",
            headers: adminHeaders(fixture),
            body: JSON.stringify({ filename: "native-memo-after-erasure.db" }),
        });
        expect(backup.status).toBe(200);
        const restored = await fixture.server.app.request("http://localhost/api/admin/restore", {
            method: "POST",
            headers: adminHeaders(fixture),
            body: JSON.stringify({ filename: "native-memo-after-erasure.db" }),
        });
        expect(restored.status).toBe(200);
        expect(await listOuterMemos()).toEqual([freshMemoId]);
    });
    it("keeps erased client tombstones and sequence high-water across an older restore and restart", async () => {
        const namespaceId = studentNamespaceId(fixture, fixture.firstStudent.id);
        const backup = await fixture.server.app.request("http://localhost/api/admin/backup", {
            method: "POST",
            headers: adminHeaders(fixture),
            body: JSON.stringify({ filename: "memo-before-created.db" }),
        });
        expect(backup.status).toBe(200);
        const erasedClientId = randomUUID();
        const erasedMemo = await createMemo(fixture, fixture.firstStudent, {
            clientId: erasedClientId,
            text: "Created after the old backup",
            recordedAt: "2026-11-27T07:00:00.000Z",
        });
        expect(erasedMemo.memo.seq).toBe(1);
        expect((await eraseSubject(fixture, fixture.firstStudent.id, `erase-after-old-backup-${randomUUID()}`)).status).toBe(200);
        const authoritySnapshot = join(root, "authority-with-memo-state.db");
        fixture.server.authorityStore.backupToFile(authoritySnapshot);
        const authorityProbe = new Database(authoritySnapshot, {
            readonly: true,
            fileMustExist: true,
        });
        try {
            const tables = z.array(authorityTableRowSchema).parse(authorityProbe
                .prepare(`SELECT name
             FROM sqlite_master
             WHERE type = 'table' AND name IN
               ('host_memo_client_keys', 'host_memo_owner_sequences')
             ORDER BY name`)
                .all());
            expect(tables.map((table) => table.name)).toEqual([
                "host_memo_client_keys",
                "host_memo_owner_sequences",
            ]);
            const durableKeys = z.array(durableMemoKeyRowSchema).parse(authorityProbe
                .prepare(`SELECT client_id_hash, owner_key_hash, memo_id, memo_seq,
                    origin_erasure_seq, state
             FROM host_memo_client_keys`)
                .all());
            expect(durableKeys).toHaveLength(1);
            expect(durableKeys[0]?.state).toBe("erased");
            expect(durableKeys[0]?.memo_id).toBeNull();
            expect(JSON.stringify(durableKeys)).not.toContain("Created after the old backup");
        }
        finally {
            authorityProbe.close();
        }
        const restored = await fixture.server.app.request("http://localhost/api/admin/restore", {
            method: "POST",
            headers: adminHeaders(fixture),
            body: JSON.stringify({ filename: "memo-before-created.db" }),
        });
        expect(restored.status).toBe(200);
        expect((await fixture.server.app.request("http://localhost/api/student/memos", {
            headers: { cookie: fixture.firstStudent.cookie },
        })).status).toBe(401);
        const student = reenrollStudent(fixture, namespaceId);
        const retry = async () => fixture.server.app.request("http://localhost/api/student/memos", {
            method: "POST",
            headers: studentHeaders(student),
            body: JSON.stringify({
                clientId: erasedClientId,
                text: "Created after the old backup",
                recordedAt: "2026-11-27T07:00:00.000Z",
                anchor: { kind: "none" },
                device: "desktop",
            }),
        });
        const staleAfterRestore = await retry();
        expect(staleAfterRestore.status).toBe(409);
        staleMemoShellSchema.parse(await json(staleAfterRestore));
        const afterRestore = await createMemo(fixture, student, {
            clientId: randomUUID(),
            text: "Sequence after the old restore",
            recordedAt: "2026-11-27T08:00:00.000Z",
        });
        expect(afterRestore.memo.seq).toBe(2);
        fixture.restart();
        const staleAfterRestart = await retry();
        expect(staleAfterRestart.status).toBe(409);
        staleMemoShellSchema.parse(await json(staleAfterRestart));
        const afterRestart = await createMemo(fixture, student, {
            clientId: randomUUID(),
            text: "Sequence after restart",
            recordedAt: "2026-11-27T09:00:00.000Z",
        });
        expect(afterRestart.memo.seq).toBe(3);
    });
    for (const kind of ["native", "legacy"]) {
        it(`does not resurrect a deleted ${kind} memo from an older backup`, async () => {
        const created = await fixture.server.app.request("http://localhost/api/memos", {
            method: "POST",
            headers: {
                cookie: fixture.firstStudent.cookie,
                "content-type": "application/json",
                "x-portal": "student",
            },
            body: JSON.stringify({ content: "Native memo deleted after backup", tags: ["易错"] }),
        });
        expect(created.status).toBe(201);
        const memoId = outerMemoCreateShellSchema.parse(await json(created)).value.memoId;
        if (kind === "legacy") {
            fixture.server.handle.app.kernel.store.db.prepare("UPDATE host_memos SET memo_seq = NULL, recorded_at_utc = NULL WHERE memo_id = ?").run(memoId);
        }
        const backup = await fixture.server.app.request("http://localhost/api/admin/backup", {
            method: "POST",
            headers: adminHeaders(fixture),
            body: JSON.stringify({ filename: "native-before-delete.db" }),
        });
        expect(backup.status).toBe(200);
        const listMemos = async () => memoListShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos", {
            headers: { cookie: fixture.firstStudent.cookie },
        }))).data.memos;
        const listed = await listMemos();
        expect(listed).toHaveLength(1);
        const deleted = await fixture.server.app.request(`http://localhost/api/student/memos/${encodeURIComponent(listed[0].id)}`, { method: "DELETE", headers: { cookie: fixture.firstStudent.cookie } });
        expect(deleted.status).toBe(200);
        expect(await listMemos()).toEqual([]);
        const restored = await fixture.server.app.request("http://localhost/api/admin/restore", {
            method: "POST",
            headers: adminHeaders(fixture),
            body: JSON.stringify({ filename: "native-before-delete.db" }),
        });
        expect(restored.status).toBe(200);
        expect(await listMemos()).toEqual([]);
        fixture.restart();
        expect(await listMemos()).toEqual([]);
        });
    }
    it("keeps a normal-deletion tombstone when an older backup is restored and the server restarts", async () => {
        const deletedClientId = randomUUID();
        const created = await createMemo(fixture, fixture.firstStudent, {
            clientId: deletedClientId,
            text: "Deleted after the backup",
            recordedAt: "2026-11-27T07:00:00.000Z",
        });
        expect(created.memo.seq).toBe(1);
        const backup = await fixture.server.app.request("http://localhost/api/admin/backup", {
            method: "POST",
            headers: adminHeaders(fixture),
            body: JSON.stringify({ filename: "memo-before-delete.db" }),
        });
        expect(backup.status).toBe(200);
        const deleted = await fixture.server.app.request(`http://localhost/api/student/memos/${encodeURIComponent(created.memo.id)}`, { method: "DELETE", headers: { cookie: fixture.firstStudent.cookie } });
        expect(deleted.status).toBe(200);
        const restored = await fixture.server.app.request("http://localhost/api/admin/restore", {
            method: "POST",
            headers: adminHeaders(fixture),
            body: JSON.stringify({ filename: "memo-before-delete.db" }),
        });
        expect(restored.status).toBe(200);
        const expectDeletedState = async () => {
            const listed = memoListShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos", { headers: { cookie: fixture.firstStudent.cookie } }))).data;
            expect(listed.memos).toEqual([]);
            const retried = await fixture.server.app.request("http://localhost/api/student/memos", {
                method: "POST",
                headers: studentHeaders(fixture.firstStudent),
                body: JSON.stringify({
                    clientId: deletedClientId,
                    text: "Deleted after the backup",
                    recordedAt: "2026-11-27T07:00:00.000Z",
                    anchor: { kind: "none" },
                    device: "desktop",
                }),
            });
            expect(retried.status).toBe(409);
            staleMemoShellSchema.parse(await json(retried));
        };
        await expectDeletedState();
        fixture.restart();
        await expectDeletedState();
        const fresh = await createMemo(fixture, fixture.firstStudent, {
            clientId: randomUUID(),
            text: "Sequence after durable deletion",
            recordedAt: "2026-11-27T08:00:00.000Z",
        });
        expect(fresh.memo.seq).toBe(2);
    });
    it("does not let an idempotent erasure retry remove post-erasure memos", async () => {
        const namespaceId = studentNamespaceId(fixture, fixture.firstStudent.id);
        await createMemo(fixture, fixture.firstStudent, {
            clientId: randomUUID(),
            text: "Before erasure",
            recordedAt: "2026-11-27T07:00:00.000Z",
        });
        const opaqueId = learnerOpaqueId(fixture, fixture.firstStudent.id);
        const eraseOpId = `erase-generation-${randomUUID()}`;
        const erase = () => fixture.server.app.request("http://localhost/api/v3/authority/erasure", {
            method: "POST",
            headers: adminHeaders(fixture),
            body: JSON.stringify({
                eraseOpId,
                scope: { scope: "subject", learnerOpaqueId: opaqueId },
            }),
        });
        expect((await erase()).status).toBe(200);
        const student = reenrollStudent(fixture, namespaceId);
        const fresh = await createMemo(fixture, student, {
            clientId: randomUUID(),
            text: "After erasure",
            recordedAt: "2026-11-27T08:00:00.000Z",
        });
        expect((await erase()).status).toBe(200);
        const list = memoListShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos", { headers: { cookie: student.cookie } }))).data;
        expect(list.memos.map((memo) => memo.id)).toEqual([fresh.memo.id]);
    });
    it("keeps a post-erasure memo when recovery replays an older erasure", async () => {
        const namespaceId = studentNamespaceId(fixture, fixture.firstStudent.id);
        await createMemo(fixture, fixture.firstStudent, {
            clientId: randomUUID(),
            text: "Old generation",
            recordedAt: "2026-11-27T07:00:00.000Z",
        });
        const eraseOpId = `erase-before-fresh-${randomUUID()}`;
        const erased = await eraseSubject(fixture, fixture.firstStudent.id, eraseOpId);
        expect(erased.status).toBe(200);
        const student = reenrollStudent(fixture, namespaceId);
        const fresh = await createMemo(fixture, student, {
            clientId: randomUUID(),
            text: "Fresh generation",
            recordedAt: "2026-11-27T08:00:00.000Z",
        });
        const backup = await fixture.server.app.request("http://localhost/api/admin/backup", {
            method: "POST",
            headers: adminHeaders(fixture),
            body: JSON.stringify({ filename: "memo-after-erasure.db" }),
        });
        expect(backup.status).toBe(200);
        const restored = await fixture.server.app.request("http://localhost/api/admin/restore", {
            method: "POST",
            headers: adminHeaders(fixture),
            body: JSON.stringify({ filename: "memo-after-erasure.db" }),
        });
        expect(restored.status).toBe(200);
        const list = memoListShellSchema.parse(await json(await fixture.server.app.request("http://localhost/api/student/memos", { headers: { cookie: student.cookie } }))).data;
        expect(list.memos.map((memo) => memo.id)).toEqual([fresh.memo.id]);
    });
    it("uses a stable teacher-share cursor when an earlier item is revoked", async () => {
        const sharedIds = [];
        for (let index = 0; index < 31; index += 1) {
            fixture.setNow(new Date(Date.parse("2026-11-27T10:00:00.000Z") + index * 1000).toISOString());
            const created = await createMemo(fixture, fixture.firstStudent, {
                clientId: randomUUID(),
                text: `Shared page ${index}`,
                recordedAt: new Date(Date.parse("2026-11-27T10:00:00.000Z") + index * 1000).toISOString(),
            });
            await shareMemo(fixture, fixture.firstStudent, created.memo.id);
            sharedIds.push(created.memo.id);
        }
        const firstPage = sharedListShellSchema.parse(await json(await fixture.server.app.request(`http://localhost/api/teacher/students/${encodeURIComponent(fixture.firstStudent.id)}/memos`, { headers: { cookie: fixture.teacher.cookie } }))).data;
        expect(firstPage.memos).toHaveLength(30);
        expect(firstPage.nextCursor).not.toBeNull();
        const revokedId = firstPage.memos[0]?.id;
        if (revokedId === undefined || firstPage.nextCursor === null) {
            throw new Error("Expected a full first shared-memo page");
        }
        const revoked = await fixture.server.app.request(`http://localhost/api/student/memos/${encodeURIComponent(revokedId)}/share`, { method: "DELETE", headers: { cookie: fixture.firstStudent.cookie } });
        expect(revoked.status).toBe(200);
        const secondPage = sharedListShellSchema.parse(await json(await fixture.server.app.request(`http://localhost/api/teacher/students/${encodeURIComponent(fixture.firstStudent.id)}/memos?cursor=${encodeURIComponent(firstPage.nextCursor)}`, { headers: { cookie: fixture.teacher.cookie } }))).data;
        const pagedIds = [
            ...firstPage.memos
                .map((memo) => memo.id)
                .filter((memoId) => memoId !== revokedId),
            ...secondPage.memos.map((memo) => memo.id),
        ];
        expect(new Set(pagedIds)).toEqual(new Set(sharedIds.filter((memoId) => memoId !== revokedId)));
    });
    it("keeps share ordering stable when PUT is replayed", async () => {
        fixture.setNow("2026-11-27T11:00:00.000Z");
        const first = await createMemo(fixture, fixture.firstStudent, {
            clientId: randomUUID(),
            text: "First shared",
            recordedAt: "2026-11-27T11:00:00.000Z",
        });
        await shareMemo(fixture, fixture.firstStudent, first.memo.id);
        fixture.setNow("2026-11-27T11:01:00.000Z");
        const second = await createMemo(fixture, fixture.firstStudent, {
            clientId: randomUUID(),
            text: "Second shared",
            recordedAt: "2026-11-27T11:01:00.000Z",
        });
        await shareMemo(fixture, fixture.firstStudent, second.memo.id);
        fixture.setNow("2026-11-27T11:02:00.000Z");
        await shareMemo(fixture, fixture.firstStudent, first.memo.id);
        const listed = sharedListShellSchema.parse(await json(await fixture.server.app.request(`http://localhost/api/teacher/students/${encodeURIComponent(fixture.firstStudent.id)}/memos`, { headers: { cookie: fixture.teacher.cookie } }))).data;
        expect(listed.memos.map((memo) => memo.id)).toEqual([
            second.memo.id,
            first.memo.id,
        ]);
    });
    it("accepts only the authenticated student's public alias in the outbox header", async () => {
        const legacy = await createLegacyStudent(fixture);
        const accepted = await fixture.server.app.request("http://localhost/api/student/memos", {
            method: "POST",
            headers: studentHeaders(legacy),
            body: JSON.stringify({
                clientId: randomUUID(),
                text: "Public alias upload",
                recordedAt: "2026-11-27T12:00:00.000Z",
                anchor: { kind: "none" },
                device: "desktop",
            }),
        });
        expect(accepted.status).toBe(201);
        memoShellSchema.parse(await json(accepted));
        const rejected = await fixture.server.app.request("http://localhost/api/student/memos", {
            method: "POST",
            headers: {
                ...studentHeaders(legacy),
                "x-tutor-memo-account": randomUUID(),
            },
            body: JSON.stringify({
                clientId: randomUUID(),
                text: "Wrong alias upload",
                recordedAt: "2026-11-27T12:01:00.000Z",
                anchor: { kind: "none" },
                device: "desktop",
            }),
        });
        expect(rejected.status).toBe(409);
    });
    it("resolves a public student alias for the teacher shared list", async () => {
        const legacy = await createLegacyStudent(fixture);
        const response = await fixture.server.app.request("http://localhost/api/student/memos", {
            method: "POST",
            headers: {
                cookie: legacy.cookie,
                "content-type": "application/json",
                "x-tutor-memo-account": legacy.rawId,
            },
            body: JSON.stringify({
                clientId: randomUUID(),
                text: "Shared through public alias",
                recordedAt: "2026-11-27T12:00:00.000Z",
                anchor: { kind: "none" },
                device: "desktop",
            }),
        });
        expect(response.status).toBe(201);
        const created = memoShellSchema.parse(await json(response)).data;
        await shareMemo(fixture, legacy, created.id);
        const teacherList = await fixture.server.app.request(`http://localhost/api/teacher/students/${encodeURIComponent(legacy.id)}/memos`, { headers: { cookie: fixture.teacher.cookie } });
        expect(teacherList.status).toBe(200);
        expect(sharedListShellSchema.parse(await json(teacherList)).data.memos.map((memo) => memo.id)).toEqual([created.id]);
    });
    it("keeps formal memo envelope tags visible through the outer memo reader", async () => {
        const created = await createMemo(fixture, fixture.firstStudent, {
            clientId: randomUUID(),
            text: "Envelope tags",
            tags: ["易错"],
            recordedAt: "2026-11-27T13:00:00.000Z",
        });
        const outerList = await fixture.server.app.request("http://localhost/api/memos", {
            headers: {
                cookie: fixture.firstStudent.cookie,
                "x-portal": "student",
            },
        });
        expect(outerList.status).toBe(200);
        const rows = outerMemoListShellSchema.parse(await json(outerList)).value;
        expect(rows.find((row) => row.memoId === created.memo.id)?.tags).toEqual([
            "易错",
        ]);
    });
});
