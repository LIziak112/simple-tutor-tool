import { cpSync, existsSync, readFileSync, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin, type ViteDevServer } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { pwaManifest } from "./src/lib/pwa-manifest.ts";

// Vite 配置：React + Tailwind v4（无 tailwind.config，样式全在 src/index.css）
// 注意：web 测试由同目录 vitest.config.ts 定义 jsdom 环境、setup 与 @ 别名；
// 生产 Vite 配置不承载测试选项。

// e2e 对照实验模式（手动设 E2E_WEB_PREVIEW=1 时 playwright 的 webServer 以
// `--mode e2e-preview` 跑 vite build + preview；2026-10-25 实验已判决不切换，
// 默认关闭）：此模式下不启用 PWA 插件（e2e 的 PUBLIC_URL 本就是 http 不会
// 注册 SW，这里再保证产物不含 sw.js）、build 输出到独立 dist-e2e-preview/
// （不覆盖生产 dist）、preview 带代理。模式契约是命令行 --mode 参数（vite
// 内建挂点），不是又一个 env 字符串。

/** Excalidraw 静态资源的对外 URL 前缀（适配器设置 window.EXCALIDRAW_ASSET_PATH） */
const EXCALIDRAW_ASSET_PREFIX = "/excalidraw-assets/";

/**
 * Excalidraw 本站静态资源插件（T2.7，禁 CDN）：
 * 库运行时按 window.EXCALIDRAW_ASSET_PATH（excalidraw-adapter.ts 中设为本前缀）
 * 请求字体等文件。14MB 字体不提交进仓库/public，而是按需提供：
 * - dev：中间件把 /excalidraw-assets/fonts/* 映射到包内 dist/dev/fonts/*；
 * - build：closeBundle 阶段把包内字体复制进 dist/excalidraw-assets/fonts/。
 */
function excalidrawAssets(): Plugin {
  // 兼容 npm workspaces 提升至仓库根 node_modules 以及 pnpm 本地 node_modules
  const localExcalDir = fileURLToPath(
    new URL("./node_modules/@excalidraw/excalidraw/dist/dev", import.meta.url),
  );
  const hoistedExcalDir = fileURLToPath(
    new URL("../../node_modules/@excalidraw/excalidraw/dist/dev", import.meta.url),
  );
  const pkgDevDir = existsSync(localExcalDir) ? localExcalDir : hoistedExcalDir;

  function contentTypeFor(file: string): string {
    if (file.endsWith(".woff2")) return "font/woff2";
    if (file.endsWith(".woff")) return "font/woff";
    if (file.endsWith(".ttf")) return "font/ttf";
    if (file.endsWith(".css")) return "text/css; charset=utf-8";
    return "application/octet-stream";
  }

  return {
    name: "tutor:excalidraw-assets",
    configureServer(server: ViteDevServer) {
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split("?")[0] ?? "";
        if (!path.startsWith(EXCALIDRAW_ASSET_PREFIX)) {
          next();
          return;
        }
        const rel = decodeURIComponent(
          path.slice(EXCALIDRAW_ASSET_PREFIX.length),
        ).replace(/^\/+/, "");
        // 防路径穿越：只放行 fonts/ 前缀下的具体文件
        if (!rel.startsWith("fonts/") || rel.includes("..")) {
          next();
          return;
        }
        const file = resolvePath(pkgDevDir, rel);
        const root = resolvePath(pkgDevDir);
        if (
          !file.startsWith(root) ||
          !existsSync(file) ||
          !statSync(file).isFile()
        ) {
          next();
          return;
        }
        try {
          res.setHeader("Content-Type", contentTypeFor(file));
          res.end(readFileSync(file));
        } catch {
          next();
        }
      });
    },
    closeBundle() {
      // 生产构建：字体随 dist 发布（服务器托管 apps/web/dist）
      const outDir = fileURLToPath(new URL("./dist", import.meta.url));
      const fontsSrc = resolvePath(pkgDevDir, "fonts");
      if (existsSync(fontsSrc) && statSync(fontsSrc).isDirectory()) {
        cpSync(fontsSrc, resolvePath(outDir, "excalidraw-assets/fonts"), {
          recursive: true,
        });
      }
    },
  };
}

