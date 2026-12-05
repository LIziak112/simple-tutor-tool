package main

import (
	"bytes"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"unicode"
)

type FileRecord struct {
	RelPath         string
	AbsPath         string
	Raw             []byte
	Text            string
	Clean           string
	Lines           int
	GeneratedHeader bool
	IsCode          bool
	HasDotSegment   bool
	AllSpecs        []string
	RuntimeSpecs    []string
}

type RepoSnapshot struct {
	Root       string
	IsFullRepo bool
	HasWebApp  bool
	FastHook   bool
	AllRels    []string
	ByRel      map[string]*FileRecord
	CodeFiles  []*FileRecord
	GitCtx     gitFileSizeContext
}

func isCodePath(rel string) bool {
	switch filepath.Ext(rel) {
	case ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs":
		return true
	}
	return false
}

func hasDotPathSegment(rel string) bool {
	for i := 0; i < len(rel); i++ {
		if (i == 0 || rel[i-1] == '/') && rel[i] == '.' {
			return true
		}
	}
	return false
}

func loadGitignoreDirs(root string) map[string]bool {
	ignored := map[string]bool{
		".git":          true,
		"node_modules":  true,
		"dist":          true,
		"coverage":      true,
		"data":          true,
		"data-v3":       true,
		"ops-data":      true,
		".codex":        true,
		".agents":       true,
		".workbuddy-ai": true,
		"/.repowise":    true,
	}
	giBytes, err := os.ReadFile(filepath.Join(root, ".gitignore"))
	if err != nil {
		return ignored
	}
	for _, rawLine := range strings.Split(string(giBytes), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "!") {
			continue
		}
		if strings.HasSuffix(line, "/*") {
			line = strings.TrimSuffix(line, "/*")
		}
		line = strings.TrimSuffix(line, "/")
		if line != "" && !strings.ContainsAny(line, "*?") {
			ignored[line] = true
		}
	}
	return ignored
}

func stripCommentsPreserveLines(src string) string {
	if !strings.Contains(src, "/") {
		return src
	}
	n := len(src)
	var out strings.Builder
	out.Grow(n)
	i := 0
	for i < n {
		c := src[i]
		if c == '"' || c == '\'' || c == '`' {
			quote := c
			start := i
			i++
			for i < n {
				ch := src[i]
				i++
				if ch == '\\' && i < n {
					i++
					continue
				}
				if ch == quote {
					break
				}
			}
			out.WriteString(src[start:i])
			continue
		}
		if c == '/' && i+1 < n && src[i+1] == '/' {
			out.WriteByte(' ')
			i += 2
			for i < n && src[i] != '\n' {
				i++
			}
			continue
		}
		if c == '/' && i+1 < n && src[i+1] == '*' {
			out.WriteByte(' ')
			i += 2
			for i < n {
				if src[i] == '*' && i+1 < n && src[i+1] == '/' {
					i += 2
					break
				}
				if src[i] == '\n' {
					out.WriteByte('\n')
				}
				i++
			}
			continue
		}
		start := i
		i++
		for i < n {
			ch := src[i]
			if ch == '"' || ch == '\'' || ch == '`' || ch == '/' {
				break
			}
			i++
		}
		out.WriteString(src[start:i])
	}
	return out.String()
}

func countPhysicalLines(b []byte) int {
	if len(b) == 0 {
		return 0
	}
	nl := bytes.Count(b, []byte{'\n'})
	if b[len(b)-1] == '\n' {
		return nl
	}
	return nl + 1
}

func hasGeneratedMarkFirst5(src string) bool {
	lines := 0
	end := len(src)
	for i := 0; i < len(src); i++ {
		if src[i] == '\n' {
			lines++
			if lines == 5 {
				end = i
				break
			}
		}
	}
	head := src[:end]
	return strings.Contains(head, "@generated") ||
		strings.Contains(head, "AUTO-GENERATED") ||
		strings.Contains(head, "自动生成")
}

func isWsByte(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r' || b == '\f' || b == '\v'
}

func skipWs(s string, i int) int {
	for i < len(s) && isWsByte(s[i]) {
		i++
	}
	return i
}

