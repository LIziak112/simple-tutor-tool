package main

import (
	"fmt"
	"path"
	"regexp"
	"sort"
	"strings"
	"sync"
)

type GateResult struct {
	Stdout []string
	Stderr []string
	Failed bool
}

// ============================================================================
// Gate 2: [PURITY] (check-purity.mjs)
// ============================================================================

var (
	forbiddenCoreBuiltins = map[string]bool{
		"fs": true, "path": true, "http": true, "https": true, "net": true, "tls": true,
		"dns": true, "dgram": true, "child_process": true, "worker_threads": true,
		"cluster": true, "os": true, "crypto": true, "stream": true, "zlib": true, "pg": true,
	}
	forbiddenWsCoreBuiltins = map[string]bool{
		"fs": true, "path": true, "http": true, "https": true, "net": true, "tls": true,
		"dns": true, "child_process": true, "os": true, "crypto": true, "stream": true, "idb-keyval": true,
	}
	forbiddenDomainTerms = []string{
		"simple-tutor-tool",
		"simple_tutor_tool",
		"student",
		"teacher",
		"proctor",
		"parent",
		"homework",
		"flashcard",
		"vocabulary",
		"multiple_choice",
		"fill_in_blank",
		"essay",
		"fsrs",
		"answer_key",
		"hidden_test_cases",
	}
	dateNowRe       = regexp.MustCompile(`\bDate\s*\.\s*now\s*\(`)
	newDateZeroRe   = regexp.MustCompile(`\bnew\s+Date\s*\(\s*\)`)
	mathRandomRe    = regexp.MustCompile(`\bMath\s*\.\s*random\s*\(`)
	outboxSeqRe     = regexp.MustCompile(`\b(outboxSeq|outbox_seq)\b`)
	domGlobalsRe    = regexp.MustCompile(`\b(window|document|localStorage|sessionStorage|indexedDB)\b`)
	fetchCallRe     = regexp.MustCompile(`\bfetch\s*\(`)
	pureIORe        = regexp.MustCompile(`\b(?:fetch|randomUUID|randomBytes)\s*\(|\b(?:db|workspace|authority)\s*\.\s*(?:prepare|exec|transaction)\s*\(`)
	lineFromRe      = regexp.MustCompile(`\bfrom\s+[\x27"\x60]([^\x27"\x60]+)[\x27"\x60]`)
	lineImportRe    = regexp.MustCompile(`\bimport\s+[\x27"\x60]([^\x27"\x60]+)[\x27"\x60]`)
	lineDynImportRe = regexp.MustCompile(`\bimport\s*\(\s*[\x27"\x60]([^\x27"\x60]+)[\x27"\x60]\s*\)`)
	lineRequireRe   = regexp.MustCompile(`\brequire\s*\(\s*[\x27"\x60]([^\x27"\x60]+)[\x27"\x60]\s*\)`)
)

func isForbiddenCoreImport(spec string) bool {
	if strings.HasPrefix(spec, "node:") || forbiddenCoreBuiltins[spec] || strings.Contains(spec, "kernel-runtime") {
		return true
	}
	return strings.Contains(strings.ToLower(spec), "sqlite")
}

func isForbiddenWsCoreImport(spec string) bool {
	if spec == "react" || strings.HasPrefix(spec, "react/") || strings.HasPrefix(spec, "react-dom") {
		return true
	}
	if strings.HasPrefix(spec, "node:") || forbiddenWsCoreBuiltins[spec] {
		return true
	}
	if strings.Contains(spec, "kernel-runtime") || strings.Contains(spec, "cognitive-core") || strings.Contains(spec, "ownclass-plugins") {
		return true
	}
	return strings.Contains(strings.ToLower(spec), "sqlite")
}

func isAsciiWordChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_'
}

func containsBoundedTerm(lowerLine, term string) bool {
	start := 0
	tLen := len(term)
	for start+tLen <= len(lowerLine) {
		idx := strings.Index(lowerLine[start:], term)
		if idx < 0 {
			return false
		}
		pos := start + idx
		end := pos + tLen
		leftOk := pos == 0 || !isAsciiWordChar(lowerLine[pos-1])
		rightOk := end == len(lowerLine) || !isAsciiWordChar(lowerLine[end])
		if leftOk && rightOk {
			return true
		}
		start = pos + 1
	}
	return false
}

