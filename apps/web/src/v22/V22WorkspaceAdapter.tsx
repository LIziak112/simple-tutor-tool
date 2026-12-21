import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import type { InkDoc, InkEngine } from '@/features/ink/engine/ink-engine';
import { InkKitPaperPad } from '@/features/ink/InkKitPaperPad';
import { PaperPresentation } from '@/features/ink/PaperPresentation';
import type {
  V22AdminBackupManifestDto,
  V22CohortRosterDto,
  V22CourseCatalogDto,
  V22InteractionViewDto,
  V22MistakeGapDto,
  V22PortalRole,
  V22SlotRollupDto,
} from './v22-portal-client';

export type V22HandwritingPadKind = 'formal' | 'memo' | 'correction' | 'scratch';

const FOUR_PAD_SPECS: readonly {
  readonly kind: V22HandwritingPadKind;
  readonly canvasLabel: string;
  readonly heading: string;
  readonly background: 'line' | 'grid' | 'white';
}[] = [
  { kind: 'formal', canvasLabel: '手写作答画布', heading: '正式作答纸', background: 'line' },
  { kind: 'memo', canvasLabel: '随手记手写画布', heading: '随手记纸', background: 'grid' },
  { kind: 'correction', canvasLabel: '红笔订正画布', heading: '红笔订正纸', background: 'line' },
  { kind: 'scratch', canvasLabel: '草稿演算画布', heading: '草稿演算纸', background: 'grid' },
];

function formatBasisScore(bp: number | null | undefined): string {
  if (bp === null || bp === undefined) return '待评阅';
  return `${Math.round(bp / 100)} 分`;
}

function phaseLabel(phase: V22InteractionViewDto['phase']): string {
  switch (phase) {
    case 'NOT_STARTED':
      return '尚未开答';
    case 'IN_PROGRESS':
      return '作答进行中';
    case 'LOCKED_EXPIRED':
      return '已过截止时间';
    case 'SUBMITTED_FROZEN':
      return '已交卷待放榜';
    case 'RELEASED':
      return '已放榜可复盘';
  }
}

function inkDocFingerprint(doc: InkDoc | undefined): string {
  if (!doc || doc.engine !== 'atrament') return '';
  return JSON.stringify(
    doc.data.strokes.map((s) => [s.id ?? '', s.tool, s.color, s.weight, s.points.map((p) => [p.x, p.y])]),
  );
}

function V22InkPadSection({
  kind,
  canvasLabel,
  heading,
  background,
  inputEnabled,
  doc,
  onDocChange,
}: {
  readonly kind: V22HandwritingPadKind;
  readonly canvasLabel: string;
  readonly heading: string;
  readonly background: 'line' | 'grid' | 'white';
  readonly inputEnabled: boolean;
  readonly doc?: InkDoc | undefined;
  readonly onDocChange?: ((doc: InkDoc) => void) | undefined;
}) {
  const engineRef = useRef<InkEngine | null>(null);
  const lastFpRef = useRef<string>(inkDocFingerprint(doc));
  const [activeTool, setActiveTool] = useState<'pen' | 'eraser'>('pen');
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    const nextFp = inkDocFingerprint(doc);
    if (doc && doc.engine === 'atrament' && nextFp !== lastFpRef.current) {
      lastFpRef.current = nextFp;
      engineRef.current?.load(doc);
    } else if (!doc && lastFpRef.current !== '') {
      lastFpRef.current = '';
      engineRef.current?.clear();
    }
  }, [doc]);

  function selectTool(tool: 'pen' | 'eraser') {
    setActiveTool(tool);
    if (tool === 'eraser') {
      engineRef.current?.setTool({ type: 'eraser' });
    } else {
      engineRef.current?.setTool({
        type: 'pen',
        color: kind === 'correction' ? 'red' : 'black',
        size: 'medium',
      });
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-lg border bg-card p-3" data-v22-pad={kind}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-foreground">{heading}</span>
        <div className="flex flex-wrap items-center gap-1.5" role="toolbar" aria-label={`${heading}工具栏`}>
          <Button
            type="button"
            variant={activeTool === 'pen' ? 'default' : 'outline'}
            className="min-h-11 min-w-11 px-3"
            data-pad-tool="pen"
            aria-pressed={activeTool === 'pen'}
            disabled={!inputEnabled}
            onClick={() => selectTool('pen')}
          >
            用笔
          </Button>
          <Button
            type="button"
            variant={activeTool === 'eraser' ? 'default' : 'outline'}
            className="min-h-11 min-w-11 px-3"
            data-pad-tool="eraser"
            aria-pressed={activeTool === 'eraser'}
            disabled={!inputEnabled}
            onClick={() => selectTool('eraser')}
          >
            橡皮
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 min-w-11 px-3"
            data-pad-action="undo"
            disabled={!inputEnabled}
            onClick={() => engineRef.current?.undo()}
          >
            撤销
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 min-w-11 px-3"
            data-pad-action="redo"
            disabled={!inputEnabled}
            onClick={() => engineRef.current?.redo()}
          >
            重做
          </Button>
        </div>
      </div>
      <PaperPresentation
        fullscreen={fullscreen}
        label={`${heading}容器`}
        heading={heading}
        onClose={() => setFullscreen(false)}
      >
        <InkKitPaperPad
          label={canvasLabel}
          initial={doc}
          engineRef={engineRef}
          inputEnabled={inputEnabled}
          allowFingerWriting={false}
          background={background}
          logicalHeight={420}
          onEngineRebuild={() => {
            if (kind === 'correction') {
              engineRef.current?.setTool({ type: 'pen', color: 'red', size: 'medium' });
            }
            if (doc && doc.engine === 'atrament' && doc.data.strokes.length > 0) {
              lastFpRef.current = inkDocFingerprint(doc);
              engineRef.current?.load(doc);
            }
          }}
          onDocChange={(nextDoc, reason) => {
            lastFpRef.current = inkDocFingerprint(nextDoc);
            if (reason !== 'load') {
              onDocChange?.(nextDoc);
            }
          }}
        />
      </PaperPresentation>
    </div>
  );
}

