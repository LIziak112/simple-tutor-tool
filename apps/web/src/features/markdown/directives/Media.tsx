import type { GraphDirectiveAttrs, ImageDirectiveAttrs } from "@tutor/contract";
import type { FunctionPlotOptions } from "function-plot";
import { ImageOff, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { resolveFunctionPlot } from "../function-plot-interop";
import { parseGraphRange } from "../graph-range";
import { sanitizeImageSrc } from "../sanitize";
import type { DirectiveProps } from "./types";

/**
 * 媒体指令：::image 块级图片（本地 blobs 路径）、::graph 函数图像。
 * graph 用 function-plot **动态 import 按需加载**（含 d3，体积大，禁首屏打包），
 * 三态齐全：加载中占位 / 渲染失败（带重试）/ 成功。
 */

/**
 * ::image 的 src 校验与归一化：先经 sanitizeImageSrc 拦截协议相对外链、危险协议与
 * 相对路径穿越；以 "blobs/" 开头（契约上传路径）→ 前缀 "/" 成根相对伺服 URL——
 * 服务端不变量「契约 src 前加 / 即根相对 URL」一一对应；http(s) 绝对 URL 与其他合法站内写法原样返回。
 */
function normalizeImageSrc(src: string): string | null {
  const safe = sanitizeImageSrc(src);
  if (safe === null) return null;
  return safe.startsWith("blobs/") ? `/${safe}` : safe;
}

/**
 * ::image 块级图片：src 为服务端 blobs 路径（归一化为根相对），width 缺省自适应，
 * alt 缺省「图片」。src 必填已由注册表 schema 保证（缺失在渲染层降级），
 * trim 后为空的书写值（schema min(1) 允许纯空白）仍走占位分支。三态齐全：
 * 加载成功（可点击放大，QM-08 长内容细项）/ 加载失败占位（onError 切入，
 * 不裂图；提供「重新加载」重试）/ 空白或非法 src 失败关闭提示。
 */
export function ImageDirective({ attrs }: DirectiveProps<ImageDirectiveAttrs>) {
  const src = attrs.src.trim();
  // 失败按 src 记录：文档编辑换图（src 变化）后不再命中，无需 effect 重置
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  /** 重试计数：递增换 img key 重挂重取（onError 只触发一次的浏览器语义） */
  const [attempt, setAttempt] = useState(0);
  const [zoomOpen, setZoomOpen] = useState(false);
  if (src.length === 0) {
    return (
      <div className="my-3 flex min-h-11 items-center gap-2 rounded-xl border border-dashed border-border bg-muted/40 px-3 text-sm text-muted-foreground">
        <ImageOff aria-hidden className="size-4" />
        图片路径缺失（::image 需要 src 属性）
      </div>
    );
  }
  const resolved = normalizeImageSrc(src);
  if (resolved === null) {
    return (
      <div
        role="alert"
        className="my-3 flex min-h-11 items-center gap-2 rounded-xl border border-dashed border-border bg-muted/40 px-3 text-sm text-muted-foreground"
      >
        <ImageOff aria-hidden className="size-4" />
        图片路径不受支持（仅支持站内媒体路径或 http/https 图片地址）
      </div>
    );
  }
  if (failedSrc === src) {
    return (
      <div
        role="alert"
        className="my-3 flex min-h-11 flex-col items-start gap-2 rounded-xl border border-dashed border-border bg-muted/40 px-3 py-2.5 text-sm text-muted-foreground"
      >
        <span className="flex items-center gap-2 text-foreground">
          <ImageOff aria-hidden className="size-4" />
          图片加载失败
        </span>
        <span className="text-xs">
          请把图片与文档一起在导入页选择上传（引用会自动替换为服务器路径）（src：
          {src}）
        </span>
        <button
          type="button"
          onClick={() => {
            setFailedSrc(null);
            setAttempt((n) => n + 1);
          }}
          className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-border px-4 font-medium text-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          <RefreshCw aria-hidden className="size-4" />
          重新加载
        </button>
      </div>
    );
  }
  const alt = attrs.alt?.trim() || "图片";
  return (
    <figure data-slot="image-block" className="my-3">
      <button
        type="button"
        onClick={() => setZoomOpen(true)}
        aria-label={`放大查看：${alt}`}
        title="点击放大"
        className="block w-full cursor-zoom-in rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <img
          key={attempt}
          src={resolved}
          alt={alt}
          loading="lazy"
          onError={() => setFailedSrc(src)}
          className="h-auto max-w-full rounded-xl border border-border"
          style={attrs.width ? { width: attrs.width } : undefined}
        />
      </button>
      <Dialog open={zoomOpen} onOpenChange={setZoomOpen}>
        <DialogContent
          className="max-w-[calc(100vw-24px)] border-0 bg-background/95 p-3 sm:max-w-[min(1200px,calc(100vw-48px))]"
          // 放大查看是纯浏览弹层：点遮罩即关，无表单焦点循环
          onOpenAutoFocus={(event) => event.preventDefault()}
        >
          <DialogTitle className="sr-only">{`放大查看：${alt}`}</DialogTitle>
          <img
            src={resolved}
            alt={alt}
            className="max-h-[80dvh] w-auto max-w-full rounded-lg object-contain"
          />
        </DialogContent>
      </Dialog>
    </figure>
  );
}

type GraphState = "loading" | "ready" | "error";

/** ::graph 函数图像：function-plot 动态加载渲染。fn 必填已由注册表 schema
 * 保证（缺失在渲染层降级），trim 后为空的书写值仍走占位分支。 */
export function GraphDirective({ attrs }: DirectiveProps<GraphDirectiveAttrs>) {
  const fn = attrs.fn.trim();
  const range = attrs.range?.trim();
  const hostRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<GraphState>("loading");
  /** 幂等的重试触发器：递增即重画（错误态按钮用） */
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (fn.length === 0) return;
    let disposed = false;
    const target = hostRef.current;
    if (!target) return;
    setState("loading");
    target.replaceChildren();
    void attempt; // 重试计数：仅用于触发本 effect 重画，不参与绘制参数
    // 按需加载 function-plot（含 d3，禁 CDN、禁首屏打包；失败进错误态可重试）
    import("function-plot")
      .then((functionPlot) => {
        if (disposed || !hostRef.current) return;
        // 生产 chunk 的 CJS 互操作双重包裹在解析器内统一拆包（P2-3）
        const plot = resolveFunctionPlot(functionPlot);
        if (plot === null) {
          console.error(
            "[GraphDirective] function-plot 模块形态未识别（动态导入互操作异常）",
          );
          if (!disposed) setState("error");
          return;
        }
        try {
          const options: FunctionPlotOptions = {
            target: hostRef.current,
            width: hostRef.current.clientWidth || 480,
            height: 260,
            data: [{ fn, graphType: "polyline" }],
          };
          // exactOptionalPropertyTypes：xAxis 仅在可解析出区间时携带
          const xAxis = parseGraphRange(range);
          if (xAxis) options.xAxis = xAxis;
          plot(options);
          if (!disposed) setState("ready");
        } catch (err) {
          // 诊断日志：区分代码调用异常与 fn 表达式书写错误（用户可见文案不变）
          console.error("[GraphDirective] 函数图像渲染失败：", err);
          if (!disposed) setState("error");
        }
      })
      .catch(() => {
        if (!disposed) setState("error");
      });
    return () => {
      disposed = true;
    };
  }, [fn, range, attempt]);

  if (fn.length === 0) {
    return (
      <div className="my-3 flex min-h-11 items-center gap-2 rounded-xl border border-dashed border-border bg-muted/40 px-3 text-sm text-muted-foreground">
        <ImageOff aria-hidden className="size-4" />
        缺少 fn 属性，无法绘制函数图像
      </div>
    );
  }

  return (
    <figure
      data-slot="graph"
      aria-label={`函数图像：${fn}`}
      className="my-3 rounded-xl border border-border bg-card p-3"
    >
      <div ref={hostRef} className="min-h-40" data-graph-canvas />
      {state === "loading" ? (
        <p
          className="py-6 text-center text-sm text-muted-foreground"
          role="status"
        >
          函数图像加载中…
        </p>
      ) : null}
      {state === "error" ? (
        <div
          className="flex flex-col items-center gap-2 py-4 text-sm"
          role="alert"
        >
          <p className="text-destructive">
            函数图像渲染失败，请检查 fn 表达式书写。
          </p>
          <button
            type="button"
            onClick={() => setAttempt((n) => n + 1)}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-border px-4 font-medium outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <RefreshCw aria-hidden className="size-4" />
            重新加载
          </button>
        </div>
      ) : null}
    </figure>
  );
}
