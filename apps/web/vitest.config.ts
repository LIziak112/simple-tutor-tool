import { closeSync, globSync, openSync, readFileSync, readSync } from "node:fs";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";
// @ts-expect-error -- shared Node ESM harness (.mjs) consumed directly by root CLI scripts and Vite config
import { WEB_EXTERNAL_RERUN_GLOBS, resolveForceRerunTriggers } from "../../tests/harness/external-test-inputs.mjs";
import { resolveWorkspaceVitestAliases } from "../../tests/harness/workspace-vitest-aliases.mjs";

const webRoot = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const JSDOM_ENV_PRAGMA_RE = /@vitest-environment\s+jsdom\b/;
const NODE_ENV_PRAGMA_RE = /@vitest-environment\s+node\b/;
const ISOLATE_PRAGMA_RE = /@vitest-isolate\b/;
const MODULE_MOCK_RE = /\bvi\.(?:mock|doMock|hoisted|resetModules)\s*\(/;
const COMMENT_OR_STR_RE =
  /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g;
const headerBuffer = Buffer.allocUnsafe(512);

function readHeader512(absPath: string): string {
  const fd = openSync(absPath, "r");
  try {
    const bytesRead = readSync(fd, headerBuffer, 0, 512, 0);
    return headerBuffer.toString("utf8", 0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

function stripComments(source: string): string {
  return source.replace(COMMENT_OR_STR_RE, (match, str: string | undefined) =>
    str !== undefined ? str : " ",
  );
}

export interface WebTestClassification {
  nodeTestFiles: string[];
  jsdomSharedFiles: string[];
  jsdomIsolatedFiles: string[];
}

export function classifyWebTestFiles(rootDir: string = webRoot): WebTestClassification {
  const allFiles = globSync("src/**/*.{test,spec}.{ts,tsx}", {
    cwd: rootDir,
    exclude: (name) => name === "node_modules" || name === "dist" || name === ".vitest",
  })
    .map((entry) => entry.replaceAll("\\", "/"))
    .sort();

  const nodeTestFiles: string[] = [];
  const jsdomSharedFiles: string[] = [];
  const jsdomIsolatedFiles: string[] = [];

  for (const relFile of allFiles) {
    const absPath = resolve(rootDir, relFile);
    const head = readHeader512(absPath);
    if (!relFile.endsWith(".tsx")) {
      if (!JSDOM_ENV_PRAGMA_RE.test(head)) {
        nodeTestFiles.push(relFile);
        continue;
      }
    } else if (NODE_ENV_PRAGMA_RE.test(head)) {
      nodeTestFiles.push(relFile);
      continue;
    }

    const raw = readFileSync(absPath, "utf8");
    if (ISOLATE_PRAGMA_RE.test(head) || MODULE_MOCK_RE.test(stripComments(raw))) {
      jsdomIsolatedFiles.push(relFile);
    } else {
      jsdomSharedFiles.push(relFile);
    }
  }

  return { nodeTestFiles, jsdomSharedFiles, jsdomIsolatedFiles };
}

const { nodeTestFiles, jsdomSharedFiles, jsdomIsolatedFiles } = classifyWebTestFiles();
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
    alias: [
      { find: "@", replacement: fileURLToPath(new URL("./src", import.meta.url)) },
      { find: "@samples", replacement: fileURLToPath(new URL("../../samples", import.meta.url)) },
      ...resolveWorkspaceVitestAliases(repoRoot, { includeWebPackages: true }),
    ],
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
      ...(jsdomSharedFiles.length > 0
        ? [
            {
              extends: true as const,
              test: {
                name: "web-jsdom-shared",
                environment: "jsdom" as const,
                pool: "threads" as const,
                isolate: false,
                unstubGlobals: true,
                unstubEnvs: true,
                setupFiles: ["./src/test/setup.ts", "./src/test/setup-shared.ts"],
                include: jsdomSharedFiles,
              },
            },
          ]
        : []),
      ...(jsdomIsolatedFiles.length > 0
        ? [
            {
              extends: true as const,
              test: {
                name: "web-jsdom-isolated",
                environment: "jsdom" as const,
                pool: "threads" as const,
                isolate: true,
                setupFiles: ["./src/test/setup.ts"],
                include: jsdomIsolatedFiles,
              },
            },
          ]
        : []),
    ],
  },
});
