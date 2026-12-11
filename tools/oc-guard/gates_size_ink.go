package main

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path"
	"sort"
	"strings"
	"sync"
)

// ============================================================================
// Gate 4: [FILE-SIZE] (file-size-guard.mjs)
// ============================================================================

const (
	softLimit    = 500
	hardLimit    = 1000
	baselineFile = "scripts/file-size-baseline.json"
)

var (
	cohesionAdvisoryGuidance = []string{
		"请结合刚写完的代码结构自行判断【保持单文件内聚】还是【按职责边界剥离】：",
		"  1. 应保持不拆（直接收口或继续写）：若文件围绕单一连贯职责（完整单步表单、单题型视图、单状态机闭环），对外仅 1–3 个窄入口，且拆开会导致跨文件透传 ≥5 个参数/Props 或改一处需两份文件并排对照（Co-change），请保持单文件内聚，辅助小函数留作同文件私有函数。",
		"  2. 应按职责剥离：仅当文件混杂了正交职责（纯计算/Zod 校验 + 重型独立子视图 + 外部 IO 适配），且拆出后子模块入口窄（1–3 个导出）、零 index.ts 桶文件、修改半径互不牵连时才拆分；严禁拆出 <50 行的单函数碎文件。",
	}
	hardLimitSplitGuidance = "超过 1000 行硬上限必须按正交职责整块剥离（纯领域计算/校验、外部 IO 适配或自包含重子视图，目标 150–500 行/模块）；严禁按行数腰斩、严禁制造大参数袋透传层、严禁拆出 <50 行碎文件或新建 index.ts 桶文件。"
)

func isCountedSourcePath(rel string) bool {
	ext := path.Ext(rel)
	switch ext {
	case ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs":
	default:
		return false
	}
	if strings.HasSuffix(rel, ".d.ts") {
		return false
	}
	stem := rel[:len(rel)-len(ext)]
	if strings.HasSuffix(stem, ".test") || strings.HasSuffix(stem, ".spec") ||
		strings.HasSuffix(stem, ".gen") || strings.HasSuffix(stem, ".generated") {
		return false
	}
	if strings.HasPrefix(rel, "e2e/") ||
		strings.HasPrefix(rel, "test-support/") ||
		strings.HasPrefix(rel, "apps/server/src/db/migrations/") ||
		strings.HasPrefix(rel, ".codex/skills/") ||
		strings.HasPrefix(rel, ".zcode/skills/") {
	return false
	}
	parts := strings.Split(rel, "/")
	if len(parts) > 1 {
		switch parts[0] {
		case "docs", "plans", "reports", "samples", "dsl-kit":
			return false
		}
		for _, seg := range parts[:len(parts)-1] {
			switch seg {
			case "test", "tests", "__tests__", "fixtures", "__fixtures__", "__mocks__", "__snapshots__", "generated":
				return false
			}
		}
	}
	return true
}

func tryGitText(root string, args ...string) (string, bool) {
	fullArgs := make([]string, 0, len(args)+1)
	fullArgs = append(fullArgs, "--no-optional-locks")
	fullArgs = append(fullArgs, args...)
	cmd := exec.Command("git", fullArgs...)
	cmd.Dir = root
	cmd.Env = append(os.Environ(), "GIT_OPTIONAL_LOCKS=0")
	out, err := cmd.Output()
	if err != nil {
		return "", false
	}
	return string(out), true
}

func splitNullOrNewline(s string) []string {
	var out []string
	start := 0
	for i := 0; i < len(s); i++ {
		if s[i] == 0 || s[i] == '\n' || s[i] == '\r' {
			if i > start {
				out = append(out, s[start:i])
			}
			start = i + 1
		}
	}
	if start < len(s) {
		out = append(out, s[start:])
	}
	return out
}

type gitFileSizeContext struct {
	usedGit         bool
	gitSourcePaths  []string
	baseRef         string
	allPathsChanged bool
	changedPaths    map[string]bool
}

func collectGitFileSizeContext(root string) gitFileSizeContext {
	var ctx gitFileSizeContext
	var lsOut, diffHeadOut string
	var lsOk, diffHeadOk bool
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		lsOut, lsOk = tryGitText(root, "ls-files", "-z", "-t", "--cached", "--others", "--exclude-standard")
	}()
	go func() {
		defer wg.Done()
		diffHeadOut, diffHeadOk = tryGitText(root, "diff", "--name-only", "-z", "--diff-filter=ACMR", "HEAD", "--")
	}()
	wg.Wait()

	if !lsOk {
		return ctx
	}
	ctx.usedGit = true

	seen := make(map[string]bool)
	var untracked []string
	for _, entry := range strings.Split(lsOut, "\x00") {
		if len(entry) <= 2 || entry[1] != ' ' {
			continue
		}
		tag := entry[0]
		rel := entry[2:]
		if isCountedSourcePath(rel) {
			if !seen[rel] {
				seen[rel] = true
				ctx.gitSourcePaths = append(ctx.gitSourcePaths, rel)
			}
			if tag == '?' {
				untracked = append(untracked, rel)
			}
		}
	}
	sort.Strings(ctx.gitSourcePaths)

	if !diffHeadOk {
		ctx.allPathsChanged = true
		return ctx
	}

	working := make(map[string]bool)
	for _, u := range untracked {
		working[u] = true
	}
	for _, p := range splitNullOrNewline(diffHeadOut) {
		if isCountedSourcePath(p) {
			working[p] = true
		}
	}
	if len(working) > 0 {
		ctx.baseRef = "HEAD"
		ctx.changedPaths = working
		return ctx
	}

	diffLastOut, diffLastOk := tryGitText(
		root, "diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--diff-filter=ACMR", "HEAD~1", "HEAD", "--",
	)
	if !diffLastOk {
		ctx.allPathsChanged = true
		return ctx
	}
	lastSet := make(map[string]bool)
	for _, p := range splitNullOrNewline(diffLastOut) {
		if isCountedSourcePath(p) {
			lastSet[p] = true
		}
	}
	ctx.baseRef = "HEAD~1"
	ctx.changedPaths = lastSet
	return ctx
}

