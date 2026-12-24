package main

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
)

// ============================================================================
// 手写容器的祖先坐标与纸色检查。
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
	"apps/web/src/portals/personal/PersonalLearningWorkspace.tsx",
	"apps/web/src/kernel/KernelLessonOutlineFrame.tsx",
}

var (
	jsxChildrenRe     = regexp.MustCompile(`\{\s*children\s*\}`)
	jsxHostAnchorRe   = regexp.MustCompile(`<(?:KernelRunPage|KernelAttemptHost|KernelAttemptWorkspace|KernelStudentAttemptPage|KernelAssignmentPage|KernelLessonOutlineFrame|KernelTeacherGradingWorkspace|KernelCorrectionWorkspace|KernelFormalInkWorkspace|KernelScratchpadSurface|PaperPresentation|PaperEditor|PersonalLearningWorkspace|PortalHost)\b`)
	inkEntryRe        = regexp.MustCompile(`/(?:PortalHost|PaperEditor|App|KernelStandalonePages)\.tsx$`)
	inlineStylePropRe = regexp.MustCompile(`\b(transform|translate|scale|rotate|perspective|filter|backdropFilter|WebkitBackdropFilter|contain|willChange)\s*:`)
	quotedStylePropRe = regexp.MustCompile(`['"](transform|translate|scale|rotate|perspective|filter|backdrop-filter|-webkit-backdrop-filter|contain|will-change)['"]\s*:`)
	domStyleAssignRe  = regexp.MustCompile(`\.style\s*\.\s*(transform|translate|scale|rotate|perspective|filter|backdropFilter|WebkitBackdropFilter|contain|willChange)\s*=`)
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
	anchorLocs := childrenLocs
	if hostLocs := jsxHostAnchorRe.FindAllStringIndex(clean, -1); len(hostLocs) > 0 {
		anchorLocs = append(append([][]int(nil), childrenLocs...), hostLocs...)
	}
	containsAnchor := func(start, end int) bool {
		for _, loc := range anchorLocs {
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
					if !containsAnchor(entry.openStart, closeEnd) {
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
						if !jsxHostAnchorRe.MatchString("<" + tagName) {
							nonAncestorSpans = append(nonAncestorSpans, jsxElemSpan{
								tagName:     tagName,
								openStart:   i,
								closeEnd:    closePos,
								hasChildren: false,
							})
						}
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
				if hasForbiddenWillChangeKeyword(val) {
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
		(strings.HasPrefix(core, "perspective-") && core != "perspective-none") ||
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

func hasForbiddenWillChangeKeyword(val string) bool {
	for _, kw := range []string{"transform", "translate", "scale", "rotate", "perspective", "filter", "backdrop-filter", "contain"} {
		if strings.Contains(val, kw) {
			return true
		}
	}
	return false
}

func readStyleValueSlice(line string, startIdx int) string {
	k := startIdx
	n := len(line)
	parenDepth := 0
	for k < n {
		ch := line[k]
		if ch == '"' || ch == '\'' || ch == '`' {
			q := ch
			k++
			for k < n {
				if line[k] == '\\' && k+1 < n {
					k += 2
					continue
				}
				if line[k] == q {
					k++
					break
				}
				k++
			}
			continue
		}
		if ch == '(' {
			parenDepth++
		} else if ch == ')' && parenDepth > 0 {
			parenDepth--
		} else if parenDepth == 0 && (ch == ',' || ch == '}') {
			break
		}
		k++
	}
	return line[startIdx:k]
}

func isForbiddenStylePropValue(prop, rawVal string) bool {
	trimmed := strings.TrimSpace(rawVal)
	isQuoted := len(trimmed) >= 2 &&
		((trimmed[0] == '"' && trimmed[len(trimmed)-1] == '"') ||
			(trimmed[0] == '\'' && trimmed[len(trimmed)-1] == '\'') ||
			(trimmed[0] == '`' && trimmed[len(trimmed)-1] == '`'))
	unquoted := trimmed
	if isQuoted {
		unquoted = trimmed[1 : len(trimmed)-1]
	}
	unquoted = strings.ToLower(strings.TrimSpace(unquoted))
	if prop == "willChange" || prop == "will-change" {
		if isQuoted {
			return hasForbiddenWillChangeKeyword(unquoted)
		}
		return unquoted != "" && unquoted != "auto" && unquoted != "none"
	}
	return unquoted != "none"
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
		codeOutsideStrings.Grow(n)
		for i < n {
			c := line[i]
			if c == '"' || c == '\'' || c == '`' {
				qStart := i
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
				for s := qStart; s < i; s++ {
					codeOutsideStrings.WriteByte(' ')
				}
				for _, tok := range strings.Fields(lit) {
					if kind := classifyForbiddenTailwindToken(tok); kind != "" {
						violations = append(violations, fmt.Sprintf(
							"%s:%d [INK_ANCESTOR_COORDINATE_TRAP] Forbidden %s class %q on PaperPresentation ancestor chain.",
							rec.RelPath, lineNo, kind, tok,
						))
					}
				}
				continue
			}
			codeOutsideStrings.WriteByte(c)
			i++
		}

		nonStr := codeOutsideStrings.String()
		if strings.Contains(nonStr, ":") {
			for _, loc := range inlineStylePropRe.FindAllStringSubmatchIndex(nonStr, -1) {
				prop := nonStr[loc[2]:loc[3]]
				rawVal := readStyleValueSlice(line, loc[1])
				if isForbiddenStylePropValue(prop, rawVal) {
					violations = append(violations, fmt.Sprintf(
						"%s:%d [INK_ANCESTOR_COORDINATE_TRAP] Forbidden inline style property %q on PaperPresentation ancestor chain.",
						rec.RelPath, lineNo, prop,
					))
				}
			}
		}
		if strings.Contains(line, ":") {
			for _, loc := range quotedStylePropRe.FindAllStringSubmatchIndex(line, -1) {
				prop := line[loc[2]:loc[3]]
				rawVal := readStyleValueSlice(line, loc[1])
				if isForbiddenStylePropValue(prop, rawVal) {
					violations = append(violations, fmt.Sprintf(
						"%s:%d [INK_ANCESTOR_COORDINATE_TRAP] Forbidden style property %q on PaperPresentation ancestor chain.",
						rec.RelPath, lineNo, prop,
					))
				}
			}
		}
		if strings.Contains(nonStr, ".style") {
			for _, m := range domStyleAssignRe.FindAllStringSubmatch(nonStr, -1) {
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
	checked := map[string]bool{}

	for _, rel := range inkAncestorFiles {
		rec, ok := snap.ByRel[rel]
		if !ok {
			if snap.HasWebApp {
				violations = append(violations, fmt.Sprintf("%s:1 [INK_MISSING_CONTAINER] Required handwriting ancestor container is missing.", rel))
			}
			continue
		}
		checkedContainers++
		checked[rel] = true
		violations = append(violations, scanAncestorTsx(rec)...)
	}

	for _, rec := range snap.CodeFiles {
		rel := rec.RelPath
		if checked[rel] || !strings.HasPrefix(rel, "apps/web/src/") || (!strings.HasSuffix(rel, ".tsx") && !strings.HasSuffix(rel, ".jsx")) || isTestOrFixturePath(rel) {
			continue
		}
		if inkEntryRe.MatchString(rel) || jsxHostAnchorRe.MatchString(rec.Clean) {
			checkedContainers++
			violations = append(violations, scanAncestorTsx(rec)...)
		}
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
