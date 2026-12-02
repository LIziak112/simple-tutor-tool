import { runTutorLint } from "../src/cli/run.ts";

runTutorLint(
  process.argv.slice(2),
  "用法：node tutor-lint.mjs <文件或目录> [...]",
);