func extractLineImports(line string) []string {
	if !strings.Contains(line, "'") && !strings.Contains(line, "\"") && !strings.Contains(line, "`") {
		return nil
	}
	hasFrom := strings.Contains(line, "from")
	hasImport := strings.Contains(line, "import")
	hasReq := strings.Contains(line, "require")
	if !hasFrom && !hasImport && !hasReq {
		return nil
	}
	var specs []string
	if hasFrom {
		for _, m := range lineFromRe.FindAllStringSubmatch(line, -1) {
			specs = append(specs, m[1])
		}
	}
	if hasImport {
		for _, m := range lineImportRe.FindAllStringSubmatch(line, -1) {
			specs = append(specs, m[1])
		}
		for _, m := range lineDynImportRe.FindAllStringSubmatch(line, -1) {
			specs = append(specs, m[1])
		}
	}
	if hasReq {
		for _, m := range lineRequireRe.FindAllStringSubmatch(line, -1) {
			specs = append(specs, m[1])
		}
	}
	return specs
}

func isTsOrTsx(rel string) bool {
	return strings.HasSuffix(rel, ".ts") || strings.HasSuffix(rel, ".tsx")
}

func runPurityGate(snap *RepoSnapshot) GateResult {
	var violations []string
	addV := func(rel string, line int, rule, detail string) {
		violations = append(violations, fmt.Sprintf("%s:%d [%s] %s", rel, line, rule, detail))
	}

	scanCommonClockRandom := func(rec *FileRecord, lines []string) {
		hasDate := strings.Contains(rec.Clean, "Date")
		hasMath := strings.Contains(rec.Clean, "Math")
		if !hasDate && !hasMath {
			return
		}
		for i, text := range lines {
			lineNo := i + 1
			if hasDate && strings.Contains(text, "Date") {
				if dateNowRe.MatchString(text) {
					addV(rec.RelPath, lineNo, "NO_BARE_CLOCK", "Bare Date.now() is forbidden; inject Clock instead.")
				}
				if newDateZeroRe.MatchString(text) {
					addV(rec.RelPath, lineNo, "NO_BARE_CLOCK", "Zero-arg new Date() is forbidden; inject Clock instead.")
				}
			}
			if hasMath && strings.Contains(text, "Math") && mathRandomRe.MatchString(text) {
				addV(rec.RelPath, lineNo, "NO_BARE_RANDOM", "Math.random() is forbidden; inject deterministic PRNG.")
			}
		}
	}

	for _, rec := range snap.CodeFiles {
		if !isTsOrTsx(rec.RelPath) {
			continue
		}
		if strings.HasPrefix(rec.RelPath, "packages/kernel-core/src/") {
			lines := strings.Split(rec.Clean, "\n")
			scanCommonClockRandom(rec, lines)
			hasOutbox := strings.Contains(rec.Clean, "outbox")
			for i, text := range lines {
				lineNo := i + 1
				for _, spec := range extractLineImports(text) {
					if isForbiddenCoreImport(spec) {
						addV(rec.RelPath, lineNo, "CORE_ZERO_IO", fmt.Sprintf("Forbidden import %q in Layer 0.", spec))
					}
				}
				if hasOutbox && strings.Contains(text, "outbox") && outboxSeqRe.MatchString(text) {
					addV(rec.RelPath, lineNo, "CORE_NO_OUTBOX_SEQ", "Global outboxSeq is forbidden in Layer 0; use runSeq.")
				}
				lower := strings.ToLower(text)
				for _, term := range forbiddenDomainTerms {
					if containsBoundedTerm(lower, term) {
						addV(rec.RelPath, lineNo, "DOMAIN_PURITY", fmt.Sprintf("Forbidden business/domain term %q found in Layer 0.", term))
					}
				}
			}
		}
	}

	for _, rec := range snap.CodeFiles {
		if !isTsOrTsx(rec.RelPath) {
			continue
		}
		if strings.HasPrefix(rec.RelPath, "packages/kernel-runtime/src/") {
			if strings.Contains(rec.Clean, "Date") || strings.Contains(rec.Clean, "Math") {
				scanCommonClockRandom(rec, strings.Split(rec.Clean, "\n"))
			}
		}
	}

	for _, rec := range snap.CodeFiles {
		if strings.HasPrefix(rec.RelPath, "packages/workspace-shell/src/core/") && !isTestOrFixturePath(rec.RelPath) {
			lines := strings.Split(rec.Clean, "\n")
			for i, text := range lines {
				lineNo := i + 1
				for _, spec := range extractLineImports(text) {
					if isForbiddenWsCoreImport(spec) {
						addV(rec.RelPath, lineNo, "PLANE3_L0_ZERO_DOM_IO", fmt.Sprintf("Forbidden import %q in Plane 3 Layer 0.", spec))
					}
				}
				if (strings.Contains(text, "window") || strings.Contains(text, "document") ||
					strings.Contains(text, "Storage") || strings.Contains(text, "indexedDB")) &&
					domGlobalsRe.MatchString(text) {
					addV(rec.RelPath, lineNo, "PLANE3_L0_ZERO_DOM_IO", "Browser DOM/Storage global is forbidden in Plane 3 Layer 0.")
				}
				if strings.Contains(text, "fetch") && fetchCallRe.MatchString(text) {
					addV(rec.RelPath, lineNo, "PLANE3_L0_ZERO_DOM_IO", "Network fetch() is forbidden in Plane 3 Layer 0.")
				}
			}
		}
	}

	scanPure := func(rec *FileRecord, src string) {
		lines := strings.Split(src, "\n")
		scanCommonClockRandom(rec, lines)
		for i, text := range lines {
			if pureIORe.MatchString(text) {
				addV(rec.RelPath, i+1, "CORE_ZERO_IO", "Fix: 纯函数只使用传入的数据，移出存储、网络和随机数调用。")
			}
			for _, spec := range extractLineImports(text) {
				if isForbiddenCoreImport(spec) {
					addV(rec.RelPath, i+1, "CORE_ZERO_IO", fmt.Sprintf("Forbidden import %q in v2.2 pure code.", spec))
				}
			}
		}
	}
	full := snapFileExistsGo(snap, ".git") || snapFileExistsGo(snap, "scripts/v22-guard.mjs")
	missing := func(rel, name string) {
		if full {
			addV(rel, 1, "EMPTY", "Fix: 补齐 v2.2 纯函数源码 "+name+"。")
		}
	}
	for _, dir := range []string{"packages/workspace-shell/src/core", "packages/ownclass-l0", "packages/grading/src"} {
		covered := false
		for _, rec := range snap.CodeFiles {
			if !strings.HasPrefix(rec.RelPath, dir+"/") || rec.HasDotSegment || isTestOrFixturePath(rec.RelPath) {
				continue
			}
			if strings.TrimSpace(rec.Clean) != "" && !isDeclarationPathGo(rec.RelPath) {
				covered = true
			}
			if dir != "packages/workspace-shell/src/core" {
				scanPure(rec, rec.Clean)
			}
		}
		if !covered {
			missing(dir, "")
		}
	}
	// 判分与仲裁和存储共用模块，只检查纯函数本身，保留源码行号。
	for _, part := range []struct {
		rel   string
		names []string
	}{
		{"packages/ownclass-l2/kernel.mjs", []string{"evaluateDeterministicSlot", "score"}},
		{"packages/ownclass-l3/flow.mjs", []string{"reduce"}},
		{"packages/ownclass-l3/run.mjs", nil}, {"packages/ownclass-l3/rollup.mjs", nil}, {"packages/ownclass-l4/classifier.mjs", nil},
	} {
		rec := snap.ByRel[part.rel]
		if rec == nil || strings.TrimSpace(rec.Clean) == "" {
			missing(part.rel, "")
			continue
		}
		if len(part.names) == 0 {
			scanPure(rec, rec.Clean)
			continue
		}
		tokens, _ := tokenizeTsGo(rec.Clean)
		for _, name := range part.names {
			found := false
			for i := 0; i+2 < len(tokens); i++ {
				if tokens[i].val != "function" || tokens[i+1].val != name {
					continue
				}
				span, ok := findFunctionBodySpanAfterParamsGo(tokens, i+2)
				if ok && span.end > span.start+1 {
					start := tokens[i].offset
					prefix := strings.Repeat("\n", strings.Count(rec.Clean[:start], "\n"))
					scanPure(rec, prefix+rec.Clean[start:tokens[span.end].offset+1])
					found = true
				}
			}
			if !found {
				missing(part.rel, name)
			}
		}
	}

	if len(violations) > 0 {
		var b strings.Builder
		b.WriteString("PURITY GATE FAILED:\n")
		for i, v := range violations {
			if i > 0 {
				b.WriteByte('\n')
			}
			b.WriteString("  - ")
			b.WriteString(v)
		}
		return GateResult{Stderr: []string{b.String()}, Failed: true}
	}
	return GateResult{
		Stdout: []string{"PURITY GATE PASSED (v2.2 契约、判分、仲裁、投影及工作区核心已检查)。"},
	}
}

