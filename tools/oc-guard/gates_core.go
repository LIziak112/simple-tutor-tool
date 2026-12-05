package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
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
// Gate 1: [LOCK] (LOCKED_MANIFEST.sha256)
// ============================================================================

func parseManifestLine(ln string) (hash, rel string, ok bool) {
	if len(ln) < 66 {
		return "", "", false
	}
	for i := 0; i < 64; i++ {
		c := ln[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return "", "", false
		}
	}
	if !isWsByte(ln[64]) {
		return "", "", false
	}
	rest := strings.TrimSpace(ln[65:])
	if rest == "" {
		return "", "", false
	}
	return ln[:64], rest, true
}

func runLockGate(snap *RepoSnapshot) GateResult {
	manifestRec, ok := snap.ByRel["LOCKED_MANIFEST.sha256"]
	if !ok {
		if snap.IsFullRepo {
			return GateResult{
				Stderr: []string{"LOCK GATE FAILED: LOCKED_MANIFEST.sha256 is missing."},
				Failed: true,
			}
		}
		return GateResult{}
	}

	var lines []string
	for _, l := range strings.Split(manifestRec.Text, "\n") {
		t := strings.TrimSpace(l)
		if t != "" {
			lines = append(lines, t)
		}
	}

	type itemCheck struct {
		mismatch string
	}
	results := make([]itemCheck, len(lines))
	var wg sync.WaitGroup
	for i, line := range lines {
		wg.Add(1)
		go func(idx int, ln string) {
			defer wg.Done()
			expectedHash, rawRel, valid := parseManifestLine(ln)
			if !valid {
				results[idx].mismatch = fmt.Sprintf("Malformed manifest line: %s", ln)
				return
			}
			relPath := filepath.ToSlash(rawRel)
			var raw []byte
			if rec, exists := snap.ByRel[relPath]; exists {
				raw = rec.Raw
			} else {
				b, err := os.ReadFile(filepath.Join(snap.Root, filepath.FromSlash(relPath)))
				if err != nil {
					results[idx].mismatch = fmt.Sprintf("Missing locked file: %s", relPath)
					return
				}
				raw = b
			}
			sum := sha256.Sum256(raw)
			actualHash := hex.EncodeToString(sum[:])
			if actualHash != expectedHash {
				results[idx].mismatch = fmt.Sprintf(
					"Modified locked file: %s (expected %s, got %s)",
					relPath, expectedHash[:12], actualHash[:12],
				)
			}
		}(i, line)
	}
	wg.Wait()

	var mismatches []string
	for _, r := range results {
		if r.mismatch != "" {
			mismatches = append(mismatches, r.mismatch)
		}
	}

	if len(mismatches) > 0 {
		if os.Getenv("CCR_APPROVED") == "true" {
			return GateResult{
				Stderr: []string{"LOCK GATE BYPASSED via CCR_APPROVED=true (human-approved CCR). Remember to run --update."},
				Failed: false,
			}
		}
		var b strings.Builder
		b.WriteString("LOCK GATE FAILED: Protected baseline files were modified without an approved CCR!\n")
		for _, m := range mismatches {
			b.WriteString("  - ")
			b.WriteString(m)
			b.WriteByte('\n')
		}
		b.WriteString("Record a human-approved CCR under docs/ccr/ (with CCR_APPROVED=true) instead of editing locked contracts/core/specs/tests.")
		return GateResult{
			Stderr: []string{b.String()},
			Failed: true,
		}
	}

	return GateResult{
		Stdout: []string{fmt.Sprintf("LOCK GATE PASSED (%d locked files verified intact).", len(lines))},
	}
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
	dateNowRe     = regexp.MustCompile(`\bDate\s*\.\s*now\s*\(`)
	newDateZeroRe = regexp.MustCompile(`\bnew\s+Date\s*\(\s*\)`)
	mathRandomRe  = regexp.MustCompile(`\bMath\s*\.\s*random\s*\(`)
	outboxSeqRe   = regexp.MustCompile(`\b(outboxSeq|outbox_seq)\b`)
	domGlobalsRe  = regexp.MustCompile(`\b(window|document|localStorage|sessionStorage|indexedDB)\b`)
	fetchCallRe   = regexp.MustCompile(`\bfetch\s*\(`)
	lineFromRe    = regexp.MustCompile(`\bfrom\s+['"]([^'"]+)['"]`)
	lineImportRe  = regexp.MustCompile(`\bimport\s+['"]([^'"]+)['"]`)
	lineRequireRe = regexp.MustCompile(`\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)`)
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
	if !strings.Contains(line, "'") && !strings.Contains(line, "\"") {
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
		if !isTsOrTsx(rec.RelPath) {
			continue
		}
		if strings.HasPrefix(rec.RelPath, "packages/workspace-shell/src/core/") {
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
		Stdout: []string{"PURITY GATE PASSED (Plane 1 Layer 0 zero-I/O & domain-neutral + Plane 3 Layer 0 zero-DOM/React/I/O)."},
	}
}

// ============================================================================
// Gate 3: [DEPS] (Rules 1-12 + Rule 13 Doc-Drift + Rule 14 Web Runtime Cycles)
// ============================================================================

var (
	retiredWebGlueSegments = []string{"features/attempt", "features/answering", "features/teacher-attempts"}
	allowedWebBarrels      = map[string]bool{}
	codeExtensions = []string{".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}
	jsSpecExtMap   = map[string][]string{
		".js":  {".ts", ".tsx", ".mts", ".cts"},
		".mjs": {".mts", ".ts"},
		".cjs": {".cts", ".ts"},
		".jsx": {".tsx", ".ts"},
	}
	docAllowedTopDirs = map[string]bool{
		"apps": true, "packages": true, "extensions": true, "scripts": true,
		"specs": true, "tests": true, "docs": true, "ops": true, "tools": true,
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

func isDocRelPathToken(tok string) bool {
	slash := strings.IndexByte(tok, '/')
	if slash <= 0 || slash == len(tok)-1 {
		return false
	}
	if !docAllowedTopDirs[tok[:slash]] {
		return false
	}
	for i := slash + 1; i < len(tok); i++ {
		c := tok[i]
		ok := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '.' || c == '_' || c == '/' || c == '-'
		if !ok {
			return false
		}
	}
	return true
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

func extractMarkdownCodeSegments(md string) []string {
	var segs []string
	n := len(md)
	i := 0
	for i < n {
		if i+3 <= n && md[i:i+3] == "```" {
			nl := strings.IndexByte(md[i+3:], '\n')
			if nl >= 0 {
				bodyStart := i + 3 + nl + 1
				closeIdx := strings.Index(md[bodyStart:], "```")
				if closeIdx >= 0 {
					segs = append(segs, md[bodyStart:bodyStart+closeIdx])
					i = bodyStart + closeIdx + 3
					continue
				}
			}
		}
		if md[i] == '`' {
			j := i + 1
			for j < n && md[j] != '`' && md[j] != '\n' {
				j++
			}
			if j < n && md[j] == '`' && j > i+1 {
				segs = append(segs, md[i+1:j])
				i = j + 1
				continue
			}
		}
		i++
	}
	return segs
}

func isNpmScriptNameChar(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') ||
		b == ':' || b == '_' || b == '-'
}

func checkAgentsDocDrift(snap *RepoSnapshot) []string {
	agentsRec, ok := snap.ByRel["AGENTS.md"]
	if !ok {
		return nil
	}
	md := agentsRec.Text
	var violations []string

	var orderedPaths []string
	seenPaths := make(map[string]bool)
	for _, seg := range extractMarkdownCodeSegments(md) {
		start := 0
		for i := 0; i <= len(seg); i++ {
			if i == len(seg) || isDocTokenDelimByte(seg[i]) {
				if i > start {
					tok := strings.TrimRight(seg[start:i], "/")
					if (tok == "LOCKED_MANIFEST.sha256" || isDocRelPathToken(tok)) && !seenPaths[tok] {
						seenPaths[tok] = true
						orderedPaths = append(orderedPaths, tok)
					}
				}
				start = i + 1
			}
		}
	}

	for _, relPath := range orderedPaths {
		if _, inSnap := snap.ByRel[relPath]; inSnap {
			continue
		}
		if _, err := os.Stat(filepath.Join(snap.Root, filepath.FromSlash(relPath))); err != nil {
			violations = append(violations, fmt.Sprintf(
				"AGENTS.md -> %q: referenced path does not exist in repository (doc drift)",
				relPath,
			))
		}
	}

	pkgRec, hasPkg := snap.ByRel["package.json"]
	if !hasPkg {
		return violations
	}
	var pkg struct {
		Scripts map[string]string `json:"scripts"`
	}
	if err := json.Unmarshal(pkgRec.Raw, &pkg); err != nil {
		return violations
	}

	const prefix = "npm run "
	var orderedScripts []string
	seenScripts := make(map[string]bool)
	pos := 0
	for pos+len(prefix) <= len(md) {
		idx := strings.Index(md[pos:], prefix)
		if idx < 0 {
			break
		}
		at := pos + idx
		leftOk := at == 0 || !isAsciiWordChar(md[at-1])
		nameStart := at + len(prefix)
		nameEnd := nameStart
		for nameEnd < len(md) && isNpmScriptNameChar(md[nameEnd]) {
			nameEnd++
		}
		if leftOk && nameEnd > nameStart {
			name := md[nameStart:nameEnd]
			if !seenScripts[name] {
				seenScripts[name] = true
				orderedScripts = append(orderedScripts, name)
			}
			pos = nameEnd
			continue
		}
		pos = at + 1
	}

	for _, scriptName := range orderedScripts {
		if _, exists := pkg.Scripts[scriptName]; !exists {
			violations = append(violations, fmt.Sprintf(
				"AGENTS.md -> \"npm run %s\": referenced npm script does not exist in package.json (doc drift)",
				scriptName,
			))
		}
	}

	return violations
}

func findSpecLineColGo(rec *FileRecord, spec string) (int, int) {
	src := rec.Clean
	if src == "" {
		src = rec.Text
	}
	idx := strings.Index(src, `"`+spec+`"`)
	if idx >= 0 {
		idx++
	} else {
		idx = strings.Index(src, `'`+spec+`'`)
		if idx >= 0 {
			idx++
		} else {
			return 1, 1
		}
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

	checkDir("apps/web/src", "Use @/kernel/* ProjectedView workspaces, @/features/question-display, and @tutor/contract DTOs instead.", func(relFile, spec string) string {
		if isRetiredWebGlueImport(relFile, spec) {
			return "apps/web/src must not depend on retired legacy attempt/answering/teacher-attempts glue"
		}
		if strings.Contains(spec, "apps/server") || strings.HasPrefix(spec, "@learning-kernel/runtime") {
			return "frontend apps/web/src must not import server runtime code"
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

	checkDir("extensions", "Coordinate sibling extensions through @ownclass/workspace-shell host surfaces instead of direct peer imports.", func(relFile, spec string) string {
		parts := strings.Split(relFile, "/")
		if len(parts) < 2 {
			return ""
		}
		ownExt := parts[1]
		var peer string
		if strings.HasPrefix(spec, ".") {
			resolved := resolveRelativeRelPath(relFile, spec)
			rParts := strings.Split(resolved, "/")
			if len(rParts) >= 2 && rParts[0] == "extensions" && rParts[1] != "" && rParts[1] != ownExt {
				peer = rParts[1]
			}
		} else if idx := strings.Index(spec, "extensions/"); idx >= 0 {
			rest := spec[idx+len("extensions/"):]
			if slash := strings.IndexByte(rest, '/'); slash > 0 {
				rest = rest[:slash]
			}
			if rest != "" && rest != ownExt {
				peer = rest
			}
		}
		if peer != "" {
			return fmt.Sprintf("extension %q must not cross-import sibling extension %q", ownExt, peer)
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
			!strings.HasPrefix(rec.RelPath, "packages/") &&
			!strings.HasPrefix(rec.RelPath, "extensions/") {
			continue
		}
		base := path.Base(rec.RelPath)
		if base != "index.ts" && base != "index.tsx" {
			continue
		}
		if isRuntimeGraphExcluded(rec.RelPath) || isTestOrFixturePath(rec.RelPath) {
			continue
		}
		if !isAuthorizedPackageEntryIndex(rec.RelPath) && !allowedWebBarrels[rec.RelPath] {
			scopeMsg := "unauthorized barrel file outside declared package.json entrypoints"
			if strings.HasPrefix(rec.RelPath, "apps/web/src/") {
				scopeMsg = "unauthorized barrel file in apps/web/src (zero index.ts(x) barrel files are allowed in apps/web/src)"
			}
			violations = append(violations, fmt.Sprintf(
				"%s:1:1 [NO_BARREL_FILE] %s: %s. Fix: Import concrete leaf modules directly instead of creating directory index.ts(x) re-export barrels.",
				rec.RelPath, rec.RelPath, scopeMsg,
			))
		}
	}

	var hygieneViolations []string
	var hygieneWg sync.WaitGroup
	hygieneWg.Add(1)
	go func() {
		defer hygieneWg.Done()
		hygieneViolations = runHygieneGates(snap)
	}()

	cycleRootSet := make(map[string]bool)
	for _, rec := range depsFiles {
		rel := rec.RelPath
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

	if len(violations) > 0 {
		lines := make([]string, 0, len(violations)+1)
		lines = append(lines, fmt.Sprintf("DEPS GATE FAILED (%d violation(s)):", len(violations)))
		for _, v := range violations {
			lines = append(lines, "  - "+v)
		}
		return GateResult{Stderr: []string{strings.Join(lines, "\n")}, Failed: true}
	}

	return GateResult{
		Stdout: []string{"DEPS GATE PASSED (3-kernel layering, full-repo barrel ratchet, zero runtime cycles, TS/UI/CDN hygiene, DSL mirror parity, doc-drift, and ink redlines verified)."},
	}
}