export interface V22WorkspaceAdapterProps {
  readonly portal: V22PortalRole;
  readonly interaction?: V22InteractionViewDto | null;
  readonly rollup?: V22SlotRollupDto | null;
  readonly catalog?: V22CourseCatalogDto | null;
  readonly roster?: V22CohortRosterDto | null;
  readonly gaps?: readonly V22MistakeGapDto[];
  readonly latestBackup?: V22AdminBackupManifestDto | null;
  readonly initialInkDoc?: InkDoc | undefined;
  readonly onInkDocChange?: ((doc: InkDoc) => void) | undefined;
  readonly showAllFourPads?: boolean | undefined;
  readonly padDocs?: Partial<Record<V22HandwritingPadKind, InkDoc>> | undefined;
  readonly onPadDocChange?: ((kind: V22HandwritingPadKind, doc: InkDoc) => void) | undefined;
  readonly onMarkUnsure?: ((slot: number, nextFlag: 'unsure' | null) => void) | undefined;
  readonly onCalibrateGap?: ((targetKey: string, action: 'slip_exempt' | 'shelved' | 'reactivate') => void) | undefined;
  readonly onTriggerBackup?: (() => void) | undefined;
  readonly headerActions?: ReactNode;
  readonly children?: ReactNode;
}

const PAPER_SURFACE_LOCK_STYLE: CSSProperties = {
  ['--paper-surface' as keyof CSSProperties]: '#F1EFE9',
};

/**
 * Coordinate-clean `v2.2` four-portal workspace container (`/t · /s · /p · /a`).
 * Guarded by dual-stack `check-ink-redlines` (`INK_ANCESTOR_FILES`): zero CSS transform,
 * filter, backdrop-blur, or contain on any ancestor wrapping `PaperPresentation` / `InkKitPaperPad`.
 */
