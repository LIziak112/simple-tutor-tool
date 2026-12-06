import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Bundle source and all npm dependencies. Only Node builtins remain external,
// so copying dsl-kit does not depend on node_modules or workspace dist files.
await build({
  absWorkingDir: fileURLToPath(new URL("../../../", import.meta.url)),
  entryPoints: ["packages/md-dsl/scripts/tutor-lint-standalone.ts"],
  outfile: "dsl-kit/tutor-lint.mjs",
  alias: {
    "@tutor/contract": fileURLToPath(
      new URL("../../contract/src/index.ts", import.meta.url),
    ),
  },
  bundle: true,
  preserveSymlinks: true,
  platform: "node",
  format: "esm",
  // YAML's bundled CommonJS implementation requires Node's process builtin.
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  target: "node20",
  charset: "utf8",
  legalComments: "inline",
});