/**
 * PWA 配置（T2.12，架构 §2.2 / §5.10）：
 * - injectRegister: false——不在 index.html 自动注入注册脚本；由 main.tsx 调
 *   lib/pwa.ts 先取 /api/public/config，pwaEnabled（= PUBLIC_URL 为 https）才
 *   注册 SW。纯 HTTP（公网 IP 部署、备案前）不注册，功能完整；
 * - 只缓存静态资源，绝不缓存 API：navigateFallback 的回退排除 /api 路径，
 *   runtimeCaching 不配置任何 /api 规则（未列出的请求 workbox 一律放行网络）；
 * - 预缓存取舍：排除 excalidraw-assets（约 14MB 字体，首装过重），改为
 *   CacheFirst 运行时缓存——用过手写题后离线可用，首次安装不背这笔流量；
 *   其余产物（JS/CSS/KaTeX woff2/图标，约 12MB）全量预缓存，离线可完整答题；
 * - dev 模式禁用（devOptions.enable=false）：开发环境不生成 sw.js、不注入
 *   manifest link，localhost 调试行为与 HTTP 部署一致。
 */
function pwa() {
  return VitePWA({
    injectRegister: false,
    registerType: "prompt",
    manifest: { ...pwaManifest },
    workbox: {
      // 必须经页面保稿和唯一窗口核验，不能安装完成后自动替换正在作答的版本。
      skipWaiting: false,
      clientsClaim: false,
      importScripts: ["pwa-update-worker.js"],
      globPatterns: ["**/*.{js,css,html,svg,png,webmanifest,woff2}"],
      globIgnores: ["**/excalidraw-assets/**"],
      navigateFallback: "index.html",
      // 注意：denylist 正则匹配的是完整 URL（http://host/api/...），不能锚定行首
      navigateFallbackDenylist: [/\/api\//],
      cleanupOutdatedCaches: true,
      runtimeCaching: [
        {
          // Excalidraw 本站字体（禁 CDN，见 excalidrawAssets 插件）：按需缓存
          urlPattern: /\/excalidraw-assets\//,
          handler: "CacheFirst",
          options: {
            cacheName: "excalidraw-assets",
            cacheableResponse: { statuses: [0, 200] },
            expiration: { maxEntries: 64, maxAgeSeconds: 60 * 60 * 24 * 30 },
          },
        },
      ],
    },
    devOptions: { enabled: false },
  });
}

/** /api、/blobs、/mcp 反向代理：dev server 与 vite preview（e2e:full 对照模式）
 *  共用同一份。用 127.0.0.1 而非 localhost，避免 Windows 上解析到 IPv6 导致
 *  代理失败。DEV_API_PROXY_TARGET 覆盖目标：E2E（T2.13）起独立 server 在 8899，
 *  与日常 pnpm dev（8787）互不干扰；不设置时行为不变。 */
const proxyConfig = {
  "/api": process.env.DEV_API_PROXY_TARGET ?? "http://127.0.0.1:8787",
  // 图片伺服（媒体管线第二单）：/blobs/* 由 server 从 DATA_DIR/blobs/media
  // 内容寻址直出（生产同源托管，无代理）；dev 下与 /api 同目标同逻辑转发。
  "/blobs": process.env.DEV_API_PROXY_TARGET ?? "http://127.0.0.1:8787",
  // MCP 服务：/mcp/* 转发给本地 server
  "/mcp": process.env.DEV_API_PROXY_TARGET ?? "http://127.0.0.1:8787",
};

export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    tailwindcss(),
    excalidrawAssets(),
    ...(mode === "e2e-preview" ? [] : [pwa()]),
  ],
  // e2e 对照产物落到独立目录，绝不覆盖生产 dist（apps/server 托管的就是它）；
  // vite preview 服务同一 outDir
  ...(mode === "e2e-preview" ? { build: { outDir: "dist-e2e-preview" } } : {}),
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // 样例文档别名：/dev/render 开发页用 ?raw 引入 samples/ 原文做预置样例
      "@samples": fileURLToPath(new URL("../../samples", import.meta.url)),
    },
  },
  server: {
    // 暴露局域网地址，iPad 同一 Wi-Fi 可直接访问开发服务器
    host: true,
    // 启动即预热入口（触发依赖预构建）：dev 首屏与 E2E 首个导航不再等
    // 预构建（CI 全新环境上冷预构建曾把首个用例拖超时）
    warmup: { clientFiles: ["./index.html", "./src/main.tsx"] },
    proxy: proxyConfig,
  },
  // vite preview 仅在 e2e 对照模式（--mode e2e-preview）下带代理与局域网暴露；
  // 其他 mode 保持 vite 默认（localhost、无代理）——v2 起就没有 preview 代理，
  // 不为对照实验把暴露面静默加宽到日常 `vite preview`
  ...(mode === "e2e-preview"
    ? { preview: { host: true, proxy: proxyConfig } }
    : {}),
  // build.outDir 保持默认 dist：生产模式由 apps/server 托管 apps/web/dist
}));