// ============================================================================
// Gate 3: [DEPS] (Rules 1-14 + Hygiene Gates 16-22)
// ============================================================================

var (
	retiredWebGlueSegments     = []string{"features/attempt", "features/answering", "features/teacher-attempts"}
	forbiddenWebServerPackages = []string{
		"@learning-kernel/runtime",
		"@ownclass/plugins",
		"@ownclass/authority-store",
		"@ownclass/annotation-store",
		"@ownclass/cognitive-core",
	}
	forbiddenWebResolvedPrefixes = []string{
		"apps/server",
		"packages/kernel-runtime",
		"packages/ownclass-plugins",
		"packages/authority-store",
		"packages/annotation-store",
		"packages/cognitive-core",
	}
	sharedContractPkgs = map[string]bool{
		"contract": true,
		"grading":  true,
		"md-dsl":   true,
	}
	allowedWebBarrels = map[string]bool{}
	codeExtensions    = []string{".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}
	jsSpecExtMap      = map[string][]string{
		".js":  {".ts", ".tsx", ".mts", ".cts"},
		".mjs": {".mts", ".ts"},
		".cjs": {".cts", ".ts"},
		".jsx": {".tsx", ".ts"},
	}
)

func isRuntimeGraphExcluded(rel string) bool {
	if strings.HasSuffix(rel, ".d.ts") || strings.HasSuffix(rel, ".d.mts") || strings.HasSuffix(rel, ".d.cts") {
		return true
	}
	ext := path.Ext(rel)
	if ext == "" {
		return false
	}
	stem := rel[:len(rel)-len(ext)]
	return strings.HasSuffix(stem, ".test") || strings.HasSuffix(stem, ".spec")
}

func resolveRelativeRelPath(fromRel, spec string) string {
	dir := path.Dir(fromRel)
	return path.Clean(path.Join(dir, spec))
}

func hasPrefixSegment(s, prefix string) bool {
	return s == prefix || strings.HasPrefix(s, prefix+"/")
}

func isRetiredWebGlueImport(fromRel, spec string) bool {
	for _, seg := range retiredWebGlueSegments {
		if spec == "@/"+seg ||
			strings.HasPrefix(spec, "@/"+seg+"/") ||
			strings.Contains(spec, "/"+seg+"/") ||
			strings.HasSuffix(spec, "/"+seg) {
			return true
		}
	}
	if !strings.HasPrefix(spec, ".") {
		return false
	}
	resolved := resolveRelativeRelPath(fromRel, spec)
	return hasPrefixSegment(resolved, "apps/web/src/features/attempt") ||
		hasPrefixSegment(resolved, "apps/web/src/features/answering") ||
		hasPrefixSegment(resolved, "apps/web/src/features/teacher-attempts")
}

func isForbiddenWebCrossPlaneImportGo(fromRel, spec string) bool {
	for _, pkg := range forbiddenWebServerPackages {
		if hasPrefixSegment(spec, pkg) {
			return true
		}
	}
	for _, prefix := range forbiddenWebResolvedPrefixes {
		if strings.Contains(spec, prefix) {
			return true
		}
	}
	if !strings.HasPrefix(spec, ".") {
		return false
	}
	resolved := resolveRelativeRelPath(fromRel, spec)
	for _, prefix := range forbiddenWebResolvedPrefixes {
		if hasPrefixSegment(resolved, prefix) {
			return true
		}
	}
	return false
}

func isForbiddenSharedContractImportGo(fromRel, spec string) bool {
	if strings.HasPrefix(spec, "@learning-kernel/") ||
		strings.HasPrefix(spec, "@ownclass/") ||
		strings.HasPrefix(spec, "apps/") ||
		strings.Contains(spec, "/apps/") {
		return true
	}
	if !strings.HasPrefix(spec, ".") {
		return false
	}
	resolved := resolveRelativeRelPath(fromRel, spec)
	if hasPrefixSegment(resolved, "apps") {
		return true
	}
	if strings.HasPrefix(resolved, "packages/") {
		parts := strings.Split(resolved, "/")
		if len(parts) >= 2 && parts[1] != "" && !sharedContractPkgs[parts[1]] {
			return true
		}
	}
	return false
}

func isUiUpperLayerImport(spec string) bool {
	for _, seg := range []string{"features", "pages", "kernel"} {
		if hasPrefixSegment(spec, "@/"+seg) ||
			hasPrefixSegment(spec, "src/"+seg) ||
			hasPrefixSegment(spec, "apps/web/src/"+seg) {
			return true
		}
	}
	return false
}

func isUiUpperLayerResolved(resolved string) bool {
	return hasPrefixSegment(resolved, "apps/web/src/features") ||
		hasPrefixSegment(resolved, "apps/web/src/pages") ||
		hasPrefixSegment(resolved, "apps/web/src/kernel")
}

func buildTargetCandidates(rawRel string) []string {
	ext := path.Ext(rawRel)
	if ext == "" {
		cands := make([]string, 0, len(codeExtensions)*2)
		for _, e := range codeExtensions {
			cands = append(cands, rawRel+e)
		}
		for _, e := range codeExtensions {
			cands = append(cands, rawRel+"/index"+e)
		}
		return cands
	}
	mapped, ok := jsSpecExtMap[ext]
	if !ok {
		return []string{rawRel}
	}
	stem := rawRel[:len(rawRel)-len(ext)]
	cands := make([]string, 0, len(mapped)+1)
	for _, e := range mapped {
		cands = append(cands, stem+e)
	}
	cands = append(cands, rawRel)
	return cands
}

func resolveLocalRuntimeTarget(fromRel, spec, srcRootRel string, fileSet map[string]bool) string {
	cleanSpec := spec
	if idx := strings.IndexAny(cleanSpec, "?#"); idx >= 0 {
		cleanSpec = cleanSpec[:idx]
	}
	var rawRel string
	if strings.HasPrefix(cleanSpec, ".") {
		rawRel = resolveRelativeRelPath(fromRel, cleanSpec)
	} else if srcRootRel == "apps/web/src" && strings.HasPrefix(cleanSpec, "@/") {
		rawRel = path.Clean("apps/web/src/" + cleanSpec[2:])
	} else {
		return ""
	}
	prefix := srcRootRel + "/"
	for _, cand := range buildTargetCandidates(rawRel) {
		if strings.HasPrefix(cand, prefix) && fileSet[cand] {
			return cand
		}
	}
	return ""
}

func findPathInScc(start, goal string, adj map[string][]string, allowed map[string]bool) []string {
	queue := [][]string{{start}}
	seen := map[string]bool{start: true}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		tail := cur[len(cur)-1]
		for _, next := range adj[tail] {
			if !allowed[next] {
				continue
			}
			if next == goal {
				res := make([]string, len(cur)+1)
				copy(res, cur)
				res[len(cur)] = goal
				return res
			}
			if !seen[next] {
				seen[next] = true
				nextPath := make([]string, len(cur)+1)
				copy(nextPath, cur)
				nextPath[len(cur)] = next
				queue = append(queue, nextPath)
			}
		}
	}
	return []string{start, goal}
}

