package main

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path"
	"regexp"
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

// ============================================================================
// Gate 5: [INK-REDLINES]（19 个手写祖先容器 + --paper-surface 坐标与纸色锁）
// ============================================================================

var inkAncestorFiles = []string{
	"apps/web/src/features/ink/PaperPresentation.tsx",
	"apps/web/src/components/shell/UnifiedAppShell.tsx",
	"apps/web/src/components/patterns/PageShellContainer.tsx",
	"apps/web/src/components/shell/SplitWorkbench.tsx",
	"apps/web/src/components/patterns/SectionCard.tsx",
	"apps/web/src/components/patterns/FocusCabinHeader.tsx",
	"apps/web/src/components/patterns/AttemptStickyActionBar.tsx",
	"apps/web/src/components/patterns/QuestionPillStrip.tsx",
	"apps/web/src/kernel/KernelAttemptHost.tsx",
	"apps/web/src/kernel/KernelRunPage.tsx",
	"apps/web/src/kernel/KernelAssignmentPage.tsx",
	"apps/web/src/kernel/KernelMigratedPages.tsx",
	"apps/web/src/kernel/KernelStudentAttemptPage.tsx",
	"apps/web/src/kernel/KernelAttemptWorkspace.tsx",
	"apps/web/src/kernel/KernelMaterialSplitSection.tsx",
	"apps/web/src/kernel/KernelQuestionNodeCard.tsx",
	"apps/web/src/kernel/BlockHost.tsx",
	"apps/web/src/kernel/ToolMountHost.tsx",
	"apps/web/src/kernel/KernelTeacherGradingWorkspace.tsx",
}

var (
	jsxChildrenRe     = regexp.MustCompile(`\{\s*children\s*\}`)
	inlineStylePropRe = regexp.MustCompile(`\b(transform|filter|backdropFilter|WebkitBackdropFilter|contain)\s*:\s*([^,}\n]+)`)
	quotedStylePropRe = regexp.MustCompile(`['"](transform|filter|backdrop-filter|-webkit-backdrop-filter|contain)['"]\s*:\s*([^,}\n]+)`)
	domStyleAssignRe  = regexp.MustCompile(`\.style\s*\.\s*(transform|filter|backdropFilter|WebkitBackdropFilter|contain)\s*=`)
	cssBlockRe        = regexp.MustCompile(`(?s)([^{}]+)\{([^{}]*)\}`)
	paperSurfaceDecl  = regexp.MustCompile(`--paper-surface\s*:\s*([^;}\n]+)`)
)

type jsxElemSpan struct {
	tagName     string
	openStart   int
	closeEnd    int
	hasChildren bool
}

func isIdentByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_' || b == '$'
}

func isIdentStartByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_' || b == '$'
}

