import "./source-contract.ts";

const { runTutorLint } = await import("../src/cli/run.ts");
runTutorLint(
  process.argv.slice(2),
  "用法：pnpm tutor-lint <文件或目录> [...]\n当前 npm 工作区：npm run tutor-lint --workspace @tutor/md-dsl -- <文件或目录>",
);
