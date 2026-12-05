import { closeSync, globSync, openSync, readSync } from "node:fs";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";
// @ts-expect-error -- shared Node ESM harness (.mjs) consumed directly by root CLI scripts and Vite config
import { WEB_EXTERNAL_RERUN_GLOBS, resolveForceRerunTriggers } from "../../tests/harness/external-test-inputs.mjs";

const webRoot = fileURLToPath(new URL(".", import.meta.url));
const JSDOM_ENV_PRAGMA_RE = /@vitest-environment\s+jsdom\b/;
const headerBuffer = Buffer.allocUnsafe(512);

function hasJsdomPragmaInHeader(relFile: string): boolean {
  const fd = openSync(resolve(webRoot, relFile), "r");
  try {
    const bytesRead = readSync(fd, headerBuffer, 0, 512, 0);
    return JSDOM_ENV_PRAGMA_RE.test(headerBuffer.toString("utf8", 0, bytesRead));
  } finally {
    closeSync(fd);
  }
}

function partitionWebTestFiles(): { nodeTestFiles: string[]; jsdomTestFiles: string[] } {
  const allFiles = globSync("src/**/*.{test,spec}.{ts,tsx}", {
    cwd: webRoot,
    exclude: (name) => name === "node_modules" || name === "dist",
  })
    .map((entry) => entry.replaceAll("\\", "/"))
    .sort();

  const nodeTestFiles: string[] = [];
  const jsdomTestFiles: string[] = [];

  for (const relFile of allFiles) {
    if (relFile.endsWith(".tsx") || hasJsdomPragmaInHeader(relFile)) {
      jsdomTestFiles.push(relFile);
    } else {
      nodeTestFiles.push(relFile);
    }
  }

  return { nodeTestFiles, jsdomTestFiles };
}

const { nodeTestFiles, jsdomTestFiles } = partitionWebTestFiles();
const externalGlobs: readonly string[] = WEB_EXTERNAL_RERUN_GLOBS;
const rerunTriggers: string[] = resolveForceRerunTriggers(
  webRoot,
  externalGlobs,
  configDefaults.forceRerunTriggers,
);

export default defineConfig({
  cacheDir: "../../node_modules/.cache/ownclass-test/vitest-web",
  plugins: [react()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      "@samples": fileURLToPath(new URL("../../samples", import.meta.url)),
    },
  },
  test: {
    testTimeout: 10_000,
    hookTimeout: 30_000,
    fsModuleCachePath: "../../node_modules/.cache/ownclass-test/vitest-web/fs-module-cache",
    experimental: {
      recordDependencies: true,
    },
    forceRerunTriggers: rerunTriggers,
    ...(process.env.CI && availableParallelism() <= 2 ? { maxWorkers: 1 } : {}),
    projects: [
      ...(nodeTestFiles.length > 0
        ? [
            {
              extends: true as const,
              test: {
                name: "web-node",
                environment: "node" as const,
                pool: "threads" as const,
                isolate: false,
                unstubGlobals: true,
                unstubEnvs: true,
                setupFiles: [] as string[],
                include: nodeTestFiles,
              },
            },
          ]
        : []),
      ...(jsdomTestFiles.length > 0
        ? [
            {
              extends: true as const,
              test: {
                name: "web-jsdom",
                environment: "jsdom" as const,
                pool: "threads" as const,
                setupFiles: ["./src/test/setup.ts"],
                include: jsdomTestFiles,
              },
            },
          ]
        : []),
    ],
  },
});