func formatSccCycle(scc []string, adj map[string][]string) string {
	sorted := make([]string, len(scc))
	copy(sorted, scc)
	sort.Strings(sorted)
	start := sorted[0]
	if len(sorted) == 1 {
		return start + " -> " + start
	}
	allowed := make(map[string]bool, len(sorted))
	for _, f := range sorted {
		allowed[f] = true
	}
	p1 := findPathInScc(start, sorted[1], adj, allowed)
	chain := append([]string{start}, p1[1:]...)
	p2 := findPathInScc(chain[len(chain)-1], start, adj, allowed)
	full := append(chain, p2[1:]...)
	return strings.Join(full, " -> ")
}

func findCyclicSccs(files []string, adj map[string][]string) [][]string {
	index := 0
	indices := make(map[string]int, len(files))
	lowlink := make(map[string]int, len(files))
	onStack := make(map[string]bool, len(files))
	var stack []string
	var sccs [][]string

	var visit func(v string)
	visit = func(v string) {
		indices[v] = index
		lowlink[v] = index
		index++
		stack = append(stack, v)
		onStack[v] = true

		for _, w := range adj[v] {
			if _, visited := indices[w]; !visited {
				visit(w)
				if lowlink[w] < lowlink[v] {
					lowlink[v] = lowlink[w]
				}
			} else if onStack[w] {
				if indices[w] < lowlink[v] {
					lowlink[v] = indices[w]
				}
			}
		}

		if lowlink[v] == indices[v] {
			var scc []string
			for len(stack) > 0 {
				w := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				onStack[w] = false
				scc = append(scc, w)
				if w == v {
					break
				}
			}
			isCyclic := len(scc) > 1
			if len(scc) == 1 {
				for _, nxt := range adj[scc[0]] {
					if nxt == scc[0] {
						isCyclic = true
						break
					}
				}
			}
			if isCyclic {
				sccs = append(sccs, scc)
			}
		}
	}

	for _, f := range files {
		if _, visited := indices[f]; !visited {
			visit(f)
		}
	}
	return sccs
}

