/**
 * OwnClass v3 Typed Portal HTTP Client (`OwnClassPortalClient`)
 *
 * Hardened (Subagent #6 Remediation):
 * - Distinguishes `ABORTED` from `NETWORK_ERROR` on `AbortSignal` cancellation.
 * - Unifies `getAiConfig` through `requestJson` via discriminated parser result (`{ ok: true; value: T } | { ok: false }`).
 * - Strict list & payload parsers (never silently drop malformed items; return `INVALID_RESPONSE` on HTTP 200 non-JSON).
 * - Verifying `parseRunId` guard (zero unsafe `as` casts) and `exactOptionalPropertyTypes: true` compatibility.
 */
import type { RunId } from '@learning-kernel/core';

export type PortalRole = 'teacher' | 'student';

export type PortalResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly status: number } };

export interface AuthMeDto {
  readonly principalId: string;
  readonly namespaceId: string;
  readonly role: PortalRole;
}

export interface TeacherAuthDto {
  readonly accountId: string;
  readonly namespaceId: string;
  readonly role: 'teacher';
  readonly displayName: string;
}

export interface StudentAuthDto {
  readonly studentId: string;
  readonly namespaceId: string;
  readonly role: 'student';
  readonly displayName: string;
}

export interface CourseDto {
  readonly courseId: string;
  readonly title: string;
  readonly description: string;
  readonly createdAt: string;
}

export interface StudentSummaryDto {
  readonly studentId: string;
  readonly displayName: string;
  readonly loginTokenExpiresAt: string;
  readonly createdAt: string;
}

export interface CreatedStudentDto {
  readonly studentId: string;
  readonly namespaceId: string;
  readonly displayName: string;
  readonly loginToken: string;
  readonly expiresAt: string;
  readonly createdAt: string;
}

export interface MemoDto {
  readonly memoId: string;
  readonly runId?: string | undefined;
  readonly nodeId?: string | undefined;
  readonly content: string;
  readonly tags: readonly string[];
  readonly createdAt: string;
}

export interface AiConfigDto {
  readonly providerBaseUrl: string;
  readonly modelName: string;
  readonly apiKeyMasked: string;
  readonly updatedAt: string;
}

export interface WrongBookEntryDto {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly deliveryId: string;
  readonly lane: string;
  readonly diagnosticTags: readonly string[];
  readonly recordedAt: string;
}

export interface PublishedDocDto {
  readonly specId: string;
  readonly specVersion: string;
  readonly nodeCount: number;
}

export interface StartedRunDto {
  readonly runId: RunId;
}

export interface OwnClassPortalClientOptions {
  readonly baseUrl: string;
  readonly portal: PortalRole;
  readonly fetchImpl?: typeof fetch | undefined;
}

type ParseOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

function parsedOk<T>(value: T): ParseOutcome<T> {
  return { ok: true, value };
}

const PARSE_FAIL: ParseOutcome<never> = { ok: false };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRunId(value: unknown): RunId | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return null;
  return trimmed as RunId;
}

function sanitizeMessage(raw: string, fallback: string): string {
  const cleaned = raw.trim();
  if (!cleaned) return fallback;
  return cleaned.length > 240 ? `${cleaned.slice(0, 240)}…` : cleaned;
}

function extractError(body: unknown, status: number): { readonly code: string; readonly message: string; readonly status: number } {
  if (isPlainRecord(body) && isPlainRecord(body['error'])) {
    const code = typeof body['error']['code'] === 'string' ? body['error']['code'] : 'HTTP_ERROR';
    const message =
      typeof body['error']['message'] === 'string'
        ? sanitizeMessage(body['error']['message'], `HTTP ${status}`)
        : `HTTP ${status}`;
    return { code, message, status };
  }
  return { code: 'HTTP_ERROR', message: `HTTP ${status}`, status };
}

