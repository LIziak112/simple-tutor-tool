import type { InkProfileConfig } from "@tutor/contract";
import { PenLine } from "lucide-react";
import { Link } from "react-router";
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
import { InkFeelTrialPaper } from "./InkFeelTrialPaper";
import {
  INK_FEEL_PRESETS,
  useInkProfileWorkbench,
} from "./use-ink-profile-workbench";

/**
 * 笔感试写与配置实验室（严守 `PaperPresentation` 祖先链零 `transform` / `filter` / `backdrop-filter` / `contain` 铁律）。
 */
export default function InkFeelPage({
  embedded = false,
}: {
  embedded?: boolean;
}) {
  const wb = useInkProfileWorkbench();
  const { config } = wb;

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
              wb.account?.role === "teacher"
                ? wb.routes.management("settings")
                : wb.routes.learning("settings")
            }
            className="inline-flex min-h-9 items-center rounded-md text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            ← 返回{wb.account?.role === "teacher" ? "管理" : "学生"}设置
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
        {wb.loading ? (
          <p role="status" className="text-sm text-muted-foreground">
            正在读取配置…
          </p>
        ) : wb.account ? (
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
                  disabled={wb.busy}
                  value={wb.selected?.id ?? ""}
                  onValueChange={(val) => wb.choose(val)}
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
                    {wb.profiles.map((p) => (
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
                disabled={wb.busy}
                onClick={() => void wb.refresh()}
              >
                刷新列表
              </Button>
              {wb.selected && (
                <Button
                  variant="outline"
                  className="min-h-10"
                  disabled={wb.busy}
                  onClick={() => void wb.refresh(true)}
                >
                  重新载入配置
                </Button>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              本设备正在使用：
              <span className="font-medium text-foreground">
                {wb.device.name}
              </span>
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

      <InkFeelTrialPaper config={config} />

      <SectionCard aria-label="调整手感" className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            推荐预设：
          </span>
          {INK_FEEL_PRESETS.map((p) => (
            <Button
              key={p.name}
              size="sm"
              className="min-h-9"
              variant="outline"
              onClick={() => wb.edit({ ...p.config })}
            >
              {p.name}
            </Button>
          ))}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <label className="space-y-1 text-xs font-medium text-muted-foreground">
            <span className="flex items-center justify-between text-foreground">
              <span>线条平滑</span>
              <span className="tabular-nums">
                {config.smoothing.toFixed(2)}
              </span>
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
                wb.edit({ ...config, smoothing: Number(e.target.value) })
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
                wb.edit({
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
                wb.edit({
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
                wb.edit({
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
                <label
                  className="text-xs font-medium text-foreground"
                  key={item.key}
                >
                  <span className="flex justify-between">
                    <span>{item.label}</span>
                    <span className="tabular-nums">
                      {config[item.key].toFixed(2)}
                    </span>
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
                      wb.edit({
                        ...config,
                        [item.key]: Number(e.target.value),
                      })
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
                    wb.edit({ ...config, prediction: e.target.checked })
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
                    wb.edit({ ...config, simulatePressure: e.target.checked })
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
            value={wb.name}
            onChange={(e) => wb.rename(e.target.value)}
          />
        </label>

        <div className="flex flex-wrap gap-2">
          <Button
            className="min-h-10"
            disabled={!wb.account || wb.busy || !wb.name.trim()}
            onClick={() => void wb.save(!wb.selected)}
          >
            {wb.selected ? "保存修改" : "保存为新配置"}
          </Button>
          {wb.selected && (
            <Button
              className="min-h-10"
              variant="outline"
              disabled={!wb.account || wb.busy || !wb.name.trim()}
              onClick={() => void wb.save(true)}
            >
              另存为新配置
            </Button>
          )}
          <Button
            className="min-h-10"
            variant="outline"
            disabled={!wb.account || wb.busy || wb.dirty}
            onClick={() => wb.apply()}
          >
            在本设备使用
          </Button>
          {wb.selected && (
            <Button
              className="min-h-10"
              variant="ghost"
              disabled={wb.busy}
              onClick={() => void wb.remove()}
            >
              删除配置
            </Button>
          )}
        </div>

        {wb.dirty && (
          <p className="text-xs text-muted-foreground">
            调整尚未保存，实际作答继续使用已选配置。
          </p>
        )}
        {wb.status && (
          <p
            role="status"
            className="text-xs font-medium text-[var(--status-success-fg)]"
          >
            {wb.status}
          </p>
        )}
        {wb.error && (
          <p role="alert" className="text-xs text-destructive">
            {wb.error}
          </p>
        )}
      </SectionCard>
    </PageShellContainer>
  );
}