export function V22WorkspaceAdapter({
  portal,
  interaction = null,
  rollup = null,
  catalog = null,
  roster = null,
  gaps = [],
  latestBackup = null,
  initialInkDoc,
  onInkDocChange,
  showAllFourPads = false,
  padDocs,
  onPadDocChange,
  onMarkUnsure,
  onCalibrateGap,
  onTriggerBackup,
  headerActions,
  children,
}: V22WorkspaceAdapterProps) {
  const portalHeading =
    portal === 'teacher'
      ? '教师教学工作台'
      : portal === 'student'
        ? '学生练习与订正空间'
        : portal === 'personal'
          ? '个人自主研习书房'
          : '教务与备份管理中心';

  const padInputEnabled = interaction
    ? interaction.phase === 'IN_PROGRESS' || interaction.phase === 'RELEASED'
    : true;

  return (
    <div
      className="flex min-w-0 flex-col gap-4 p-4"
      data-slot="v22-workspace-adapter"
      data-portal={portal}
      style={PAPER_SURFACE_LOCK_STYLE}
    >
      <header className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-4 py-3">
        <div>
          <h1 className="text-lg font-semibold text-foreground">{portalHeading}</h1>
          {interaction ? (
            <p className="text-sm text-muted-foreground" data-slot="v22-phase-banner">
              当前状态：{phaseLabel(interaction.phase)}
              {interaction.effectiveReleased ? ` · 总评：${formatBasisScore(interaction.score)}` : ''}
              {interaction.needsHumanRecheck ? ' · 含题目需老师复核' : ''}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {headerActions}
          {portal === 'admin' && onTriggerBackup ? (
            <Button type="button" variant="outline" className="min-h-11 min-w-11 px-3" onClick={onTriggerBackup}>
              立即创建热备快照
            </Button>
          ) : null}
        </div>
      </header>

      {catalog ? (
        <section className="rounded-lg border bg-card p-4" data-slot="v22-course-catalog">
          <h2 className="text-base font-medium text-foreground">{catalog.title}</h2>
          <ul className="mt-2 space-y-1 text-sm text-muted-foreground">
            {catalog.tree.map((node) => (
              <li key={node.id} data-node-id={node.id}>
                章节 {node.id}（子节点 {node.children.length} 项）
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {roster && portal === 'teacher' ? (
        <section className="rounded-lg border bg-card p-4" data-slot="v22-cohort-roster">
          <h2 className="text-base font-medium text-foreground">班级进度花名册</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            作答中 {roster.counts.inProgress} 人 · 待批阅 {roster.counts.pendingManualReview} 人 · 已放榜{' '}
            {roster.counts.released} 人
          </p>
        </section>
      ) : null}

      {interaction ? (
        <section className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-4" data-slot="v22-interaction-slots">
          {interaction.slots.map((s) => {
            const isUnsure = s.draftMeta.studentFlag === 'unsure';
            return (
              <div key={s.slot} className="flex flex-col gap-2 rounded-md border p-3" data-slot-index={s.slot}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium text-foreground">
                    第 {s.slot + 1} 题 · {s.draftMeta.answeredOnce === 1 ? '已落笔首答' : '尚未首答'}
                    {s.draftMeta.changeCount !== null ? ` · 修改 ${s.draftMeta.changeCount} 次` : ' · 历史记录未计改次'}
                  </span>
                  {onMarkUnsure && interaction.phase === 'IN_PROGRESS' ? (
                    <Button
                      type="button"
                      variant={isUnsure ? 'default' : 'outline'}
                      className="min-h-11 min-w-11 px-3"
                      onClick={() => onMarkUnsure(s.slot, isUnsure ? null : 'unsure')}
                    >
                      {isUnsure ? '已标存疑' : '标记存疑'}
                    </Button>
                  ) : null}
                </div>
                {rollup && (portal === 'teacher' || interaction.effectiveReleased) ? (
                  <p className="text-xs text-muted-foreground" data-slot="v22-rollup-summary">
                    客观判分：{formatBasisScore(rollup.scoreAuto)} · 自评：{formatBasisScore(rollup.scoreSelf)} ·
                    人工批阅：{formatBasisScore(rollup.scoreManual)}
                    {rollup.hadPostRevealOnly ? ' · 仅看解析后补答' : ''}
                  </p>
                ) : null}
              </div>
            );
          })}

          {(portal === 'student' || portal === 'personal') && !showAllFourPads ? (
            <V22InkPadSection
              kind="formal"
              canvasLabel="手写作答画布"
              heading="手写演算与订正"
              background="line"
              inputEnabled={padInputEnabled}
              doc={padDocs?.formal ?? initialInkDoc}
              onDocChange={(doc) => {
                onInkDocChange?.(doc);
                onPadDocChange?.('formal', doc);
              }}
            />
          ) : null}
        </section>
      ) : null}

      {showAllFourPads && (portal === 'student' || portal === 'personal') ? (
        <section className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2" data-slot="v22-four-ink-pads">
          {FOUR_PAD_SPECS.map((spec) => (
            <V22InkPadSection
              key={spec.kind}
              kind={spec.kind}
              canvasLabel={spec.canvasLabel}
              heading={spec.heading}
              background={spec.background}
              inputEnabled={padInputEnabled}
              doc={spec.kind === 'formal' ? (padDocs?.formal ?? initialInkDoc) : padDocs?.[spec.kind]}
              onDocChange={(doc) => {
                if (spec.kind === 'formal') onInkDocChange?.(doc);
                onPadDocChange?.(spec.kind, doc);
              }}
            />
          ))}
        </section>
      ) : null}

      {gaps.length > 0 ? (
        <section className="rounded-lg border bg-card p-4" data-slot="v22-mistake-gaps">
          <h2 className="text-base font-medium text-foreground">薄弱点与错题追踪</h2>
          <ul className="mt-2 space-y-2">
            {gaps.map((gap) => (
              <li
                key={gap.targetKey}
                className="flex flex-wrap items-center justify-between gap-2 rounded border px-3 py-2 text-sm"
                data-gap-key={gap.targetKey}
              >
                <span>
                  题目 {gap.targetKey} · 当前结论：{gap.status}（证据链 {gap.whyTrace.length} 条）
                </span>
                {onCalibrateGap ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11 min-w-11 px-3"
                      onClick={() => onCalibrateGap(gap.targetKey, 'slip_exempt')}
                    >
                      记为粗心笔误
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11 min-w-11 px-3"
                      onClick={() => onCalibrateGap(gap.targetKey, 'shelved')}
                    >
                      暂时搁置
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {latestBackup && portal === 'admin' ? (
        <section className="rounded-lg border bg-card p-4 text-sm" data-slot="v22-admin-backup">
          最新快照编号：{latestBackup.backupId}（标签：{latestBackup.label || '日常快照'}）
        </section>
      ) : null}

      {children ? <div className="flex min-w-0 flex-col gap-3">{children}</div> : null}
    </div>
  );
}