func readQuotedLiteral(s string, pos int) (val string, next int, ok bool) {
	if pos >= len(s) || (s[pos] != '\'' && s[pos] != '"') {
		return "", pos, false
	}
	q := s[pos]
	i := pos + 1
	for i < len(s) {
		if s[i] == '\\' && i+1 < len(s) {
			i += 2
			continue
		}
		if s[i] == q {
			return s[pos+1 : i], i + 1, true
		}
		i++
	}
	return "", pos, false
}

func isStmtBoundaryBefore(s string, pos int) bool {
	if pos == 0 {
		return true
	}
	prev := s[pos-1]
	return prev == ';' || isWsByte(prev)
}

func isTypedBraceItem(part string) bool {
	p := strings.TrimSpace(part)
	if len(p) < 5 || p[:4] != "type" || !unicode.IsSpace(rune(p[4])) {
		return false
	}
	rest := strings.TrimLeftFunc(p[4:], unicode.IsSpace)
	if rest == "" {
		return false
	}
	if rest == "as" || (len(rest) > 2 && rest[:2] == "as" && unicode.IsSpace(rune(rest[2]))) {
		return false
	}
	return true
}

func isAllBracedItemsTyped(clause string) bool {
	if !strings.HasPrefix(clause, "{") || !strings.HasSuffix(clause, "}") {
		return false
	}
	inner := clause[1 : len(clause)-1]
	rawParts := strings.Split(inner, ",")
	count := 0
	for _, rp := range rawParts {
		trimmed := strings.TrimSpace(rp)
		if trimmed == "" {
			continue
		}
		count++
		if !isTypedBraceItem(trimmed) {
			return false
		}
	}
	return count > 0
}

func isPureTypeClause(rawClause string) bool {
	clause := strings.TrimSpace(rawClause)
	if strings.HasPrefix(clause, "type") && len(clause) > 4 && isWsByte(clause[4]) {
		rest := strings.TrimSpace(clause[4:])
		if rest != "" && rest[0] != ',' && (rest[0] == '*' || rest[0] == '{' || isIdentStartByte(rest[0])) {
			return true
		}
	}
	return isAllBracedItemsTyped(clause)
}

func isTypeOnlyDynamicAt(clean string, importStart, callEnd int) bool {
	p := importStart - 1
	if p >= 0 && isWsByte(clean[p]) {
		for p >= 0 && isWsByte(clean[p]) {
			p--
		}
		if p >= 5 && clean[p-5:p+1] == "typeof" && (p-5 == 0 || !isIdentByte(clean[p-6])) {
			return true
		}
	}
	q := skipWs(clean, callEnd)
	if q < len(clean) && clean[q] == '.' {
		q = skipWs(clean, q+1)
		if q < len(clean) && isIdentStartByte(clean[q]) {
			end := q + 1
			for end < len(clean) && isIdentByte(clean[end]) {
				end++
			}
			prop := clean[q:end]
			if prop != "then" && prop != "catch" && prop != "finally" {
				return true
			}
		}
	}
	return false
}

