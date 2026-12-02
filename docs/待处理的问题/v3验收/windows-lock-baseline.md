# Windows 的 CRLF 检出让未修改的 32 个锁文件全部报错

工程验证 · 工程阻断 · **已复现，未修复**（2026-12-02）

32/32 个 Git blob 符合清单，CRLF 工作区原字节匹配 0/32，转 LF 后匹配 32/32；独立 LF 检出的正式锁门禁通过。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)。

1. 在同一 Git 提交分别使用 CRLF 与 LF 工作树运行 npm run gate:lock，不修改任何受保护文件。把两者与 Git blob 对应的 SHA-256 清单比对。
2. 同一 SHA 两份干净工作树，一份按 CRLF、一份按 LF 检出。直接对 Git blob 和各工作树的文件运行清单校验，不要修改共享检出的行尾。

**对照：** 同一批 blob 的 32 个哈希都正确；干净 LF 工作树的正式 gate:lock 通过。未在 Linux 实机复测。

## 通过标准

- [ ] 项目支持的 Windows 新检出及 Linux 检出无需开发者手工改 32 个文件，均可在未修改时通过 gate:lock。
- [ ] 在一次性测试副本中任意改变受保护文件的实质内容仍会被拒；不重生成基线、不忽略整类文件、不放宽受保护范围。
- [ ] 给出明确的行尾策略及已有工作树的安全验证方式，不要求用户在有未提交更改的工作树里强制覆盖文件。

## 证据边界与代码定位

观测环境为 Windows；Linux CI 的实际结果不在本次观测范围内。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/check-locked-manifest.mjs:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/check-locked-manifest.mjs#L1)
- [`LOCKED_MANIFEST.sha256:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/LOCKED_MANIFEST.sha256#L1)