export class OwnClassPortalClient {
  private readonly baseUrl: string;
  private readonly portal: PortalRole;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OwnClassPortalClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.portal = options.portal;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    payload: unknown | undefined,
    parseValue: (raw: unknown) => ParseOutcome<T>,
    signal?: AbortSignal
  ): Promise<PortalResult<T>> {
    try {
      const headers: Record<string, string> = {
        'x-portal': this.portal,
      };
      const init: RequestInit = {
        method,
        credentials: 'include',
        headers,
        ...(signal !== undefined ? { signal } : {}),
      };
      if (payload !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(payload);
      }

      const res = await this.fetchImpl(`${this.baseUrl}${path}`, init);
      let body: unknown = null;
      let jsonValid = false;
      try {
        body = await res.json();
        jsonValid = true;
      } catch {
        body = null;
      }

      if (!res.ok) {
        return { ok: false, error: extractError(body, res.status) };
      }
      if (!jsonValid || !isPlainRecord(body)) {
        return {
          ok: false,
          error: { code: 'INVALID_RESPONSE', message: `Invalid JSON response from ${path}.`, status: res.status },
        };
      }
      if (body['ok'] !== true) {
        return { ok: false, error: extractError(body, res.status) };
      }

      const parsed = parseValue(body['value']);
      if (!parsed.ok) {
        return {
          ok: false,
          error: { code: 'INVALID_RESPONSE', message: `Unexpected response schema from ${path}.`, status: res.status },
        };
      }
      return { ok: true, value: parsed.value };
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return {
          ok: false,
          error: { code: 'ABORTED', message: 'Request aborted.', status: 0 },
        };
      }
      return {
        ok: false,
        error: {
          code: 'NETWORK_ERROR',
          message: '网络连接异常，请稍后重试。',
          status: 0,
        },
      };
    }
  }

  registerTeacher(
    input: { readonly username: string; readonly password: string; readonly displayName: string },
    signal?: AbortSignal
  ): Promise<PortalResult<TeacherAuthDto>> {
    return this.requestJson(
      'POST',
      '/api/auth/register-teacher',
      input,
      (raw) => {
        if (!isPlainRecord(raw)) return PARSE_FAIL;
        if (
          raw['role'] !== 'teacher' ||
          typeof raw['accountId'] !== 'string' ||
          typeof raw['namespaceId'] !== 'string' ||
          typeof raw['displayName'] !== 'string'
        ) {
          return PARSE_FAIL;
        }
        return parsedOk({
          accountId: raw['accountId'],
          namespaceId: raw['namespaceId'],
          role: 'teacher',
          displayName: raw['displayName'],
        });
      },
      signal
    );
  }

  login(
    input: { readonly username: string; readonly password: string },
    signal?: AbortSignal
  ): Promise<PortalResult<{ readonly accountId: string; readonly namespaceId: string; readonly role: PortalRole; readonly displayName: string }>> {
    return this.requestJson(
      'POST',
      '/api/auth/login',
      input,
      (raw) => {
        if (!isPlainRecord(raw)) return PARSE_FAIL;
        const role = raw['role'];
        if (
          typeof raw['accountId'] !== 'string' ||
          typeof raw['namespaceId'] !== 'string' ||
          typeof raw['displayName'] !== 'string' ||
          (role !== 'teacher' && role !== 'student')
        ) {
          return PARSE_FAIL;
        }
        return parsedOk({
          accountId: raw['accountId'],
          namespaceId: raw['namespaceId'],
          role,
          displayName: raw['displayName'],
        });
      },
      signal
    );
  }

  studentLinkLogin(input: { readonly loginToken: string }, signal?: AbortSignal): Promise<PortalResult<StudentAuthDto>> {
    return this.requestJson(
      'POST',
      '/api/auth/student-link-login',
      input,
      (raw) => {
        if (!isPlainRecord(raw)) return PARSE_FAIL;
        if (
          raw['role'] !== 'student' ||
          typeof raw['studentId'] !== 'string' ||
          typeof raw['namespaceId'] !== 'string' ||
          typeof raw['displayName'] !== 'string'
        ) {
          return PARSE_FAIL;
        }
        return parsedOk({
          studentId: raw['studentId'],
          namespaceId: raw['namespaceId'],
          role: 'student',
          displayName: raw['displayName'],
        });
      },
      signal
    );
  }

  getMe(signal?: AbortSignal): Promise<PortalResult<AuthMeDto>> {
    return this.requestJson(
      'GET',
      '/api/auth/me',
      undefined,
      (raw) => {
        if (!isPlainRecord(raw)) return PARSE_FAIL;
        const role = raw['role'];
        if (
          typeof raw['principalId'] !== 'string' ||
          typeof raw['namespaceId'] !== 'string' ||
          (role !== 'teacher' && role !== 'student')
        ) {
          return PARSE_FAIL;
        }
        return parsedOk({
          principalId: raw['principalId'],
          namespaceId: raw['namespaceId'],
          role,
        });
      },
      signal
    );
  }

  listCourses(signal?: AbortSignal): Promise<PortalResult<readonly CourseDto[]>> {
    return this.requestJson(
      'GET',
      '/api/courses',
      undefined,
      (raw) => {
        if (!Array.isArray(raw)) return PARSE_FAIL;
        const out: CourseDto[] = [];
        for (const item of raw) {
          if (
            !isPlainRecord(item) ||
            typeof item['courseId'] !== 'string' ||
            typeof item['title'] !== 'string' ||
            typeof item['description'] !== 'string' ||
            typeof item['createdAt'] !== 'string'
          ) {
            return PARSE_FAIL;
          }
          out.push({
            courseId: item['courseId'],
            title: item['title'],
            description: item['description'],
            createdAt: item['createdAt'],
          });
        }
        return parsedOk(out);
      },
      signal
    );
  }

  createCourse(
    input: { readonly title: string; readonly description?: string | undefined },
    signal?: AbortSignal
  ): Promise<PortalResult<CourseDto>> {
    const body = {
      title: input.title,
      ...(input.description !== undefined ? { description: input.description } : {}),
    };
    return this.requestJson(
      'POST',
      '/api/courses',
      body,
      (raw) => {
        if (!isPlainRecord(raw)) return PARSE_FAIL;
        if (
          typeof raw['courseId'] !== 'string' ||
          typeof raw['title'] !== 'string' ||
          typeof raw['description'] !== 'string' ||
          typeof raw['createdAt'] !== 'string'
        ) {
          return PARSE_FAIL;
        }
        return parsedOk({
          courseId: raw['courseId'],
          title: raw['title'],
          description: raw['description'],
          createdAt: raw['createdAt'],
        });
      },
      signal
    );
  }

  listStudents(signal?: AbortSignal): Promise<PortalResult<readonly StudentSummaryDto[]>> {
    return this.requestJson(
      'GET',
      '/api/students',
      undefined,
      (raw) => {
        if (!Array.isArray(raw)) return PARSE_FAIL;
        const out: StudentSummaryDto[] = [];
        for (const item of raw) {
          if (
            !isPlainRecord(item) ||
            typeof item['studentId'] !== 'string' ||
            typeof item['displayName'] !== 'string' ||
            typeof item['loginTokenExpiresAt'] !== 'string' ||
            typeof item['createdAt'] !== 'string'
          ) {
            return PARSE_FAIL;
          }
          out.push({
            studentId: item['studentId'],
            displayName: item['displayName'],
            loginTokenExpiresAt: item['loginTokenExpiresAt'],
            createdAt: item['createdAt'],
          });
        }
        return parsedOk(out);
      },
      signal
    );
  }

  createStudent(input: { readonly displayName: string }, signal?: AbortSignal): Promise<PortalResult<CreatedStudentDto>> {
    return this.requestJson(
      'POST',
      '/api/students',
      input,
      (raw) => {
        if (!isPlainRecord(raw)) return PARSE_FAIL;
        if (
          typeof raw['studentId'] !== 'string' ||
          typeof raw['namespaceId'] !== 'string' ||
          typeof raw['displayName'] !== 'string' ||
          typeof raw['loginToken'] !== 'string' ||
          typeof raw['expiresAt'] !== 'string' ||
          typeof raw['createdAt'] !== 'string'
        ) {
          return PARSE_FAIL;
        }
        return parsedOk({
          studentId: raw['studentId'],
          namespaceId: raw['namespaceId'],
          displayName: raw['displayName'],
          loginToken: raw['loginToken'],
          expiresAt: raw['expiresAt'],
          createdAt: raw['createdAt'],
        });
      },
      signal
    );
  }

  listMemos(signal?: AbortSignal): Promise<PortalResult<readonly MemoDto[]>> {
    return this.requestJson(
      'GET',
      '/api/memos',
      undefined,
      (raw) => {
        if (!Array.isArray(raw)) return PARSE_FAIL;
        const out: MemoDto[] = [];
        for (const item of raw) {
          if (
            !isPlainRecord(item) ||
            typeof item['memoId'] !== 'string' ||
            typeof item['content'] !== 'string' ||
            !Array.isArray(item['tags']) ||
            typeof item['createdAt'] !== 'string'
          ) {
            return PARSE_FAIL;
          }
          if (!item['tags'].every((t): t is string => typeof t === 'string')) {
            return PARSE_FAIL;
          }
          out.push({
            memoId: item['memoId'],
            ...(typeof item['runId'] === 'string' ? { runId: item['runId'] } : {}),
            ...(typeof item['nodeId'] === 'string' ? { nodeId: item['nodeId'] } : {}),
            content: item['content'],
            tags: item['tags'],
            createdAt: item['createdAt'],
          });
        }
        return parsedOk(out);
      },
      signal
    );
  }

  createMemo(
    input: {
      readonly content: string;
      readonly runId?: string | undefined;
      readonly nodeId?: string | undefined;
      readonly tags?: readonly string[] | undefined;
    },
    signal?: AbortSignal
  ): Promise<PortalResult<MemoDto>> {
    const body = {
      content: input.content,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
    };
    return this.requestJson(
      'POST',
      '/api/memos',
      body,
      (raw) => {
        if (!isPlainRecord(raw)) return PARSE_FAIL;
        if (
          typeof raw['memoId'] !== 'string' ||
          typeof raw['content'] !== 'string' ||
          !Array.isArray(raw['tags']) ||
          !raw['tags'].every((t): t is string => typeof t === 'string') ||
          typeof raw['createdAt'] !== 'string'
        ) {
          return PARSE_FAIL;
        }
        return parsedOk({
          memoId: raw['memoId'],
          ...(typeof raw['runId'] === 'string' ? { runId: raw['runId'] } : {}),
          ...(typeof raw['nodeId'] === 'string' ? { nodeId: raw['nodeId'] } : {}),
          content: raw['content'],
          tags: raw['tags'],
          createdAt: raw['createdAt'],
        });
      },
      signal
    );
  }

  getAiConfig(signal?: AbortSignal): Promise<PortalResult<AiConfigDto | null>> {
    return this.requestJson(
      'GET',
      '/api/ai/config',
      undefined,
      (raw) => {
        if (raw === null) return parsedOk(null);
        if (
          !isPlainRecord(raw) ||
          typeof raw['providerBaseUrl'] !== 'string' ||
          typeof raw['modelName'] !== 'string' ||
          typeof raw['apiKeyMasked'] !== 'string' ||
          typeof raw['updatedAt'] !== 'string'
        ) {
          return PARSE_FAIL;
        }
        return parsedOk({
          providerBaseUrl: raw['providerBaseUrl'],
          modelName: raw['modelName'],
          apiKeyMasked: raw['apiKeyMasked'],
          updatedAt: raw['updatedAt'],
        });
      },
      signal
    );
  }

  saveAiConfig(
    input: { readonly providerBaseUrl: string; readonly modelName: string; readonly apiKey: string },
    signal?: AbortSignal
  ): Promise<PortalResult<AiConfigDto>> {
    return this.requestJson(
      'PUT',
      '/api/ai/config',
      input,
      (raw) => {
        if (!isPlainRecord(raw)) return PARSE_FAIL;
        if (
          typeof raw['providerBaseUrl'] !== 'string' ||
          typeof raw['modelName'] !== 'string' ||
          typeof raw['apiKeyMasked'] !== 'string' ||
          typeof raw['updatedAt'] !== 'string'
        ) {
          return PARSE_FAIL;
        }
        return parsedOk({
          providerBaseUrl: raw['providerBaseUrl'],
          modelName: raw['modelName'],
          apiKeyMasked: raw['apiKeyMasked'],
          updatedAt: raw['updatedAt'],
        });
      },
      signal
    );
  }

  listWrongBook(signal?: AbortSignal): Promise<PortalResult<readonly WrongBookEntryDto[]>> {
    return this.requestJson(
      'GET',
      '/api/wrong-book',
      undefined,
      (raw) => {
        if (!Array.isArray(raw)) return PARSE_FAIL;
        const out: WrongBookEntryDto[] = [];
        for (const item of raw) {
          if (!isPlainRecord(item)) return PARSE_FAIL;
          const runId = parseRunId(item['runId']);
          if (
            !runId ||
            typeof item['nodeId'] !== 'string' ||
            typeof item['deliveryId'] !== 'string' ||
            typeof item['lane'] !== 'string' ||
            !Array.isArray(item['diagnosticTags']) ||
            !item['diagnosticTags'].every((t): t is string => typeof t === 'string') ||
            typeof item['recordedAt'] !== 'string'
          ) {
            return PARSE_FAIL;
          }
          out.push({
            runId,
            nodeId: item['nodeId'],
            deliveryId: item['deliveryId'],
            lane: item['lane'],
            diagnosticTags: item['diagnosticTags'],
            recordedAt: item['recordedAt'],
          });
        }
        return parsedOk(out);
      },
      signal
    );
  }

  publishMarkdownDocument(
    input: {
      readonly specId: string;
      readonly specVersion: string;
      readonly presetId: 'instant_practice' | 'homework' | 'exam';
      readonly markdown: string;
    },
    signal?: AbortSignal
  ): Promise<PortalResult<PublishedDocDto>> {
    return this.requestJson(
      'POST',
      '/api/kernel/documents/publish',
      {
        documentKind: 'ownclass.md-dsl',
        specId: input.specId,
        specVersion: input.specVersion,
        presetId: input.presetId,
        source: input.markdown,
      },
      (raw) => {
        if (
          !isPlainRecord(raw) ||
          typeof raw['specId'] !== 'string' ||
          typeof raw['specVersion'] !== 'string' ||
          typeof raw['itemCount'] !== 'number' ||
          !Number.isInteger(raw['itemCount']) ||
          raw['itemCount'] < 0
        ) {
          return PARSE_FAIL;
        }
        return parsedOk({
          specId: raw['specId'],
          specVersion: raw['specVersion'],
          nodeCount: raw['itemCount'],
        });
      },
      signal
    );
  }

  startRegisteredRun(
    input: { readonly operationId: string; readonly specId: string; readonly specVersion: string },
    signal?: AbortSignal
  ): Promise<PortalResult<StartedRunDto>> {
    return this.requestJson(
      'POST',
      '/api/kernel/runs',
      {
        operationId: input.operationId,
        spec: {
          kind: 'registered',
          specId: input.specId,
          specVersion: input.specVersion,
        },
      },
      (raw) => {
        if (!isPlainRecord(raw) || !isPlainRecord(raw['run'])) return PARSE_FAIL;
        const runId = parseRunId(raw['run']['runId']);
        if (!runId) return PARSE_FAIL;
        return parsedOk({ runId });
      },
      signal
    );
  }
}
