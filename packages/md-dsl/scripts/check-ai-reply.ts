import { readFileSync } from "node:fs";
import "./source-contract.ts";

const { checkAiReply } = await import("../src/ai-reply/check.ts");
const args = process.argv.slice(2);
const json = args.includes("--json");
const files = args.filter((arg) => arg !== "--json");

if (files.length !== 1 || files[0]?.startsWith("--")) {
  process.stderr.write("用法：node check-ai-reply.ts <文件> [--json]\n");
  process.exit(2);
}

const file = files[0];
if (file === undefined) process.exit(2);
let source: string;
try {
  source = readFileSync(file, "utf8");
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
} catch (error) {
  process.stderr.write(
    `无法读取文件 ${file}：${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(2);
}

const result = checkAiReply(source);
if (json) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} else {
  for (const issue of result.issues) {
    process.stdout.write(
      `${file}:${issue.line}:${issue.column}  ${issue.severity.toUpperCase()}  [${issue.code}] ${issue.message}\n`,
    );
  }
  const errors = result.issues.filter((issue) => issue.severity === "error").length;
  process.stdout.write(
    `共检查 1 个文件：${errors} error / ${result.issues.length - errors} warning\n`,
  );
}
process.exitCode = result.valid ? 0 : 1;
