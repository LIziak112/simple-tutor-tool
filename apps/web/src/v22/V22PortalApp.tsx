import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { Button } from '@/components/ui/button';
import type { InkDoc } from '@/features/ink/engine/ink-engine';
import { useTheme } from '@/features/theme/ThemeProvider';
import {
  createV22ScopedInkPreferences,
  exportLocalOnlyRescuedItem,
  probeLegacyOfflineInkStoresReadOnly,
  type V22OfflineRescueReport,
} from '@/kernel/v22-offline-rescue-probe';
import {
  createV22PortalClient,
  type V22AdminBackupManifestDto,
  type V22InteractionViewDto,
  type V22MistakeGapDto,
  type V22PortalRole,
  type V22PortalSnapshotDto,
} from './v22-portal-client';
import { type V22HandwritingPadKind, V22WorkspaceAdapter } from './V22WorkspaceAdapter';

interface QueuedOutboxCommand {
  readonly nonce: string;
  readonly kind: 'draft_progress' | 'write';
  readonly run: string;
  readonly slot?: number;
  readonly studentFlag?: 'unsure' | null;
  readonly command?: Readonly<Record<string, unknown>>;
}

const PAD_STORAGE_PREFIX = 'ownclass:v22:pad-doc:v1:';
const OUTBOX_STORAGE_PREFIX = 'ownclass:v22:cmd-outbox:v1:';

function detectPortalFromPathname(pathname: string): V22PortalRole {
  if (pathname.startsWith('/t')) return 'teacher';
  if (pathname.startsWith('/a')) return 'admin';
  if (pathname.startsWith('/p')) return 'personal';
  return 'student';
}

function coerceToAtramentInkDoc(raw: unknown): InkDoc | undefined {
  try {
    const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const rec = parsed as Record<string, unknown>;
    if (rec['engine'] === 'atrament' && typeof rec['data'] === 'object' && rec['data'] !== null) {
      return parsed as InkDoc;
    }
    const innerDoc =
      typeof rec['document'] === 'object' && rec['document'] !== null
        ? (rec['document'] as Record<string, unknown>)
        : rec;
    const ink =
      typeof innerDoc['ink'] === 'object' && innerDoc['ink'] !== null
        ? (innerDoc['ink'] as Record<string, unknown>)
        : rec;
    const rawStrokes = Array.isArray(ink['strokes']) ? ink['strokes'] : null;
    if (!rawStrokes) return undefined;
    const strokes = rawStrokes
      .filter((s): s is Record<string, unknown> => typeof s === 'object' && s !== null && Array.isArray((s as Record<string, unknown>)['points']))
      .map((s, idx) => ({
        id: typeof s['id'] === 'string' && s['id'].length >= 8 ? s['id'] : `rescued_stk_${idx + 1}_v22`,
        tool: s['tool'] === 'highlighter' ? ('highlighter' as const) : ('pen' as const),
        color: typeof s['color'] === 'string' ? s['color'] : '#1C1B1A',
        weight: typeof s['weight'] === 'number' ? s['weight'] : typeof s['width'] === 'number' ? s['width'] : 2.5,
        points: ((s['points'] as Array<Record<string, unknown>>) ?? []).map((pt, pIdx) => ({
          x: Number(pt['x'] ?? 0),
          y: Number(pt['y'] ?? 0),
          p: Number(pt['p'] ?? pt['pressure'] ?? 0.5),
          t: Number(pt['t'] ?? pt['timestampMs'] ?? pIdx * 16),
        })),
      }))
      .filter((s) => s.points.length > 0);
    if (strokes.length === 0) return undefined;
    return {
      engine: 'atrament',
      version: 1,
      data: { width: 1000, strokes },
      updatedAt: Date.now(),
    };
  } catch {
    return undefined;
  }
}

