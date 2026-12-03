import {
  DEFAULT_INK_PROFILE_CONFIG,
  type InkProfile,
  type InkProfileConfig,
} from "@tutor/contract";
import { PenLine } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { SectionCard } from "@/components/patterns/SectionCard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { createAtramentSurface } from "@/features/ink/engine/atrament-adapter";
import { InkStore } from "@/features/ink/engine/history";
import type { ToolAwareSurface } from "@/features/ink/engine/surface";
import {
  bindInkProfileAccount,
  clearInkProfileSelection,
  getInkProfileSelection,
  type InkProfileAccount,
  reconcileInkProfiles,
  selectInkProfile,
  useInkProfileSelection,
} from "@/features/ink/ink-profile-store";
import { createFeelSurface } from "@/features/ink/lab/feel-surface";
import { PaperPresentation } from "@/features/ink/PaperPresentation";
import {
  usePortalClients,
  usePortalRoutes,
} from "@/features/runtime/portal-runtime";
import { ApiError } from "@/lib/api-response";
import { resolveInkProfileAccount } from "@/portals/ink-profile-account";

const PRESETS = [
  { name: "标准硬笔", config: DEFAULT_INK_PROFILE_CONFIG },
  {
    name: "跟手硬笔",
    config: {
      ...DEFAULT_INK_PROFILE_CONFIG,
      renderer: "freehand" as const,
      smoothing: 0.3,
    },
  },
  {
    name: "自然压感",
    config: {
      ...DEFAULT_INK_PROFILE_CONFIG,
      renderer: "freehand" as const,
      thinning: 0.6,
      smoothing: 0.55,
      streamline: 0.38,
    },
  },
  {
    name: "等宽书写",
    config: {
      ...DEFAULT_INK_PROFILE_CONFIG,
      renderer: "freehand" as const,
      thinning: 0,
      smoothing: 0.3,
    },
  },
];

/**
 * 笔感试写与配置实验室（严守 PaperPresentation 祖先链零 transform / filter / backdrop-filter / contain 铁律）。
 */
