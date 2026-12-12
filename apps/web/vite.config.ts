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

/** Excalidraw 静态资源的对外 URL 前缀（适配器设置 window.EXCALIDRAW_ASSET_PATH） */
const EXCALIDRAW_ASSET_PREFIX = "/excalidraw-assets/";

/**
 * 不进 PWA 首装预缓存的重型第三方按需模块（仍通过 `/assets/` CacheFirst 运行时缓存离线可用）：
 * - Excalidraw 本体及其传递依赖 Mermaid/Cytoscape/Dagre/RoughJS（注：不匹配本站轻量桥接组件，
 *   确保教师/学生批阅放大镜 `InkLightbox` 与 Atrament 笔画回放始终留在首装预缓存中！）
 * - MathLive 数学键盘（按需切到公式键盘时才加载）
 * - CodeMirror 教师端 Markdown 编辑器与图片缩图辅助库
 */
const DEFERRED_PRECACHE_MODULE_RE =
  /[\\/]node_modules[\\/](@excalidraw[\\/]|mermaid[\\/]|@mermaid-js[\\/]|cytoscape|cose-bilkent|dagre|graphlib|mathlive[\\/]|@codemirror[\\/]|@uiw[\\/]react-codemirror|pica[\\/]|image-blob-reduce|roughjs[\\/])/;

const UNUSED_FONT_SUBSET_RE =
  /geist-(?:cyrillic|cyrillic-ext|vietnamese|latin-ext)-.*\.woff2$/;

/**
 * 收集产物中归属重型按需依赖的 chunk 文件名（基于真实 moduleIds 而非脆弱文件名正则），
 * 供 Workbox `manifestTransforms` 在生成 `sw.js` 预缓存清单时精确剔除。
 */
function deferredPrecacheTracker(excludedUrls: Set<string>): Plugin {
  return {
    name: "tutor:deferred-precache-tracker",
    generateBundle(_options, bundle) {
      excludedUrls.clear();
      const deferredChunks = new Set<string>();
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type === "chunk" && !output.isEntry) {
          const ids = Object.keys(output.modules ?? {});
          if (ids.some((id) => DEFERRED_PRECACHE_MODULE_RE.test(id))) {
            deferredChunks.add(fileName);
            excludedUrls.add(fileName);
            for (const cssFile of output.viteMetadata?.importedCss ?? []) {
              excludedUrls.add(cssFile);
            }
          }
        }
      }
      // 从真实入口 chunk 出发做可达性分析，遇 deferredChunks 截断：
      // 仅被 Excalidraw/Mermaid/MathLive/CodeMirror 传递引用的所有子块自动移出首装预缓存
      const referencedByCore = new Set<string>();
      const queue: string[] = [];
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type === "chunk" && output.isEntry) {
          referencedByCore.add(fileName);
          queue.push(fileName);
        }
      }
      while (queue.length > 0) {
        const cur = queue.pop()!;
        const chunk = bundle[cur];
        if (!chunk || chunk.type !== "chunk") continue;
        for (const dep of [...chunk.imports, ...chunk.dynamicImports]) {
          if (!deferredChunks.has(dep) && !referencedByCore.has(dep)) {
            referencedByCore.add(dep);
            queue.push(dep);
          }
        }
      }
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type === "chunk" && !referencedByCore.has(fileName)) {
          excludedUrls.add(fileName);
          for (const cssFile of output.viteMetadata?.importedCss ?? []) {
            excludedUrls.add(cssFile);
          }
        }
      }
    },
  };
}

/**
 * Excalidraw 本站静态资源插件（T2.7，禁 CDN）：
 * 库运行时按 window.EXCALIDRAW_ASSET_PATH（excalidraw-adapter.ts 中设为本前缀）
 * 请求字体等文件。14MB 字体不提交进仓库/public，而是按需提供：
 * - dev：中间件把 /excalidraw-assets/fonts/* 映射到包内 dist/dev/fonts/*；
 * - build：closeBundle 阶段把包内字体复制进 dist/excalidraw-assets/fonts/。
 */
function excalidrawAssets(): Plugin {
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
 * - injectRegister: false——由 main.tsx 按 /api/public/config 的 pwaEnabled 按需注册 SW；
 * - 只缓存静态资源，绝不缓存 API；
 * - 预缓存取舍：排除 excalidraw-assets、重型第三方按需 chunk（Excalidraw/Mermaid/MathLive/CodeMirror）
 *   及非拉丁 Geist 字体子集，改由 CacheFirst 运行时按需缓存，同时确保核心页面与 InkLightbox 留在首装预缓存。
 */
function pwa(excludedUrls: Set<string>) {
  return VitePWA({
    injectRegister: false,
    registerType: "prompt",
    manifest: { ...pwaManifest },
    workbox: {
      skipWaiting: false,
      clientsClaim: false,
      importScripts: ["pwa-update-worker.js"],
      globPatterns: ["**/*.{js,css,html,svg,png,webmanifest,woff2}"],
      globIgnores: ["**/excalidraw-assets/**"],
      manifestTransforms: [
        async (entries) => ({
          manifest: entries.filter(
            (entry) =>
              !excludedUrls.has(entry.url) &&
              !UNUSED_FONT_SUBSET_RE.test(entry.url),
          ),
        }),
      ],
      navigateFallback: "index.html",
      navigateFallbackDenylist: [/\/api\//],
      cleanupOutdatedCaches: true,
      runtimeCaching: [
        {
          urlPattern: /\/excalidraw-assets\//,
          handler: "CacheFirst",
          options: {
            cacheName: "excalidraw-assets",
            cacheableResponse: { statuses: [0, 200] },
            expiration: { maxEntries: 64, maxAgeSeconds: 60 * 60 * 24 * 30 },
          },
        },
        {
          urlPattern: /\/assets\/.*\.(?:js|css|woff2)$/,
          handler: "CacheFirst",
          options: {
            cacheName: "deferred-assets",
            cacheableResponse: { statuses: [0, 200] },
            expiration: { maxEntries: 160, maxAgeSeconds: 60 * 60 * 24 * 30 },
          },
        },
      ],
    },
    devOptions: { enabled: false },
  });
}

const proxyConfig = {
  "/api": process.env.DEV_API_PROXY_TARGET ?? "http://127.0.0.1:8787",
  "/blobs": process.env.DEV_API_PROXY_TARGET ?? "http://127.0.0.1:8787",
  "/mcp": process.env.DEV_API_PROXY_TARGET ?? "http://127.0.0.1:8787",
};

export default defineConfig(({ mode }) => {
  const excludedPrecacheUrls = new Set<string>();
  return {
    plugins: [
      react(),
      tailwindcss(),
      excalidrawAssets(),
      ...(mode === "e2e-preview"
        ? []
        : [deferredPrecacheTracker(excludedPrecacheUrls), pwa(excludedPrecacheUrls)]),
    ],
    ...(mode === "e2e-preview" ? { build: { outDir: "dist-e2e-preview" } } : {}),
    resolve: {
      alias: {
        "@": fileURLToPath(new URL("./src", import.meta.url)),
        "@samples": fileURLToPath(new URL("../../samples", import.meta.url)),
      },
    },
    server: {
      host: true,
      warmup: { clientFiles: ["./index.html", "./src/main.tsx"] },
      proxy: proxyConfig,
    },
    ...(mode === "e2e-preview"
      ? { preview: { host: true, proxy: proxyConfig } }
      : {}),
  };
});