func maskNonAncestorJsxSubtrees(clean string) string {
	childrenLocs := jsxChildrenRe.FindAllStringIndex(clean, -1)
	if len(childrenLocs) == 0 {
		return clean
	}
	containsChildren := func(start, end int) bool {
		for _, loc := range childrenLocs {
			if loc[0] >= start && loc[1] <= end {
				return true
			}
		}
		return false
	}

	type stackEntry struct {
		tagName   string
		openStart int
	}
	var stack []stackEntry
	var nonAncestorSpans []jsxElemSpan

	n := len(clean)
	i := 0
	for i < n {
		c := clean[i]
		if c == '"' || c == '\'' || c == '`' {
			q := c
			i++
			for i < n {
				if clean[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if clean[i] == q {
					i++
					break
				}
				i++
			}
			continue
		}

		if c == '<' && i+2 < n && clean[i+1] == '/' && isIdentStartByte(clean[i+2]) {
			j := i + 2
			for j < n && (isIdentByte(clean[j]) || clean[j] == '.' || clean[j] == '-') {
				j++
			}
			tagName := clean[i+2 : j]
			for j < n && (clean[j] == ' ' || clean[j] == '\t' || clean[j] == '\n' || clean[j] == '\r') {
				j++
			}
			if j < n && clean[j] == '>' {
				closeEnd := j + 1
				matchIdx := -1
				for k := len(stack) - 1; k >= 0; k-- {
					if stack[k].tagName == tagName {
						matchIdx = k
						break
					}
				}
				if matchIdx >= 0 {
					entry := stack[matchIdx]
					stack = stack[:matchIdx]
					if !containsChildren(entry.openStart, closeEnd) {
						nonAncestorSpans = append(nonAncestorSpans, jsxElemSpan{
							tagName:     tagName,
							openStart:   entry.openStart,
							closeEnd:    closeEnd,
							hasChildren: false,
						})
					}
				}
				i = closeEnd
				continue
			}
		}

		if c == '<' && i+1 < n && isIdentStartByte(clean[i+1]) && (i == 0 || !isIdentByte(clean[i-1])) {
			j := i + 1
			for j < n && (isIdentByte(clean[j]) || clean[j] == '.' || clean[j] == '-') {
				j++
			}
			tagName := clean[i+1 : j]
			braceDepth := 0
			aborted := false
			k := j
			for k < n {
				ch := clean[k]
				if ch == '"' || ch == '\'' || ch == '`' {
					q := ch
					k++
					for k < n {
						if clean[k] == '\\' && k+1 < n {
							k += 2
							continue
						}
						if clean[k] == q {
							k++
							break
						}
						k++
					}
					continue
				}
				if ch == '{' {
					braceDepth++
					k++
					continue
				}
				if ch == '}' {
					if braceDepth > 0 {
						braceDepth--
						k++
						continue
					}
					aborted = true
					break
				}
				if braceDepth == 0 && ch == ';' {
					aborted = true
					break
				}
				if braceDepth == 0 && ch == '>' {
					p := k - 1
					for p > i && (clean[p] == ' ' || clean[p] == '\t' || clean[p] == '\n' || clean[p] == '\r') {
						p--
					}
					selfClosing := clean[p] == '/'
					closePos := k + 1
					if selfClosing {
						nonAncestorSpans = append(nonAncestorSpans, jsxElemSpan{
							tagName:     tagName,
							openStart:   i,
							closeEnd:    closePos,
							hasChildren: false,
						})
					} else {
						stack = append(stack, stackEntry{tagName: tagName, openStart: i})
					}
					i = closePos
					k = -1
					break
				}
				k++
			}
			if !aborted && k == -1 {
				continue
			}
		}
		i++
	}

	if len(nonAncestorSpans) == 0 {
		return clean
	}
	buf := []byte(clean)
	for _, sp := range nonAncestorSpans {
		for idx := sp.openStart; idx < sp.closeEnd && idx < len(buf); idx++ {
			if buf[idx] != '\n' {
				buf[idx] = ' '
			}
		}
	}
	return string(buf)
}

func classifyForbiddenTailwindToken(rawToken string) string {
	if rawToken == "" {
		return ""
	}
	tok := rawToken
	for {
		bracketDepth := 0
		colonIdx := -1
		for i := 0; i < len(tok); i++ {
			if tok[i] == '[' {
				bracketDepth++
			} else if tok[i] == ']' && bracketDepth > 0 {
				bracketDepth--
			} else if tok[i] == ':' && bracketDepth == 0 {
				colonIdx = i
				break
			}
		}
		if colonIdx < 0 {
			break
		}
		tok = tok[colonIdx+1:]
	}
	tok = strings.TrimPrefix(tok, "!")
	core := strings.TrimPrefix(tok, "-")
	if core == "" || strings.HasPrefix(core, "overscroll-") {
		return ""
	}

	if strings.HasPrefix(core, "[") && strings.HasSuffix(core, "]") {
		inner := strings.ToLower(core[1 : len(core)-1])
		if colon := strings.IndexByte(inner, ':'); colon > 0 {
			prop := strings.TrimSpace(inner[:colon])
			val := strings.TrimSpace(inner[colon+1:])
			if val == "none" {
				return ""
			}
			switch prop {
			case "transform", "translate", "scale", "rotate", "filter", "backdrop-filter", "-webkit-backdrop-filter", "contain", "perspective":
				return prop
			case "will-change":
				if strings.Contains(val, "transform") || strings.Contains(val, "filter") || strings.Contains(val, "contain") {
					return "will-change"
				}
			}
		}
		return ""
	}

	if core == "transform" || core == "transform-gpu" || core == "transform-cpu" ||
		(strings.HasPrefix(core, "translate-") && core != "translate-none") ||
		(strings.HasPrefix(core, "scale-") && core != "scale-none") ||
		(strings.HasPrefix(core, "rotate-") && core != "rotate-none") ||
		strings.HasPrefix(core, "skew-") ||
		core == "will-change-transform" {
		return "transform"
	}

	if core == "backdrop-filter" || core == "backdrop-blur" ||
		(strings.HasPrefix(core, "backdrop-blur-") && core != "backdrop-blur-none") ||
		strings.HasPrefix(core, "backdrop-brightness-") ||
		strings.HasPrefix(core, "backdrop-contrast-") ||
		strings.HasPrefix(core, "backdrop-grayscale") ||
		strings.HasPrefix(core, "backdrop-hue-rotate-") ||
		strings.HasPrefix(core, "backdrop-invert") ||
		strings.HasPrefix(core, "backdrop-opacity-") ||
		strings.HasPrefix(core, "backdrop-saturate-") ||
		strings.HasPrefix(core, "backdrop-sepia") {
		if core == "backdrop-filter-none" {
			return ""
		}
		return "backdrop-filter"
	}

	if core == "filter" || core == "blur" || (strings.HasPrefix(core, "blur-") && core != "blur-none") ||
		strings.HasPrefix(core, "brightness-") ||
		strings.HasPrefix(core, "contrast-") ||
		core == "drop-shadow" || (strings.HasPrefix(core, "drop-shadow-") && core != "drop-shadow-none") ||
		core == "grayscale" || strings.HasPrefix(core, "grayscale-") ||
		strings.HasPrefix(core, "hue-rotate-") ||
		core == "invert" || strings.HasPrefix(core, "invert-") ||
		strings.HasPrefix(core, "saturate-") ||
		core == "sepia" || strings.HasPrefix(core, "sepia-") {
		if core == "filter-none" {
			return ""
		}
		return "filter"
	}

	if core == "contain" ||
		core == "contain-layout" ||
		core == "contain-paint" ||
		core == "contain-strict" ||
		core == "contain-content" ||
		core == "contain-size" ||
		core == "contain-inline-size" ||
		strings.HasPrefix(core, "contain-[") {
		return "contain"
	}

	return ""
}

func scanAncestorTsx(rec *FileRecord) []string {
	masked := maskNonAncestorJsxSubtrees(rec.Clean)
	lines := strings.Split(masked, "\n")
	var violations []string

	for idx, line := range lines {
		lineNo := idx + 1
		i := 0
		n := len(line)
		var codeOutsideStrings strings.Builder
		for i < n {
			c := line[i]
			if c == '"' || c == '\'' || c == '`' {
				q := c
				start := i + 1
				i++
				for i < n {
					if line[i] == '\\' && i+1 < n {
						i += 2
						continue
					}
					if line[i] == q {
						break
					}
					i++
				}
				lit := line[start:i]
				if i < n {
					i++
				}
				for _, tok := range strings.Fields(lit) {
					if kind := classifyForbiddenTailwindToken(tok); kind != "" {
						violations = append(violations, fmt.Sprintf(
							"%s:%d [INK_ANCESTOR_COORDINATE_TRAP] Forbidden %s class %q on PaperPresentation ancestor chain.",
							rec.RelPath, lineNo, kind, tok,
						))
					}
				}
				codeOutsideStrings.WriteByte(' ')
				continue
			}
			codeOutsideStrings.WriteByte(c)
			i++
		}

		nonStr := codeOutsideStrings.String()
		if strings.Contains(nonStr, ":") {
			for _, m := range inlineStylePropRe.FindAllStringSubmatch(nonStr, -1) {
				val := strings.Trim(strings.TrimSpace(m[2]), `"'`)
				if !strings.EqualFold(val, "none") {
					violations = append(violations, fmt.Sprintf(
						"%s:%d [INK_ANCESTOR_COORDINATE_TRAP] Forbidden inline style property %q on PaperPresentation ancestor chain.",
						rec.RelPath, lineNo, m[1],
					))
				}
			}
			for _, m := range quotedStylePropRe.FindAllStringSubmatch(line, -1) {
				val := strings.Trim(strings.TrimSpace(m[2]), `"'`)
				if !strings.EqualFold(val, "none") {
					violations = append(violations, fmt.Sprintf(
						"%s:%d [INK_ANCESTOR_COORDINATE_TRAP] Forbidden style property %q on PaperPresentation ancestor chain.",
						rec.RelPath, lineNo, m[1],
					))
				}
			}
		}
		if strings.Contains(nonStr, ".style") {
			if m := domStyleAssignRe.FindStringSubmatch(nonStr); len(m) == 2 {
				violations = append(violations, fmt.Sprintf(
					"%s:%d [INK_ANCESTOR_COORDINATE_TRAP] Forbidden imperative .style.%s mutation on PaperPresentation ancestor chain.",
					rec.RelPath, lineNo, m[1],
				))
			}
		}
	}
	return violations
}

func isHighLuminancePaperHex(val string) bool {
	v := strings.ToLower(strings.TrimSpace(val))
	if !strings.HasPrefix(v, "#") {
		return false
	}
	hexPart := v[1:]
	if len(hexPart) == 3 {
		hexPart = string([]byte{hexPart[0], hexPart[0], hexPart[1], hexPart[1], hexPart[2], hexPart[2]})
	}
	if len(hexPart) != 6 {
		return false
	}
	parseByte := func(s string) (int, bool) {
		var res int
		for i := 0; i < 2; i++ {
			c := s[i]
			var d int
			switch {
			case c >= '0' && c <= '9':
				d = int(c - '0')
			case c >= 'a' && c <= 'f':
				d = int(c-'a') + 10
			default:
				return 0, false
			}
			res = res*16 + d
		}
		return res, true
	}
	r, ok1 := parseByte(hexPart[0:2])
	g, ok2 := parseByte(hexPart[2:4])
	b, ok3 := parseByte(hexPart[4:6])
	return ok1 && ok2 && ok3 && r >= 0xE0 && g >= 0xE0 && b >= 0xE0
}

func stripCssComments(css string) string {
	var out strings.Builder
	out.Grow(len(css))
	i := 0
	for i < len(css) {
		if css[i] == '/' && i+1 < len(css) && css[i+1] == '*' {
			i += 2
			for i < len(css) {
				if css[i] == '*' && i+1 < len(css) && css[i+1] == '/' {
					i += 2
					break
				}
				if css[i] == '\n' {
					out.WriteByte('\n')
				}
				i++
			}
			continue
		}
		out.WriteByte(css[i])
		i++
	}
	return out.String()
}

func runInkRedlinesGate(snap *RepoSnapshot) GateResult {
	var violations []string
	checkedContainers := 0

	for _, rel := range inkAncestorFiles {
		rec, ok := snap.ByRel[rel]
		if !ok {
			if snap.HasWebApp {
				violations = append(violations, fmt.Sprintf("%s:1 [INK_MISSING_CONTAINER] Required handwriting ancestor container is missing.", rel))
			}
			continue
		}
		checkedContainers++
		violations = append(violations, scanAncestorTsx(rec)...)
	}

	var styleFiles []*FileRecord
	for rel, rec := range snap.ByRel {
		if strings.HasPrefix(rel, "apps/web/src/styles/") && strings.HasSuffix(rel, ".css") {
			styleFiles = append(styleFiles, rec)
		}
	}
	sort.Slice(styleFiles, func(i, j int) bool { return styleFiles[i].RelPath < styleFiles[j].RelPath })

	if len(styleFiles) == 0 && snap.HasWebApp {
		violations = append(violations, "apps/web/src/styles/themes.css:1 [INK_PAPER_SURFACE] Missing styles directory or themes.css defining --paper-surface: #F1EFE9.")
	} else if len(styleFiles) > 0 {
		foundDarkPaperSurface := false
		for _, sf := range styleFiles {
			cleanCss := stripCssComments(sf.Text)
			for _, m := range cssBlockRe.FindAllStringSubmatch(cleanCss, -1) {
				sel := strings.TrimSpace(m[1])
				body := m[2]
				isDarkSel := strings.Contains(sel, ".dark") ||
					strings.Contains(sel, `data-theme="dark"`) ||
					strings.Contains(sel, `data-theme='dark'`)
				for _, dm := range paperSurfaceDecl.FindAllStringSubmatch(body, -1) {
					val := strings.TrimSpace(dm[1])
					if isDarkSel {
						foundDarkPaperSurface = true
						if !strings.EqualFold(val, "#f1efe9") {
							violations = append(violations, fmt.Sprintf(
								"%s [INK_PAPER_SURFACE] Dark theme --paper-surface must remain #F1EFE9, got %q.",
								sf.RelPath, val,
							))
						}
					} else if !isHighLuminancePaperHex(val) {
						violations = append(violations, fmt.Sprintf(
							"%s [INK_PAPER_SURFACE] Light/paper theme --paper-surface must remain a light paper hex color, got %q.",
							sf.RelPath, val,
						))
					}
				}
			}
		}
		if !foundDarkPaperSurface {
			violations = append(violations, "apps/web/src/styles/themes.css [INK_PAPER_SURFACE] Dark theme (.dark / [data-theme=\"dark\"]) must explicitly lock --paper-surface: #F1EFE9.")
		}
	}

	if len(violations) > 0 {
		var b strings.Builder
		b.WriteString("INK REDLINES GATE FAILED:\n")
		for i, v := range violations {
			if i > 0 {
				b.WriteByte('\n')
			}
			b.WriteString("  - ")
			b.WriteString(v)
		}
		return GateResult{Stderr: []string{b.String()}, Failed: true}
	}

	if checkedContainers > 0 || len(styleFiles) > 0 {
		return GateResult{
			Stdout: []string{fmt.Sprintf(
				"INK REDLINES GATE PASSED (%d ancestor containers coordinate-clean, --paper-surface #F1EFE9 verified).",
				checkedContainers,
			)},
		}
	}
	return GateResult{}
}