export default function InkFeelPage({
  embedded = false,
}: {
  embedded?: boolean;
}) {
  const {
    fetchTeacherMe,
    fetchStudentMe,
    fetchInkProfiles,
    saveInkProfileApi,
    deleteInkProfileApi,
  } = usePortalClients();

  const { pathname } = useLocation();
  const routes = usePortalRoutes();
  const device = useInkProfileSelection();
  const [account, setAccount] = useState<InkProfileAccount | null>(null);
  const accountRef = useRef<InkProfileAccount | null>(null);
  const [profiles, setProfiles] = useState<InkProfile[]>([]);
  const [selected, setSelected] = useState<InkProfile | null>(null);
  const [config, setConfig] = useState<InkProfileConfig>(
    DEFAULT_INK_PROFILE_CONFIG,
  );
  const [name, setName] = useState("");
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  const same = (a: InkProfileAccount) =>
    accountRef.current?.id === a.id && accountRef.current.role === a.role;

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const a = await resolveInkProfileAccount(routes, pathname, {
          fetchTeacherMe,
          fetchStudentMe,
        });
        if (!active) return;
        accountRef.current = a;
        setAccount(a);
        bindInkProfileAccount(a);
        const list = await fetchInkProfiles(a);
        if (!active) return;
        setProfiles(list);
        reconcileInkProfiles(list);
        if (!dirtyRef.current) {
          const choice = list.find(
            (p) => p.id === getInkProfileSelection().profileId,
          );
          setSelected(choice ?? null);
          setName(choice?.name ?? "");
          setConfig(choice?.config ?? getInkProfileSelection().config);
        }
      } catch (e) {
        if (active && !(e instanceof ApiError && e.code === "UNAUTHORIZED"))
          setError(e instanceof Error ? e.message : "读取失败，请重试");
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => {
      active = false;
      accountRef.current = null;
    };
  }, [pathname, fetchTeacherMe, fetchStudentMe, fetchInkProfiles, routes]);

  useEffect(() => {
    const before = (e: BeforeUnloadEvent) => {
      if (dirtyRef.current) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    const navigation = (e: MouseEvent) => {
      if (
        e.target instanceof Element &&
        e.target.closest("a[href]") &&
        dirtyRef.current &&
        !window.confirm("调整尚未保存，放弃调整并离开？")
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", before);
    document.addEventListener("click", navigation, true);
    return () => {
      window.removeEventListener("beforeunload", before);
      document.removeEventListener("click", navigation, true);
    };
  }, []);

  function edit(next: InkProfileConfig) {
    setConfig(next);
    setDirty(true);
    setStatus("");
  }

  function choose(id: string) {
    if (dirty && !window.confirm("调整尚未保存，放弃调整并切换？")) return;
    const p = profiles.find((item) => item.id === id);
    setSelected(p ?? null);
    setName(p?.name ?? "");
    setConfig(p?.config ?? DEFAULT_INK_PROFILE_CONFIG);
    setDirty(false);
    setError("");
    setStatus("");
  }

  async function refresh(reload = false) {
    if (!account) return;
    if (
      reload &&
      dirtyRef.current &&
      !window.confirm("放弃未保存的调整并重新载入？")
    ) return;
    if (reload) setBusy(true);
    try {
      const list = await fetchInkProfiles(account);
      if (same(account)) {
        setProfiles(list);
        reconcileInkProfiles(list);
        setError("");
        if ((reload || !dirtyRef.current) && selected) {
          const current = list.find((p) => p.id === selected.id);
          setSelected(current ?? null);
          setName(current?.name ?? "");
          setConfig(current?.config ?? DEFAULT_INK_PROFILE_CONFIG);
          setDirty(false);
          setStatus("");
        }
      }
    } catch (e) {
      if (same(account)) setError(e instanceof Error ? e.message : "读取失败");
    } finally {
      if (reload) setBusy(false);
    }
  }

  function apply(p: InkProfile | null = selected, saved = false) {
    try {
      if (p) selectInkProfile(p);
      else clearInkProfileSelection();
      setStatus(
        saved ? "配置已保存到账号，并在本设备使用" : "本设备已选用配置",
      );
    } catch {
      setError(
        `${saved ? "配置已保存到账号，但" : ""}浏览器未能记住设备选择，请检查存储权限。`,
      );
    }
  }

  async function save(asNew: boolean) {
    if (!account) return;
    setBusy(true);
    setError("");
    try {
      const p = await saveInkProfileApi(
        account,
        { name, config },
        asNew ? undefined : selected?.id,
        selected?.revision,
      );
      if (!same(account)) return;
      setProfiles((list) => [...list.filter((item) => item.id !== p.id), p]);
      setSelected(p);
      setName(p.name);
      setDirty(false);
      setStatus("配置已保存到账号");
      apply(p, true);
    } catch (e) {
      if (same(account))
        setError(e instanceof Error ? e.message : "保存失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (
      !account ||
      !selected ||
      !window.confirm("删除这份配置？笔迹不会删除。")
    )
      return;
    setBusy(true);
    try {
      await deleteInkProfileApi(account, selected.id);
      if (!same(account)) return;
      const next = profiles.filter((p) => p.id !== selected.id);
      setProfiles(next);
      reconcileInkProfiles(next);
      setSelected(null);
      setName("");
      setConfig(DEFAULT_INK_PROFILE_CONFIG);
      setDirty(false);
      setStatus("配置已删除");
    } catch (e) {
      setError(e instanceof Error ? e.message : "删除失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <PageShellContainer
      as={embedded ? "section" : "main"}
      width="reading"
      className={embedded ? "space-y-5 pb-8" : "mx-auto space-y-5 pb-8"}
    >
      <div className="space-y-2">
        {embedded && (
          <Link
            to={
              account?.role === "teacher"
                ? routes.management("settings")
                : routes.learning("settings")
            }
            className="inline-flex min-h-9 items-center rounded-md text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            ← 返回{account?.role === "teacher" ? "管理" : "学生"}设置
          </Link>
        )}
        <PageHeader
          compact={embedded}
          icon={<PenLine className="size-4" />}
          title="手写手感"
          description="在护眼纸面上边写边调，找到跟手顺滑的笔迹参数并保存为个人档位。"
        />
      </div>

      <SectionCard aria-label="我的配置" className="space-y-3">
        {loading ? (
          <p role="status" className="text-sm text-muted-foreground">
            正在读取配置…
          </p>
        ) : account ? (
          <>
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="flex min-w-52 flex-1 items-center gap-2.5 text-sm">
                <label
                  htmlFor="ink-feel-profile-select"
                  className="shrink-0 text-xs font-medium text-muted-foreground"
                >
                  我的配置
                </label>
                <Select
                  disabled={busy}
                  value={selected?.id ?? ""}
                  onValueChange={(val) => choose(val)}
                >
                  <SelectTrigger
                    id="ink-feel-profile-select"
                    aria-label="我的配置"
                    className="min-h-10 min-w-0 flex-1"
                  >
                    <SelectValue placeholder="默认手感／新配置" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="">默认手感／新配置</SelectItem>
                    {profiles.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Button
                variant="outline"
                className="min-h-10"
                disabled={busy}
                onClick={() => void refresh()}
              >
                刷新列表
              </Button>
              {selected && (
                <Button
                  variant="outline"
                  className="min-h-10"
                  disabled={busy}
                  onClick={() => void refresh(true)}
                >
                  重新载入配置
                </Button>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              本设备正在使用：<span className="font-medium text-foreground">{device.name}</span>
              。配置随账号同步，每台设备可独立选用不同手感档位。
            </p>
          </>
        ) : (
          <p className="text-sm leading-6 text-muted-foreground">
            可以先在下方试写。
            <Link
              className="mx-1 font-medium text-foreground underline underline-offset-4"
              to="/s/login"
            >
              登录学生账号
            </Link>
            或
            <Link
              className="mx-1 font-medium text-foreground underline underline-offset-4"
              to="/t/login"
            >
              登录教师账号
            </Link>
            后，即可保存配置并在其他设备同步使用。
          </p>
        )}
      </SectionCard>

      <TrialPaper config={config} />

      <SectionCard aria-label="调整手感" className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            推荐预设：
          </span>
          {PRESETS.map((p) => (
            <Button
              key={p.name}
              size="sm"
              className="min-h-9"
              variant="outline"
              onClick={() => edit({ ...p.config })}
            >
              {p.name}
            </Button>
          ))}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <label className="space-y-1 text-xs font-medium text-muted-foreground">
            <span className="flex items-center justify-between text-foreground">
              <span>线条平滑</span>
              <span className="tabular-nums">{config.smoothing.toFixed(2)}</span>
            </span>
            <input
              aria-label="线条平滑"
              type="range"
              className="block min-h-9 w-full accent-primary"
              min="0"
              max={config.renderer === "atrament" ? 1.5 : 1}
              step="0.05"
              value={config.smoothing}
              onChange={(e) =>
                edit({ ...config, smoothing: Number(e.target.value) })
              }
            />
            <span className="block text-xs font-normal text-muted-foreground">
              较低更跟手，较高更圆润。
            </span>
          </label>

          <div className="flex items-center gap-2.5 text-sm">
            <label
              htmlFor="ink-feel-input-mode"
              className="shrink-0 text-xs font-medium text-muted-foreground"
            >
              书写方式
            </label>
            <Select
              value={config.inputMode}
              onValueChange={(val) =>
                edit({
                  ...config,
                  inputMode: val as InkProfileConfig["inputMode"],
                })
              }
            >
              <SelectTrigger
                id="ink-feel-input-mode"
                aria-label="书写方式"
                className="min-h-10 flex-1"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="pen">笔写／手指滚动</SelectItem>
                <SelectItem value="finger">手指也可书写</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-center gap-2.5 text-sm">
            <label
              htmlFor="ink-feel-color"
              className="shrink-0 text-xs font-medium text-muted-foreground"
            >
              默认颜色
            </label>
            <Select
              value={config.color}
              onValueChange={(val) =>
                edit({
                  ...config,
                  color: val as InkProfileConfig["color"],
                })
              }
            >
              <SelectTrigger
                id="ink-feel-color"
                aria-label="默认颜色"
                className="min-h-10 flex-1"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="black">黑色</SelectItem>
                <SelectItem value="blue">蓝色</SelectItem>
                <SelectItem value="red">红色</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-center gap-2.5 text-sm">
            <label
              htmlFor="ink-feel-size"
              className="shrink-0 text-xs font-medium text-muted-foreground"
            >
              默认粗细
            </label>
            <Select
              value={config.size}
              onValueChange={(val) =>
                edit({
                  ...config,
                  size: val as InkProfileConfig["size"],
                })
              }
            >
              <SelectTrigger
                id="ink-feel-size"
                aria-label="默认粗细"
                className="min-h-10 flex-1"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="thin">细笔</SelectItem>
                <SelectItem value="medium">中笔</SelectItem>
                <SelectItem value="thick">粗笔</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        {config.renderer === "freehand" && (
          <details className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 px-3.5 py-2">
            <summary className="cursor-pointer py-2 text-xs font-semibold text-foreground">
              进一步调整笔锋与压感参数
            </summary>
            <div className="grid gap-3 pt-2 pb-1 sm:grid-cols-2">
              {(
                [
                  { key: "thinning", label: "压感变化", min: 0, max: 1 },
                  { key: "streamline", label: "轨迹稳定", min: 0, max: 1 },
                  { key: "sizeScale", label: "笔宽倍率", min: 0.5, max: 2 },
                ] as const
              ).map((item) => (
                <label className="text-xs font-medium text-foreground" key={item.key}>
                  <span className="flex justify-between">
                    <span>{item.label}</span>
                    <span className="tabular-nums">{config[item.key].toFixed(2)}</span>
                  </span>
                  <input
                    aria-label={item.label}
                    className="block min-h-9 w-full accent-primary"
                    type="range"
                    min={item.min}
                    max={item.max}
                    step="0.05"
                    value={config[item.key]}
                    onChange={(e) =>
                      edit({ ...config, [item.key]: Number(e.target.value) })
                    }
                  />
                </label>
              ))}
              <label className="flex min-h-10 items-center gap-2 text-xs text-foreground">
                <input
                  type="checkbox"
                  className="accent-primary"
                  checked={config.prediction}
                  onChange={(e) =>
                    edit({ ...config, prediction: e.target.checked })
                  }
                />
                增强跟手感
              </label>
              <label className="flex min-h-10 items-center gap-2 text-xs text-foreground">
                <input
                  type="checkbox"
                  className="accent-primary"
                  checked={config.simulatePressure}
                  onChange={(e) =>
                    edit({ ...config, simulatePressure: e.target.checked })
                  }
                />
                鼠标模拟压感
              </label>
            </div>
          </details>
        )}

        <label className="flex flex-wrap items-center gap-2.5 text-xs font-medium text-muted-foreground">
          <span className="shrink-0">配置名称</span>
          <Input
            className="min-h-10 min-w-48 flex-1"
            maxLength={40}
            placeholder="例如：平板硬笔、手机手指"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setDirty(true);
            }}
          />
        </label>

        <div className="flex flex-wrap gap-2">
          <Button
            className="min-h-10"
            disabled={!account || busy || !name.trim()}
            onClick={() => void save(!selected)}
          >
            {selected ? "保存修改" : "保存为新配置"}
          </Button>
          {selected && (
            <Button
              className="min-h-10"
              variant="outline"
              disabled={!account || busy || !name.trim()}
              onClick={() => void save(true)}
            >
              另存为新配置
            </Button>
          )}
          <Button
            className="min-h-10"
            variant="outline"
            disabled={!account || busy || dirty}
            onClick={() => apply()}
          >
            在本设备使用
          </Button>
          {selected && (
            <Button
              className="min-h-10"
              variant="ghost"
              disabled={busy}
              onClick={() => void remove()}
            >
              删除配置
            </Button>
          )}
        </div>

        {dirty && (
          <p className="text-xs text-muted-foreground">
            调整尚未保存，实际作答继续使用已选配置。
          </p>
        )}
        {status && (
          <p role="status" className="text-xs font-medium text-[var(--status-success-fg)]">
            {status}
          </p>
        )}
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </SectionCard>
    </PageShellContainer>
  );
}

function TrialPaper({ config }: { config: InkProfileConfig }) {
  const host = useRef<HTMLDivElement>(null);
  const store = useRef(new InkStore());
  const surface = useRef<ToolAwareSurface | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [history, setHistory] = useState({ undo: false, redo: false });
  const [tool, setTool] = useState<"pen" | "eraser">("pen");

  const update = useCallback(
    () =>
      setHistory({
        undo: surface.current?.canUndo() ?? false,
        redo: surface.current?.canRedo() ?? false,
      }),
    [],
  );

  useEffect(() => {
    if (!host.current) return;
    const active =
      config.renderer === "freehand"
        ? createFeelSurface(config, { store: store.current })
        : createAtramentSurface({
            store: store.current,
            smoothing: config.smoothing,
            inputMode: config.inputMode,
          });
    surface.current = active;
    active.mount(host.current);
    active.setInputMode?.(config.inputMode);
    active.setTool({ type: "pen", color: config.color, size: config.size });
    setTool("pen");
    update();
    const off = active.onChange(update);
    return () => {
      active.finish?.();
      off();
      active.destroy();
      surface.current = null;
    };
  }, [config, update]);

  return (
    <section
      aria-label="试写"
      className="rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]"
    >
      <PaperPresentation
        fullscreen={fullscreen}
        label="全屏试写"
        heading="试写手感"
        onClose={() => {
          surface.current?.finish?.();
          setFullscreen(false);
        }}
      >
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              className="min-h-9 min-w-12"
              variant={tool === "pen" ? "default" : "outline"}
              onClick={() => {
                surface.current?.setTool({
                  type: "pen",
                  color: config.color,
                  size: config.size,
                });
                setTool("pen");
              }}
            >
              笔
            </Button>
            <Button
              size="sm"
              className="min-h-9"
              variant={tool === "eraser" ? "default" : "outline"}
              onClick={() => {
                surface.current?.setTool({ type: "eraser" });
                setTool("eraser");
              }}
            >
              整笔橡皮
            </Button>
            <Button
              size="sm"
              className="min-h-9"
              variant="outline"
              disabled={!history.undo}
              onClick={() => surface.current?.undo()}
            >
              撤销
            </Button>
            <Button
              size="sm"
              className="min-h-9"
              variant="outline"
              disabled={!history.redo}
              onClick={() => surface.current?.redo()}
            >
              重做
            </Button>
            <Button
              size="sm"
              className="min-h-9"
              variant="outline"
              onClick={() => surface.current?.clear()}
            >
              清空试写
            </Button>
            {!fullscreen && (
              <Button
                size="sm"
                className="min-h-9 sm:ml-auto"
                variant="outline"
                onClick={() => {
                  surface.current?.finish?.();
                  setFullscreen(true);
                }}
              >
                全屏试写
              </Button>
            )}
          </div>
          <div
            data-testid="feel-paper"
            ref={host}
            className="relative h-[380px] w-full overflow-hidden rounded-xl border border-[var(--border-control)] bg-[var(--paper-surface,#F1EFE9)]"
          />
          <p className="text-xs leading-5 text-muted-foreground">
            写几个字、数学符号和连笔，比较轻重与转折。试写笔迹不会作为作答提交；深夜模式下纸面仍自动保持护眼浅底。
          </p>
        </div>
      </PaperPresentation>
    </section>
  );
}