func extractAllAndRuntimeSpecs(clean string) (allSpecs []string, runtimeSpecs []string) {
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

		if !isIdentStartByte(c) {
			i++
			continue
		}

		wordStart := i
		i++
		for i < n && isIdentByte(clean[i]) {
			i++
		}
		word := clean[wordStart:i]

		if word == "import" && (wordStart == 0 || !isIdentByte(clean[wordStart-1])) {
			p := skipWs(clean, i)
			if p < n && clean[p] == '(' && (wordStart == 0 || clean[wordStart-1] != '.') {
				q := skipWs(clean, p+1)
				if spec, afterSpec, ok := readQuotedLiteral(clean, q); ok {
					r := skipWs(clean, afterSpec)
					if r < n && clean[r] == ',' {
						r = skipWs(clean, r+1)
						if r < n && clean[r] == '{' {
							depth := 1
							r++
							for r < n && depth > 0 {
								if clean[r] == '{' {
									depth++
								} else if clean[r] == '}' {
									depth--
								}
								r++
							}
							r = skipWs(clean, r)
						}
					}
					if r < n && clean[r] == ')' {
						callEnd := r + 1
						allSpecs = append(allSpecs, spec)
						if !isTypeOnlyDynamicAt(clean, wordStart, callEnd) {
							runtimeSpecs = append(runtimeSpecs, spec)
						}
						i = callEnd
						continue
					}
				}
			}

			if !isStmtBoundaryBefore(clean, wordStart) {
				continue
			}

			if spec, afterSpec, ok := readQuotedLiteral(clean, p); ok {
				allSpecs = append(allSpecs, spec)
				runtimeSpecs = append(runtimeSpecs, spec)
				i = afterSpec
				continue
			}

			if p < n && isWsByte(clean[i]) {
				braceDepth := 0
				k := p
				matched := false
				for k < n {
					ch := clean[k]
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
						break
					}
					if braceDepth == 0 {
						if ch == ';' || ch == '(' || ch == '=' || ch == '\'' || ch == '"' {
							break
						}
						if isIdentStartByte(ch) && (k == p || !isIdentByte(clean[k-1])) {
							wEnd := k + 1
							for wEnd < n && isIdentByte(clean[wEnd]) {
								wEnd++
							}
							if clean[k:wEnd] == "from" && k > p {
								q := skipWs(clean, wEnd)
								if spec, afterSpec, ok := readQuotedLiteral(clean, q); ok {
									clause := clean[p:k]
									allSpecs = append(allSpecs, spec)
									if !isPureTypeClause(clause) {
										runtimeSpecs = append(runtimeSpecs, spec)
									}
									i = afterSpec
									matched = true
									break
								}
							}
							k = wEnd
							continue
						}
					}
					k++
				}
				if matched {
					continue
				}
			}
			continue
		}

		if word == "export" && isStmtBoundaryBefore(clean, wordStart) && i < n && isWsByte(clean[i]) {
			p := skipWs(clean, i)
			k := p
			if k+4 <= n && clean[k:k+4] == "type" && (k+4 == n || !isIdentByte(clean[k+4])) {
				k = skipWs(clean, k+4)
			}
			if k >= n || (clean[k] != '*' && clean[k] != '{') {
				continue
			}
			if clean[k] == '*' {
				k = skipWs(clean, k+1)
				if k+2 <= n && clean[k:k+2] == "as" && (k+2 < n && isWsByte(clean[k+2])) {
					k = skipWs(clean, k+2)
					for k < n && isIdentByte(clean[k]) {
						k++
					}
					k = skipWs(clean, k)
				}
			} else if clean[k] == '{' {
				k++
				aborted := false
				for k < n && clean[k] != '}' {
					if clean[k] == '{' || clean[k] == ';' {
						aborted = true
						break
					}
					k++
				}
				if aborted || k >= n {
					continue
				}
				k = skipWs(clean, k+1)
			}
			fromStart := k
			if k+4 <= n && clean[k:k+4] == "from" && (k+4 == n || !isIdentByte(clean[k+4])) {
				q := skipWs(clean, k+4)
				if spec, afterSpec, ok := readQuotedLiteral(clean, q); ok {
					clause := clean[p:fromStart]
					allSpecs = append(allSpecs, spec)
					if !isPureTypeClause(clause) {
						runtimeSpecs = append(runtimeSpecs, spec)
					}
					i = afterSpec
					continue
				}
			}
		}
	}
	return allSpecs, runtimeSpecs
}

func needsLexAndSpecs(rel string, hasDot bool) bool {
	if hasDot {
		return false
	}
	return strings.HasPrefix(rel, "packages/") ||
		strings.HasPrefix(rel, "apps/") ||
		strings.HasPrefix(rel, "extensions/")
}

func shouldPreloadFile(rel string) bool {
	if isCodePath(rel) {
		if !hasDotPathSegment(rel) && (strings.HasPrefix(rel, "packages/") ||
			strings.HasPrefix(rel, "apps/") ||
			strings.HasPrefix(rel, "extensions/")) {
			return true
		}
		if isCountedSourcePath(rel) {
			return true
		}
		return false
	}
	if rel == "LOCKED_MANIFEST.sha256" || rel == "AGENTS.md" || rel == "README.md" ||
		rel == "dsl-kit/README.md" || rel == "运维控制台使用说明.md" ||
		rel == "package.json" || rel == "scripts/file-size-baseline.json" {
		return true
	}
	if strings.HasPrefix(rel, "apps/web/") && (strings.HasSuffix(rel, ".css") || strings.HasSuffix(rel, ".html")) {
		return true
	}
	if strings.HasPrefix(rel, "docs/dsl/") || strings.HasPrefix(rel, "dsl-kit/") {
		return rel != "dsl-kit/tutor-lint.mjs"
	}
	if strings.HasSuffix(rel, "/package.json") && strings.Count(rel, "/") <= 3 {
		return true
	}
	return false
}