func isDocTokenDelimByte(b byte) bool {
	if b <= 0x20 || b >= 0x80 {
		return true
	}
	switch b {
	case ';', '(', ')', '"', '\'', '<', '>', '|', '&', '+', '=':
		return true
	}
	return false
}

func findSpecLineColGo(rec *FileRecord, spec string) (int, int) {
	src := stripCommentsPreserveColsGo(rec.Text)
	dqIdx := strings.Index(src, `"`+spec+`"`)
	sqIdx := strings.Index(src, `'`+spec+`'`)
	idx := -1
	if dqIdx >= 0 && sqIdx >= 0 {
		if dqIdx < sqIdx {
			idx = dqIdx + 1
		} else {
			idx = sqIdx + 1
		}
	} else if dqIdx >= 0 {
		idx = dqIdx + 1
	} else if sqIdx >= 0 {
		idx = sqIdx + 1
	}
	if idx < 0 {
		return 1, 1
	}
	return offsetToLineColGo(rec.Text, buildLineStartsGo(rec.Text), idx)
}

func runDepsGate(snap *RepoSnapshot) GateResult {
	var depsFiles []*FileRecord
	for _, rec := range snap.CodeFiles {
		if !rec.HasDotSegment {
			depsFiles = append(depsFiles, rec)
		}
	}

	var violations []string
	required := false
	for _, rel := range append(v22Layers, ".git", "scripts/v22-guard.mjs", "apps/server/v22", "apps/web/src/v22", "packages/authority-store/v22") {
		if snapFileExistsGo(snap, rel) {
			required = true
			break
		}
	}
	report, err := scanV22(snap.Root, required)
	if err != nil {
		violations = append(violations, fmt.Sprintf("[V22_SCAN] %v", err))
	}
	for _, issue := range report.Violations {
		violations = append(violations, fmt.Sprintf("%s:%d:%d [%s] %s %s. Fix: %s",
			issue.File, issue.Line, issue.Column, issue.Reason, issue.Kind, issue.Target, issue.Fix))
	}
	checkDir := func(relDir, fixHint string, fn func(relFile, spec string) string) {
		prefix := relDir + "/"
		for _, rec := range depsFiles {
			if !strings.HasPrefix(rec.RelPath, prefix) {
				continue
			}
			for _, spec := range rec.AllSpecs {
				if msg := fn(rec.RelPath, spec); msg != "" {
					line, col := findSpecLineColGo(rec, spec)
					violations = append(violations, fmt.Sprintf(
						"%s:%d:%d [DEPS_BOUNDARY] %s -> %q: %s. Fix: %s",
						rec.RelPath, line, col, rec.RelPath, spec, msg, fixHint,
					))
				}
			}
		}
	}

	checkDir("packages/kernel-core/src", "Keep pure contracts/policies in @learning-kernel/core and inject host behavior through SPI interfaces.", func(_ string, spec string) string {
		if strings.HasPrefix(spec, "@learning-kernel/runtime") ||
			strings.HasPrefix(spec, "@ownclass/") ||
			strings.HasPrefix(spec, "@tutor/") ||
			strings.Contains(spec, "apps/") {
			return "kernel-core must not depend on runtime, plugins, web-sdk, @tutor/*, or apps/*"
		}
		return ""
	})

	checkDir("packages/kernel-runtime/src", "Move OwnClass domain logic into packages/ownclass-plugins and register via Kernel SPI.", func(_ string, spec string) string {
		if strings.HasPrefix(spec, "@ownclass/") ||
			strings.HasPrefix(spec, "@tutor/") ||
			strings.Contains(spec, "apps/") {
			return "kernel-runtime must stay domain-neutral (no @ownclass/*, @tutor/*, or apps/*)"
		}
		return ""
	})

	checkDir("packages/ownclass-web-sdk/src", "Depend only on @learning-kernel/core or @tutor/contract shared types in ownclass-web-sdk.", func(_ string, spec string) string {
		if strings.HasPrefix(spec, "@learning-kernel/runtime") ||
			strings.HasPrefix(spec, "@ownclass/plugins") ||
			strings.Contains(spec, "apps/") {
			return "ownclass-web-sdk must not import server runtime, server plugins, or apps/*"
		}
		return ""
	})

	for _, sharedPkg := range []string{"contract", "grading", "md-dsl"} {
		checkDir("packages/"+sharedPkg+"/src", "Keep shared schemas, grading, and DSL pure in @tutor/{contract,grading,md-dsl} and consume them upward.", func(relFile, spec string) string {
			if isForbiddenSharedContractImportGo(relFile, spec) {
				return "shared domain contract layer (contract/grading/md-dsl) must not depend on @learning-kernel/*, @ownclass/*, or apps/*"
			}
			return ""
		})
	}

	for _, bucket := range []string{"drivers", "evaluators", "compilers", "presets"} {
		b := bucket
		checkDir("packages/ownclass-plugins/src/"+b, "Communicate across plugins via @learning-kernel/core contracts or wire them in registry.ts.", func(relFile, spec string) string {
			base := path.Base(relFile)
			crossBucket := strings.Contains(spec, "../drivers/") ||
				strings.Contains(spec, "../evaluators/") ||
				strings.Contains(spec, "../compilers/") ||
				strings.Contains(spec, "../presets/")
			if base != "registry.ts" && crossBucket {
				return "concrete plugins must not cross-import sibling plugin buckets directly"
			}
			isLocalPeer := strings.HasPrefix(spec, "./") &&
				!strings.HasSuffix(spec, "registry.js") &&
				!strings.HasSuffix(spec, "registry.ts")
			if isLocalPeer && base != "index.ts" && base != "registry.ts" {
				return fmt.Sprintf("sibling plugins in %s/ should not import each other directly (use kernel/registry SPI)", b)
			}
			return ""
		})
	}

	checkDir("apps/web/src", "经门户客户端访问服务，使用 v2.2 投影视图与共享契约。", func(relFile, spec string) string {
		if isRetiredWebGlueImport(relFile, spec) {
			return "apps/web/src must not depend on retired legacy attempt/answering/teacher-attempts glue"
		}
		if isForbiddenWebCrossPlaneImportGo(relFile, spec) {
			return "frontend apps/web/src must not import server runtime, plugins, or Plane 2 packages"
		}
		return ""
	})

	checkDir("packages/kits", "Pass domain data into kits via plain props/callbacks from workspace-shell or apps/web.", func(_ string, spec string) string {
		if strings.HasPrefix(spec, "@learning-kernel/") ||
			strings.HasPrefix(spec, "@ownclass/cognitive-core") ||
			strings.HasPrefix(spec, "@ownclass/plugins") ||
			strings.Contains(spec, "kernel-core") ||
			strings.Contains(spec, "kernel-runtime") ||
			strings.Contains(spec, "cognitive-core") ||
			strings.Contains(spec, "apps/") {
			return "packages/kits/* must stay pure UI primitives (forbidden dependency on kernel/cognitive/plugins/apps)"
		}
		return ""
	})

	checkDir("packages/workspace-shell/src/core", "Place React/DOM bindings under packages/workspace-shell/src/shell or apps/web/src/kernel.", func(_ string, spec string) string {
		isReact := spec == "react" || strings.HasPrefix(spec, "react/") || strings.HasPrefix(spec, "react-dom")
		if isReact ||
			strings.HasPrefix(spec, "@learning-kernel/runtime") ||
			strings.HasPrefix(spec, "@ownclass/plugins") ||
			strings.HasPrefix(spec, "@ownclass/cognitive-core") ||
			strings.Contains(spec, "apps/") {
			return "packages/workspace-shell/src/core must not depend on React, kernel-runtime, cognitive-core, plugins, or apps/*"
		}
		return ""
	})

	checkDir("packages/cognitive-core/src", "Route Plane 2 <-> Plane 1 calls strictly through Guard / AgentKernelBridge contracts.", func(_ string, spec string) string {
		if strings.HasPrefix(spec, "@learning-kernel/runtime") ||
			strings.Contains(spec, "kernel-runtime") ||
			strings.Contains(spec, "apps/") {
			return "packages/cognitive-core must interact with Plane 1 through Guard/AgentKernelBridge, never kernel-runtime internals"
		}
		return ""
	})

	for _, uiLayer := range []string{"apps/web/src/components/ui", "apps/web/src/components/patterns"} {
		layer := uiLayer
		checkDir(layer, "Accept upper-layer content via ReactNode slots/props or move feature-specific views under apps/web/src/features/.", func(relFile, spec string) string {
			if isUiUpperLayerImport(spec) {
				return fmt.Sprintf("%s (L1/L2 UI) must not reverse-import upper layers (@/features, @/pages, @/kernel)", layer)
			}
			if !strings.HasPrefix(spec, ".") {
				return ""
			}
			resolved := resolveRelativeRelPath(relFile, spec)
			if isUiUpperLayerResolved(resolved) {
				return fmt.Sprintf("%s (L1/L2 UI) must not reverse-import upper layers via relative path (%s)", layer, resolved)
			}
			return ""
		})
	}

	for _, rec := range depsFiles {
		if !strings.HasPrefix(rec.RelPath, "apps/") &&
			!strings.HasPrefix(rec.RelPath, "packages/") {
			continue
		}
		base := path.Base(rec.RelPath)
		if !isIndexBarrelFilenameGo(base) {
			continue
		}
		if isRuntimeGraphExcluded(rec.RelPath) || isTestOrFixturePath(rec.RelPath) {
			continue
		}
		if !isAuthorizedPackageEntryIndex(rec.RelPath) && !allowedWebBarrels[rec.RelPath] {
			scopeMsg := "unauthorized barrel file outside declared package.json entrypoints"
			if strings.HasPrefix(rec.RelPath, "apps/web/src/") {
				scopeMsg = "unauthorized barrel file in apps/web/src (zero index.* barrel files are allowed in apps/web/src)"
			}
			violations = append(violations, fmt.Sprintf(
				"%s:1:1 [NO_BARREL_FILE] %s: %s. Fix: Import concrete leaf modules directly instead of creating directory index.* re-export barrels.",
				rec.RelPath, rec.RelPath, scopeMsg,
			))
		}
	}

	var hygieneViolations []string
	var redlineViolations []string
	var hygieneWg sync.WaitGroup
	hygieneWg.Add(2)
	go func() {
		defer hygieneWg.Done()
		hygieneViolations = runHygieneGates(snap)
	}()
	go func() {
		defer hygieneWg.Done()
		redlineViolations = runStructuralRedlines(snap)
	}()

	cycleRootSet := make(map[string]bool)
	v22CycleRoots := append(v22Layers, "apps/server/v22", "packages/authority-store/v22")
	for _, rec := range depsFiles {
		rel := rec.RelPath
		for _, root := range v22CycleRoots {
			if strings.HasPrefix(rel, root+"/") {
				cycleRootSet[root] = true
			}
		}
		if strings.HasPrefix(rel, "apps/server/src/") {
			cycleRootSet["apps/server/src"] = true
			continue
		}
		if strings.HasPrefix(rel, "apps/web/src/") {
			cycleRootSet["apps/web/src"] = true
			continue
		}
		parts := strings.Split(rel, "/")
		if len(parts) >= 4 && parts[0] == "packages" && parts[1] != "kits" && !strings.HasPrefix(parts[1], ".") && parts[2] == "src" {
			cycleRootSet["packages/"+parts[1]+"/src"] = true
		} else if len(parts) >= 5 && parts[0] == "packages" && parts[1] == "kits" && !strings.HasPrefix(parts[2], ".") && parts[3] == "src" {
			cycleRootSet["packages/kits/"+parts[2]+"/src"] = true
		}
	}
	var cycleRoots []string
	for r := range cycleRootSet {
		cycleRoots = append(cycleRoots, r)
	}
	sort.Strings(cycleRoots)

	for _, srcRoot := range cycleRoots {
		prefix := srcRoot + "/"
		var files []string
		fileSet := make(map[string]bool)
		recMap := make(map[string]*FileRecord)
		for _, rec := range depsFiles {
			if strings.HasPrefix(rec.RelPath, prefix) && !isRuntimeGraphExcluded(rec.RelPath) {
				files = append(files, rec.RelPath)
				fileSet[rec.RelPath] = true
				recMap[rec.RelPath] = rec
			}
		}
		sort.Strings(files)
		adj := make(map[string][]string, len(files))
		for _, f := range files {
			rec := recMap[f]
			targetSet := make(map[string]bool)
			for _, spec := range rec.RuntimeSpecs {
				if t := resolveLocalRuntimeTarget(f, spec, srcRoot, fileSet); t != "" {
					targetSet[t] = true
				}
			}
			var targets []string
			for t := range targetSet {
				targets = append(targets, t)
			}
			sort.Strings(targets)
			adj[f] = targets
		}
		for _, scc := range findCyclicSccs(files, adj) {
			sortedScc := make([]string, len(scc))
			copy(sortedScc, scc)
			sort.Strings(sortedScc)
			violations = append(violations, fmt.Sprintf(
				"%s:1:1 [NO_RUNTIME_CYCLE] runtime value circular dependency in %s (%d module(s)): %s. Fix: Extract shared pure helpers/types into a lower leaf module or switch type-only imports to 'import type'.",
				sortedScc[0], srcRoot, len(scc), formatSccCycle(scc, adj),
			))
		}
	}

	hygieneWg.Wait()
	violations = append(violations, hygieneViolations...)
	violations = append(violations, redlineViolations...)

	if len(violations) > 0 {
		lines := make([]string, 0, len(violations)+1)
		lines = append(lines, fmt.Sprintf("DEPS GATE FAILED (%d violation(s)):", len(violations)))
		for _, v := range violations {
			lines = append(lines, "  - "+v)
		}
		return GateResult{Stderr: []string{strings.Join(lines, "\n")}, Failed: true}
	}

	return GateResult{
		Stdout: []string{"DEPS GATE PASSED (v2.2 分层与入口、运行时依赖、工程卫生、文档和手写红线已检查)。"},
	}
}