function readPersistedPadDocs(scopeId: string): Partial<Record<V22HandwritingPadKind, InkDoc>> {
  if (typeof window === 'undefined') return {};
  const result: Partial<Record<V22HandwritingPadKind, InkDoc>> = {};
  for (const kind of ['formal', 'memo', 'correction', 'scratch'] as const) {
    try {
      const raw = window.localStorage.getItem(`${PAD_STORAGE_PREFIX}${scopeId}:${kind}`);
      if (!raw) continue;
      const doc = coerceToAtramentInkDoc(raw);
      if (doc) result[kind] = doc;
    } catch {
      // ignore storage read failure
    }
  }
  return result;
}

function readRescueHintsFromSearch(search: string): {
  readonly principalId: string;
  readonly legacyIds: readonly string[];
  readonly legacyOpaqueIds: readonly string[];
  readonly legacyNamespaces: readonly string[];
} {
  const sp = new URLSearchParams(search);
  const principalId = sp.get('principal')?.trim() || 'v22_local_learner';
  const legacyIds = (sp.get('legacyIds') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const legacyOpaqueIds = (sp.get('legacyOpaqueIds') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const legacyNamespaces = (sp.get('legacyNs') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return { principalId, legacyIds, legacyOpaqueIds, legacyNamespaces };
}

export function V22PortalApp() {
  const location = useLocation();
  const navigate = useNavigate();
  const { themeId, setTheme } = useTheme();
  const portal = detectPortalFromPathname(location.pathname);
  const client = useMemo(() => createV22PortalClient({ baseUrl: '' }), []);

  const searchHints = useMemo(() => readRescueHintsFromSearch(location.search), [location.search]);

  const [sessionActor, setSessionActor] = useState<{
    readonly id: string;
    readonly space: string;
    readonly role: string;
    readonly isAdmin: boolean;
  } | null>(null);
  const [snapshot, setSnapshot] = useState<V22PortalSnapshotDto | null>(null);
  const [gaps, setGaps] = useState<readonly V22MistakeGapDto[]>([]);
  const [latestBackup, setLatestBackup] = useState<V22AdminBackupManifestDto | null>(null);

  const [spaceInput, setSpaceInput] = useState('cls_1');
  const [idInput, setIdInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [credentialInput, setCredentialInput] = useState('');
  const [linkTokenInput, setLinkTokenInput] = useState('');
  const [statusMsg, setStatusMsg] = useState<string>('');

  const activePrincipalId = sessionActor?.id ?? searchHints.principalId;
  const activeSpaceId = sessionActor?.space ?? (searchHints.legacyNamespaces[0] ?? 'local_space');
  const storageScope = `${activeSpaceId}:${activePrincipalId}`;

  const [padDocs, setPadDocs] = useState<Partial<Record<V22HandwritingPadKind, InkDoc>>>(() =>
    readPersistedPadDocs(storageScope),
  );
  const [rescueReport, setRescueReport] = useState<V22OfflineRescueReport | null>(null);
  const [rescuedBaseImagesCount, setRescuedBaseImagesCount] = useState(0);
  const [exportedLocalOnlyJson, setExportedLocalOnlyJson] = useState<string | null>(null);
  const [pendingOutbox, setPendingOutbox] = useState<readonly QueuedOutboxCommand[]>([]);
  const [inheritedBgPref, setInheritedBgPref] = useState<string>('grid');
  const [inheritedLayoutPref, setInheritedLayoutPref] = useState<string>('auto');

  useEffect(() => {
    const root = document.documentElement;
    const prevInline = root.style.getPropertyValue('--paper-surface');
    root.style.setProperty('--paper-surface', '#F1EFE9');
    return () => {
      if (prevInline) root.style.setProperty('--paper-surface', prevInline);
      else root.style.removeProperty('--paper-surface');
    };
  }, [themeId]);

  useEffect(() => {
    setPadDocs(readPersistedPadDocs(storageScope));
    setRescueReport(null);
    setRescuedBaseImagesCount(0);
    setExportedLocalOnlyJson(null);
    try {
      const rawOutbox = window.localStorage.getItem(`${OUTBOX_STORAGE_PREFIX}${storageScope}`);
      setPendingOutbox(rawOutbox ? (JSON.parse(rawOutbox) as QueuedOutboxCommand[]) : []);
    } catch {
      setPendingOutbox([]);
    }
  }, [storageScope]);

  const refreshAuthenticatedState = useCallback(async () => {
    try {
      const cur = await client.fetchCurrentSession();
      if (!cur.authenticated) return;
      setSessionActor(cur.actor);
      const snap = await client.fetchPortalSnapshot();
      setSnapshot(snap);
      if (cur.actor.role === 'student' || cur.actor.role === 'personal') {
        const g = await client.fetchMistakeGaps({ includeCleared: true });
        setGaps(g);
      }
    } catch {
      // unauthenticated or offline; keep local state intact
    }
  }, [client]);

  useEffect(() => {
    void refreshAuthenticatedState();
  }, [refreshAuthenticatedState]);

  useEffect(() => {
    let cancelled = false;
    const prefs = createV22ScopedInkPreferences({
      principalId: activePrincipalId,
      legacyAccountIds: searchHints.legacyIds,
      legacyNamespaceIds: [
        ...new Set([activeSpaceId, ...searchHints.legacyNamespaces].filter(Boolean)),
      ],
    });
    setInheritedBgPref(prefs.getFormalInkBackground());
    setInheritedLayoutPref(prefs.getScratchpadLayout());

    void (async () => {
      const report = await probeLegacyOfflineInkStoresReadOnly({
        activePrincipal: {
          principalId: activePrincipalId,
          spaceId: activeSpaceId,
          legacyAccountIds: [activePrincipalId, ...searchHints.legacyIds],
          legacyOpaqueIds: [activePrincipalId, ...searchHints.legacyIds, ...searchHints.legacyOpaqueIds],
          allowedNamespaceIds: [
            ...new Set([activeSpaceId, ...searchHints.legacyNamespaces].filter(Boolean)),
          ],
        },
      });
      if (cancelled) return;
      setRescueReport(report);
      let baseImgHits = 0;
      const hydratedPads: Partial<Record<V22HandwritingPadKind, InkDoc>> = {};
      for (const item of report.syncableItems) {
        if (item.baseImageData !== undefined && !item.missingBaseImage) {
          baseImgHits += 1;
        }
        const doc = coerceToAtramentInkDoc(item.payload);
        if (!doc) continue;
        if (item.category === 'scratchpad' && !hydratedPads.scratch) {
          hydratedPads.scratch = doc;
        } else if (!hydratedPads.formal) {
          hydratedPads.formal = doc;
        }
      }
      for (const localItem of report.localOnlyItems) {
        const redDoc = coerceToAtramentInkDoc(localItem.payload);
        if (redDoc && !hydratedPads.correction) {
          hydratedPads.correction = redDoc;
        }
      }
      setRescuedBaseImagesCount(baseImgHits);
      if (Object.keys(hydratedPads).length > 0) {
        setPadDocs((prev) => ({ ...hydratedPads, ...prev }));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activePrincipalId, activeSpaceId, searchHints.legacyIds, searchHints.legacyOpaqueIds, searchHints.legacyNamespaces]);

  const flushOutbox = useCallback(async () => {
    const outboxKey = `${OUTBOX_STORAGE_PREFIX}${storageScope}`;
    let queue: QueuedOutboxCommand[] = [];
    try {
      const raw = window.localStorage.getItem(outboxKey);
      queue = raw ? (JSON.parse(raw) as QueuedOutboxCommand[]) : [];
    } catch {
      queue = [];
    }
    if (queue.length === 0) {
      setPendingOutbox([]);
      return;
    }
    const remaining: QueuedOutboxCommand[] = [];
    for (const cmd of queue) {
      try {
        if (cmd.kind === 'draft_progress') {
          await client.recordDraftProgress({
            run: cmd.run,
            slot: cmd.slot ?? 0,
            studentFlag: cmd.studentFlag ?? null,
            activeDeltaSec: 1,
          });
        } else if (cmd.command) {
          await client.dispatchCommand(cmd.run, cmd.nonce, cmd.command);
        }
      } catch {
        remaining.push(cmd);
      }
    }
    try {
      if (remaining.length === 0) window.localStorage.removeItem(outboxKey);
      else window.localStorage.setItem(outboxKey, JSON.stringify(remaining));
    } catch {
      // ignore
    }
    setPendingOutbox(remaining);
    if (remaining.length === 0 && sessionActor) {
      await refreshAuthenticatedState();
    }
  }, [client, refreshAuthenticatedState, sessionActor, storageScope]);

  useEffect(() => {
    const onOnline = () => {
      void flushOutbox();
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [flushOutbox]);

  function enqueueOutboxCommand(entry: QueuedOutboxCommand) {
    const outboxKey = `${OUTBOX_STORAGE_PREFIX}${storageScope}`;
    const next = [...pendingOutbox.filter((x) => x.nonce !== entry.nonce), entry];
    setPendingOutbox(next);
    try {
      window.localStorage.setItem(outboxKey, JSON.stringify(next));
    } catch {
      // ignore
    }
  }

  function handlePadDocChange(kind: V22HandwritingPadKind, doc: InkDoc) {
    setPadDocs((prev) => ({ ...prev, [kind]: doc }));
    try {
      window.localStorage.setItem(`${PAD_STORAGE_PREFIX}${storageScope}:${kind}`, JSON.stringify(doc));
    } catch {
      // ignore
    }
    const activeRun = snapshot?.runs[0]?.runId;
    if (!activeRun || !sessionActor || kind === 'correction') return;
    const layer = kind === 'formal' ? 'exam' : kind === 'memo' ? 'book' : 'round';
    const serialized = JSON.stringify(doc);
    const currentRev = snapshot?.runs[0]?.interaction.slots[0]?.workspaceLayers?.[layer]?.rev ?? 0;
    const nonce = `pad:${activeRun}:${layer}:r${currentRev}:n${doc.engine === 'atrament' ? doc.data.strokes.length : 0}`;
    const command = { type: 'draft', i: 0, layer, rev: currentRev, text: serialized };
    void client.dispatchCommand(activeRun, nonce, command).then(
      () => refreshAuthenticatedState(),
      () => enqueueOutboxCommand({ nonce, kind: 'write', run: activeRun, command }),
    );
  }

  async function handleLoginSubmit(e: React.FormEvent) {
    e.preventDefault();
    setStatusMsg('');
    try {
      if (portal === 'personal') {
        await client.loginPersonalSingleSession({ id: idInput.trim(), password: passwordInput });
      } else if (linkTokenInput.trim().length > 0) {
        await client.loginSpaceSession({
          space: spaceInput.trim(),
          id: idInput.trim(),
          linkToken: linkTokenInput.trim(),
        });
      } else if (passwordInput.length > 0) {
        await client.loginSpaceSession({
          space: spaceInput.trim(),
          id: idInput.trim(),
          password: passwordInput,
          credential: credentialInput,
        });
      } else {
        await client.loginSpacePasswordOnly({
          space: spaceInput.trim(),
          id: idInput.trim(),
          credential: credentialInput,
        });
      }
      setStatusMsg('登录成功');
      await refreshAuthenticatedState();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : '登录未通过');
    }
  }

  async function handleLogout() {
    try {
      await client.logout();
    } finally {
      const fallbackScope = `${searchHints.legacyNamespaces[0] ?? 'local_space'}:${searchHints.principalId}`;
      setSessionActor(null);
      setSnapshot(null);
      setGaps([]);
      setPadDocs(readPersistedPadDocs(fallbackScope));
      setRescueReport(null);
      setRescuedBaseImagesCount(0);
      setExportedLocalOnlyJson(null);
      setPendingOutbox([]);
      setStatusMsg('已退出当前空间会话');
    }
  }

  const activeInteraction: V22InteractionViewDto | null = snapshot?.runs[0]?.interaction ?? null;

  return (
    <main className="mx-auto flex min-h-dvh max-w-6xl flex-col gap-4 bg-background text-foreground" data-slot="v22-portal-app">
      <nav
        aria-label="OwnClass v2.2 四端导航"
        className="flex flex-wrap items-center justify-between gap-2 border-b bg-card px-4 py-2"
      >
        <div className="flex flex-wrap items-center gap-2">
          {([
            ['/t', '教师端 /t'],
            ['/s', '学生端 /s'],
            ['/p', '个人端 /p'],
            ['/a', '管理端 /a'],
          ] as const).map(([href, label]) => (
            <Button
              key={href}
              type="button"
              variant={location.pathname.startsWith(href) ? 'default' : 'outline'}
              className="min-h-11 min-w-11 px-3"
              onClick={() => void navigate(href)}
            >
              {label}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 min-w-11 px-3"
            data-testid="v22-theme-toggle"
            onClick={() => setTheme(themeId === 'dark' ? 'light' : 'dark')}
          >
            {themeId === 'dark' ? '切换浅色主题' : '切换深夜主题'}
          </Button>
          {pendingOutbox.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11 min-w-11 px-3"
              data-testid="v22-flush-outbox"
              onClick={() => void flushOutbox()}
            >
              补传离线队列 ({pendingOutbox.length})
            </Button>
          ) : null}
          {sessionActor ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11 min-w-11 px-3"
              data-testid="v22-logout-btn"
              onClick={() => void handleLogout()}
            >
              退出登录 ({sessionActor.id})
            </Button>
          ) : null}
        </div>
      </nav>

      <V22WorkspaceAdapter
        key={storageScope}
        portal={portal}
        interaction={activeInteraction}
        catalog={snapshot?.courses[0] ?? null}
        gaps={gaps}
        latestBackup={latestBackup}
        showAllFourPads={portal === 'student' || portal === 'personal'}
        padDocs={padDocs}
        onPadDocChange={handlePadDocChange}
        onMarkUnsure={(slot, nextFlag) => {
          if (!activeInteraction) return;
          const nonce = `flag:${activeInteraction.runId}:${slot}:${nextFlag ?? 'clear'}`;
          void client
            .recordDraftProgress({
              run: activeInteraction.runId,
              slot,
              studentFlag: nextFlag,
              activeDeltaSec: 1,
            })
            .then(
              () => refreshAuthenticatedState(),
              () =>
                enqueueOutboxCommand({
                  nonce,
                  kind: 'draft_progress',
                  run: activeInteraction.runId,
                  slot,
                  studentFlag: nextFlag,
                }),
            );
        }}
        onCalibrateGap={(targetKey, action) => {
          void client.recordCalibration({ targetKey, action }).then(() => refreshAuthenticatedState());
        }}
        onTriggerBackup={() => {
          void client.createAdminBackup('实机管理台热备').then((mf) => setLatestBackup(mf));
        }}
      >
        {rescueReport && rescueReport.legacyDbFound ? (
          <section
            className="flex flex-col gap-2 rounded-lg border bg-card p-4 text-sm"
            data-slot="v22-offline-rescue-panel"
            data-legacy-db-found="true"
            data-rescue-syncable={rescueReport.syncableItems.length}
            data-rescue-local-only={rescueReport.localOnlyItems.length}
            data-rescue-tombstoned={rescueReport.tombstonedCount}
            data-rescue-foreign={rescueReport.foreignOwnerCount}
            data-rescue-base-images={rescuedBaseImagesCount}
            data-inherited-bg={inheritedBgPref}
            data-inherited-layout={inheritedLayoutPref}
          >
            <h2 className="text-base font-medium text-foreground">旧版离线笔迹只读抢救中心</h2>
            <p className="text-muted-foreground">
              可恢复未交草稿 {rescueReport.syncableItems.length} 项（关联共享底图 {rescuedBaseImagesCount} 张） ·
              已删除记录已自动跳过 {rescueReport.tombstonedCount} 项 · 本机专属红笔订正{' '}
              {rescueReport.localOnlyItems.length} 项（不出设备，未交草稿绝不自动交卷） · 继承纸纹 {inheritedBgPref} /{' '}
              {inheritedLayoutPref}
            </p>
            {rescueReport.localOnlyItems.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 min-w-11 px-3"
                  data-testid="v22-export-local-redpen"
                  onClick={() => {
                    const target = rescueReport.localOnlyItems[0];
                    if (!target) return;
                    void exportLocalOnlyRescuedItem({
                      report: rescueReport,
                      itemId: target.itemId,
                      confirmedByPrincipalId: rescueReport.principalId,
                      userConfirmedExport: true,
                      format: 'json',
                    }).then(async (blob) => {
                      setExportedLocalOnlyJson(await blob.text());
                    });
                  }}
                >
                  本人确认本地导出红笔订正 JSON
                </Button>
                {exportedLocalOnlyJson ? (
                  <span className="text-xs text-muted-foreground" data-testid="v22-local-export-ready">
                    已在本地生成红笔导出包（{exportedLocalOnlyJson.length} 字节，零网络外发）
                  </span>
                ) : null}
              </div>
            ) : null}
          </section>
        ) : null}

        {!sessionActor ? (
          <form
            onSubmit={(e) => void handleLoginSubmit(e)}
            className="flex flex-col gap-3 rounded-lg border bg-card p-4"
            data-slot="v22-login-form"
          >
            <h2 className="text-base font-medium text-foreground">
              {portal === 'personal' ? '个人书房单会话登录 (/p)' : `空间会话登录 (${portal})`}
            </h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {portal !== 'personal' ? (
                <label className="flex flex-col gap-1 text-sm">
                  <span>班级/空间 ID</span>
                  <input
                    aria-label="空间ID"
                    value={spaceInput}
                    onChange={(e) => setSpaceInput(e.target.value)}
                    className="min-h-11 rounded-md border bg-background px-3"
                  />
                </label>
              ) : null}
              <label className="flex flex-col gap-1 text-sm">
                <span>账号主体 ID</span>
                <input
                  aria-label="账号主体ID"
                  value={idInput}
                  onChange={(e) => setIdInput(e.target.value)}
                  className="min-h-11 rounded-md border bg-background px-3"
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span>全局口令</span>
                <input
                  type="password"
                  aria-label="全局口令"
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  className="min-h-11 rounded-md border bg-background px-3"
                />
              </label>
              {portal !== 'personal' ? (
                <label className="flex flex-col gap-1 text-sm">
                  <span>空间口令或免密令牌</span>
                  <input
                    type="password"
                    aria-label="空间口令"
                    value={credentialInput}
                    onChange={(e) => setCredentialInput(e.target.value)}
                    placeholder="空间口令"
                    className="min-h-11 rounded-md border bg-background px-3"
                  />
                </label>
              ) : null}
              {portal === 'student' ? (
                <label className="flex flex-col gap-1 text-sm">
                  <span>免密链接令牌（可选）</span>
                  <input
                    aria-label="免密令牌"
                    value={linkTokenInput}
                    onChange={(e) => setLinkTokenInput(e.target.value)}
                    className="min-h-11 rounded-md border bg-background px-3"
                  />
                </label>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" className="min-h-11 min-w-11 px-4" data-testid="v22-login-submit">
                登录进入工作台
              </Button>
              {statusMsg ? (
                <span role="status" className="text-sm text-muted-foreground" data-testid="v22-auth-status">
                  {statusMsg}
                </span>
              ) : null}
            </div>
          </form>
        ) : null}
      </V22WorkspaceAdapter>
    </main>
  );
}

export default V22PortalApp;
