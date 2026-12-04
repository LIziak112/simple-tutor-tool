import { type ReactNode, Suspense } from "react";

/** 门户布局级懒加载兜底（整页居中状态提示） */
export function PortalRouteFallback() {
  return (
    <main
      aria-live="polite"
      className="flex min-h-dvh items-center justify-center bg-background"
    >
      <p className="text-sm text-muted-foreground">页面加载中…</p>
    </main>
  );
}

export const StudentRouteFallback = PortalRouteFallback;
export const TeacherRouteFallback = PortalRouteFallback;

/** 门户主布局内子页面懒加载兜底 */
export function PortalPageFallback() {
  return (
    <p aria-live="polite" className="p-8 text-sm text-muted-foreground">
      页面加载中…
    </p>
  );
}

export function withPageSuspense(element: ReactNode) {
  return <Suspense fallback={<PortalPageFallback />}>{element}</Suspense>;
}