func buildRepoSnapshot(root string, fastHook bool) (*RepoSnapshot, error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}

	var gitCtx gitFileSizeContext
	var gitWg sync.WaitGroup
	if !fastHook {
		if _, gErr := os.Stat(filepath.Join(absRoot, ".git")); gErr == nil {
			gitWg.Add(1)
			go func() {
				defer gitWg.Done()
				gitCtx = collectGitFileSizeContext(absRoot)
			}()
		}
	}

	ignoredDirs := loadGitignoreDirs(absRoot)
	_, pkgErr := os.Stat(filepath.Join(absRoot, "package.json"))
	_, baseErr := os.Stat(filepath.Join(absRoot, "scripts", "file-size-baseline.json"))
	_, webPkgErr := os.Stat(filepath.Join(absRoot, "apps", "web", "package.json"))
	isFullRepo := pkgErr == nil && baseErr == nil
	hasWebApp := webPkgErr == nil

	var allRels []string
	var preloadRels []string

	err = filepath.WalkDir(absRoot, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == absRoot {
			return nil
		}
		rel, err := filepath.Rel(absRoot, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		name := d.Name()
		if d.IsDir() {
			if ignoredDirs[name] || ignoredDirs[rel] || ignoredDirs["/"+rel] {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		allRels = append(allRels, rel)
		if shouldPreloadFile(rel) {
			preloadRels = append(preloadRels, rel)
		}
		return nil
	})
	if err != nil {
		gitWg.Wait()
		return nil, err
	}
	sort.Strings(allRels)
	sort.Strings(preloadRels)

	records := make([]*FileRecord, len(preloadRels))
	workers := runtime.NumCPU() * 2
	if workers < 4 {
		workers = 4
	}
	if workers > 16 {
		workers = 16
	}

	jobs := make(chan int, len(preloadRels))
	for i := range preloadRels {
		jobs <- i
	}
	close(jobs)

	var wg sync.WaitGroup
	var firstErr error
	var errOnce sync.Once

	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for idx := range jobs {
				rel := preloadRels[idx]
				abs := filepath.Join(absRoot, filepath.FromSlash(rel))
				raw, rErr := os.ReadFile(abs)
				if rErr != nil {
					if os.IsNotExist(rErr) {
						continue
					}
					errOnce.Do(func() { firstErr = rErr })
					continue
				}
				hasDot := hasDotPathSegment(rel)
				rec := &FileRecord{
					RelPath:       rel,
					AbsPath:       abs,
					Raw:           raw,
					Text:          string(raw),
					Lines:         countPhysicalLines(raw),
					IsCode:        isCodePath(rel),
					HasDotSegment: hasDot,
				}
				if rec.IsCode {
					rec.GeneratedHeader = hasGeneratedMarkFirst5(rec.Text)
					if needsLexAndSpecs(rel, hasDot) {
						rec.Clean = stripCommentsPreserveLines(rec.Text)
						rec.AllSpecs, rec.RuntimeSpecs = extractAllAndRuntimeSpecs(rec.Clean)
					}
				}
				records[idx] = rec
			}
		}()
	}
	wg.Wait()
	gitWg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}

	byRel := make(map[string]*FileRecord, len(records)+32)
	var codeFiles []*FileRecord
	for _, rec := range records {
		if rec == nil {
			continue
		}
		byRel[rec.RelPath] = rec
		if rec.IsCode {
			codeFiles = append(codeFiles, rec)
		}
	}

	return &RepoSnapshot{
		Root:       absRoot,
		IsFullRepo: isFullRepo,
		HasWebApp:  hasWebApp,
		FastHook:   fastHook,
		AllRels:    allRels,
		ByRel:      byRel,
		CodeFiles:  codeFiles,
		GitCtx:     gitCtx,
	}, nil
}
