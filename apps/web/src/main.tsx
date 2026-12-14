import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  type LitePublicConfigData,
  parsePublicConfigData,
} from "@tutor/contract/lite";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { App } from "./App";
import { PwaUpdateNotice } from "./components/PwaUpdateNotice";
import { Toaster } from "./components/ui/sonner-toast";
import { ThemeProvider } from "./features/theme/ThemeProvider";
import { maybeRegisterServiceWorker, registerServiceWorker } from "./lib/pwa";
import { installVitePreloadErrorHandler } from "./lib/vite-preload-guard";
import { PortalHost } from "./portals/PortalHost";
import "./index.css";

installVitePreloadErrorHandler();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      staleTime: 10_000,
    },
  },
});

// 开发环境且 URL 带 ?debug=1 时按需注入本地打包的 Eruda 页内控制台（生产构建摇树移除）
if (
  import.meta.env.DEV &&
  new URLSearchParams(window.location.search).get("debug") === "1"
) {
  void import("eruda").then(({ default: eruda }) => eruda.init());
}

async function fetchPublicPwaConfig(): Promise<LitePublicConfigData | null> {
  try {
    const res = await fetch("/api/public/config");
    if (!res.ok) return null;
    const body: unknown = await res.json();
    if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
    const rec = body as Record<string, unknown>;
    if (rec["ok"] !== true) return null;
    return parsePublicConfigData(rec["data"]);
  } catch {
    return null;
  }
}

// PWA（T2.12）：先问服务端 /api/public/config，PUBLIC_URL 为 https 才注册 SW；
// 纯 HTTP（公网 IP 部署、备案前）不注册，一切功能照常。失败静默（SW 是增强能力）
void maybeRegisterServiceWorker(fetchPublicPwaConfig, registerServiceWorker);

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("缺少 #root 挂载点，请检查 index.html");
}

createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <BrowserRouter>
          <PortalHost>
            <App />
          </PortalHost>
          <PwaUpdateNotice />
          <Toaster />
        </BrowserRouter>
      </ThemeProvider>
    </QueryClientProvider>
  </StrictMode>,
);