func previousLinesAtRef(root, baseRef, relPath string) int {
	if baseRef == "" {
		return 0
	}
	txt, ok := tryGitText(root, "show", baseRef+":"+relPath)
	if !ok {
		return 0
	}
	return countPhysicalLines([]byte(txt))
}

func readFileSizeBaseline(snap *RepoSnapshot) (map[string]int, []string, error) {
	rec, ok := snap.ByRel[baselineFile]
	if !ok {
		if snap.IsFullRepo {
			return nil, nil, fmt.Errorf("missing %s", baselineFile)
		}
		return map[string]int{}, nil, nil
	}

	var raw map[string]interface{}
	dec := json.NewDecoder(strings.NewReader(rec.Text))
	dec.UseNumber()
	if err := dec.Decode(&raw); err != nil || raw == nil {
		return nil, nil, fmt.Errorf("%s must map source paths to line counts", baselineFile)
	}

	out := make(map[string]int, len(raw))
	var keys []string
	for k, v := range raw {
		num, ok := v.(json.Number)
		if !ok {
			return nil, nil, fmt.Errorf("Invalid size baseline for %s", k)
		}
		f, err := num.Float64()
		if err != nil || math.Trunc(f) != f || f <= float64(hardLimit) || f > 9007199254740991 {
			return nil, nil, fmt.Errorf("Invalid size baseline for %s", k)
		}
		out[k] = int(f)
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return out, keys, nil
}

func runFileSizeGate(snap *RepoSnapshot) GateResult {
	baseline, baselineKeys, err := readFileSizeBaseline(snap)
	if err != nil {
		return GateResult{Stderr: []string{err.Error()}, Failed: true}
	}

	gitCtx := snap.GitCtx
	var candidatePaths []string
	if gitCtx.usedGit && !snap.FastHook {
		candidatePaths = gitCtx.gitSourcePaths
	} else {
		for _, rec := range snap.CodeFiles {
			if isCountedSourcePath(rec.RelPath) {
				candidatePaths = append(candidatePaths, rec.RelPath)
			}
		}
		sort.Strings(candidatePaths)
	}

	type advisoryItem struct {
		path  string
		lines int
	}
	checked := 0
	aboveSoft := 0
	oversized := make(map[string]int)
	var oversizedOrder []string
	var touchedAdvisory []advisoryItem

	for _, rel := range candidatePaths {
		rec, exists := snap.ByRel[rel]
		if !exists {
			raw, rErr := os.ReadFile(path.Join(snap.Root, rel))
			if rErr != nil {
				continue
			}
			txt := string(raw)
			if hasGeneratedMarkFirst5(txt) {
				continue
			}
			rec = &FileRecord{RelPath: rel, Lines: countPhysicalLines(raw)}
		} else if rec.GeneratedHeader {
			continue
		}
		checked++
		if rec.Lines <= softLimit {
			continue
		}
		aboveSoft++
		if rec.Lines > hardLimit {
			oversized[rel] = rec.Lines
			oversizedOrder = append(oversizedOrder, rel)
			continue
		}
		if gitCtx.usedGit && !snap.FastHook {
			_, inBase := baseline[rel]
			if !inBase && (gitCtx.allPathsChanged || gitCtx.changedPaths[rel]) {
				if rec.Lines > previousLinesAtRef(snap.Root, gitCtx.baseRef, rel) {
					touchedAdvisory = append(touchedAdvisory, advisoryItem{path: rel, lines: rec.Lines})
				}
			}
		}
	}

	var stdoutLines []string
	stdoutLines = append(stdoutLines, fmt.Sprintf(
		"File size: %d source files, %d above %d lines (advisory), %d above %d.",
		checked, aboveSoft, softLimit, len(oversized), hardLimit,
	))

	if len(touchedAdvisory) > 0 {
		var block []string
		block = append(block, fmt.Sprintf(
			"[Cohesion Self-Check] 以下本轮新建或净增长文件处于 %d–%d 行自检观察区（门禁放行，不强制拆分）：",
			softLimit, hardLimit,
		))
		for _, item := range touchedAdvisory {
			block = append(block, fmt.Sprintf("  - %s (%d lines)", item.path, item.lines))
		}
		block = append(block, cohesionAdvisoryGuidance...)
		stdoutLines = append(stdoutLines, strings.Join(block, "\n"))
	}

	var errors []string
	for _, p := range oversizedOrder {
		lines := oversized[p]
		capVal, hasCap := baseline[p]
		if !hasCap {
			capVal = hardLimit
		}
		if lines > capVal {
			errors = append(errors, fmt.Sprintf("%s has %d lines (limit %d). %s", p, lines, capVal, hardLimitSplitGuidance))
		}
		if lines < capVal {
			errors = append(errors, fmt.Sprintf("%s: reduce baseline from %d to %d.", p, capVal, lines))
		}
	}
	for _, p := range baselineKeys {
		if _, ok := oversized[p]; !ok {
			errors = append(errors, fmt.Sprintf("%s: remove obsolete entry from %s.", p, baselineFile))
		}
	}

	return GateResult{
		Stdout: stdoutLines,
		Stderr: errors,
		Failed: len(errors) > 0,
	}
}
