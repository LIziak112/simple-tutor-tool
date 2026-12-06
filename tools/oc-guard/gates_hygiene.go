package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"
)

var (
	docFilesToCheck = []string{"AGENTS.md", "README.md", "dsl-kit/README.md", "运维控制台使用说明.md"}
	dslMirrorPairs  = [][2]string{
		{"docs/dsl/规范.md", "dsl-kit/规范.md"},
		{"docs/dsl/完整样例.md", "dsl-kit/完整样例.md"},
		{"docs/dsl/提示词模板.md", "dsl-kit/提示词模板.md"},
		{"docs/dsl/schema/content.json", "dsl-kit/schema/content.json"},
		{"docs/dsl/schema/capabilities.json", "dsl-kit/capabilities.json"},
	}
	docHygieneTopDirs = map[string]bool{
		"apps": true, "packages": true, "extensions": true, "scripts": true,
		"specs": true, "tests": true, "docs": true, "ops": true, "tools": true,
		"samples": true, "dsl-kit": true,
	}
	regexPrecedingKeywords = map[string]bool{
		"return": true, "typeof": true, "instanceof": true, "in": true, "of": true,
		"void": true, "delete": true, "throw": true, "new": true, "case": true,
		"yield": true, "await": true, "else": true, "do": true,
	}
	condParenKeywords = map[string]bool{
		"if": true, "while": true, "for": true, "with": true,
	}
	regexPrecedingPunct = map[string]bool{
		"(": true, ",": true, "=": true, ":": true, "[": true,
		"&": true, "|": true, "?": true, "{": true, "}": true, ";": true,
		"*": true, "%": true, "/": true, "^": true, "~": true, "=>": true,
	}
	bangPrecedingPunct = map[string]bool{
		"(": true, ",": true, "=": true, ":": true, "[": true,
		"&": true, "|": true, "?": true, "{": true, "}": true, ";": true,
		"+": true, "-": true, "*": true, "%": true, "/": true,
		"<": true, ">": true, "^": true, "~": true, "=>": true,
	}
	globalConsoleReceivers = map[string]bool{
		"globalThis": true, "window": true, "self": true, "global": true,
	}
	htmlCdnRes = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\b(?:src|href)\s*=\s*(?:"((?:https?:)?//[^"]+)"|'((?:https?:)?//[^']+)'|((?:https?:)?//[^\s"'<>` + "`" + `]+))`),
		regexp.MustCompile(`(?i)@import\s+(?:url\(\s*)?["']?((?:https?:)?//[^"')\s;]+)`),
		regexp.MustCompile(`(?i)\burl\(\s*["']?((?:https?:)?//[^"')\s]+)`),
		regexp.MustCompile(`(?i)\b(?:import|export)\b[^;<>]*?\bfrom\s*["']((?:https?:)?//[^"']+)["']|\bimport\s*["']((?:https?:)?//[^"']+)["']|\bimport\s*\(\s*["'` + "`" + `]((?:https?:)?//[^"'` + "`" + `]+)["'` + "`" + `]`),
	}
	cssCdnRe     = regexp.MustCompile(`(?i)@import\s+(?:url\(\s*)?["']?((?:https?:)?//[^"')\s;]+)|\burl\(\s*["']?((?:https?:)?//[^"')\s]+)`)
	tsCdnTagRe   = regexp.MustCompile(`(?i)<(?:script|link|img|iframe)\b(?:[^=>]|=>|=[^>])*?\b(?:src|href)\s*=\s*(?:\{\s*)?(?:"((?:https?:)?//[^"\s}>]+)"|'((?:https?:)?//[^'\s}>]+)'|` + "`" + `((?:https?:)?//[^` + "`" + `\s}>]+)` + "`" + `|((?:https?:)?//[^\s"'` + "`" + `<>}]+))`)
	tsCdnCssRe   = regexp.MustCompile(`(?i)@import\s+(?:url\(\s*)?["'` + "`" + `]?((?:https?:)?//[^"'` + "`" + `)\s;]+)|\burl\(\s*["'` + "`" + `]?((?:https?:)?//[^"'` + "`" + `)\s]+)`)
	tsCdnFontRe  = regexp.MustCompile(`(?i)\bnew\s+FontFace\s*\([^)]*?((?:https?:)?//[^"'` + "`" + `)\s,]+)`)
	tsCdnHostRe  = regexp.MustCompile(`(?i)(?:(?:https?:)?//)?(?:[a-z0-9-]+\.)*(?:jsdelivr\.net|fonts\.googleapis\.com|fonts\.gstatic\.com|unpkg\.com|cdnjs\.cloudflare\.com|esm\.sh|skypack\.dev)(?:/[^\s"'` + "`" + `<>)]*)?|(?:https?:)?//cdn\.[a-z0-9.-]+(?:/[^\s"'` + "`" + `<>)]*)?`)
	mdLinkRe     = regexp.MustCompile(`!?\[[^\]]*\]\(([^)\n]+)\)`)
	npmRunWsRe   = regexp.MustCompile(`\bnpm (?:(?:--workspace|-w)[=\s]+([@A-Za-z0-9._/-]+)\s+(?:run\s+([A-Za-z0-9:_-]+)|(test))\b|(?:run\s+([A-Za-z0-9:_-]+)|(test))(?:[^;&|\n` + "`" + `()<>]*?(?:--workspace|-w)[=\s]+([@A-Za-z0-9._/-]+))?)`)
	uiJargonRes  = []*regexp.Regexp{
		regexp.MustCompile(`(?i)Plane\s+[123]|Plane[123]\b`),
		regexp.MustCompile(`平面\s*[123]`),
		regexp.MustCompile(`(?i)cognitive\.db`),
		regexp.MustCompile(`(?i)authority\.db`),
		regexp.MustCompile(`(?i)annotation\.db`),
		regexp.MustCompile(`旁路追问`),
		regexp.MustCompile(`(?i)/btw\b`),
		regexp.MustCompile(`删除墓碑|橡皮擦墓碑|墓碑`),
		regexp.MustCompile(`幂等`),
		regexp.MustCompile(`\bCAS\b`),
		regexp.MustCompile(`(?i)Authoring Studio`),
		regexp.MustCompile(`删除账本`),
	}
)

type tsToken struct {
	kind      string
	val       string
	offset    int
	afterCond bool
	unary     bool
}

func buildLineStartsGo(s string) []int {
	starts := []int{0}
	for i := 0; i < len(s); i++ {
		if s[i] == '\n' {
			starts = append(starts, i+1)
		}
	}
	return starts
}

func offsetToLineColGo(s string, lineStarts []int, offset int) (int, int) {
	if offset < 0 {
		offset = 0
	}
	if offset > len(s) {
		offset = len(s)
	}
	lo, hi := 0, len(lineStarts)-1
	for lo <= hi {
		mid := (lo + hi) >> 1
		if lineStarts[mid] <= offset {
			lo = mid + 1
		} else {
			hi = mid - 1
		}
	}
	lineIdx := hi
	if lineIdx < 0 {
		lineIdx = 0
	}
	lineStart := lineStarts[lineIdx]
	col := utf8.RuneCountInString(s[lineStart:offset]) + 1
	return lineIdx + 1, col
}

func readSnapBytes(snap *RepoSnapshot, rel string) ([]byte, bool) {
	if rec, ok := snap.ByRel[rel]; ok {
		return rec.Raw, true
	}
	b, err := os.ReadFile(filepath.Join(snap.Root, filepath.FromSlash(rel)))
	if err != nil {
		return nil, false
	}
	return b, true
}

func readSnapText(snap *RepoSnapshot, rel string) (string, bool) {
	if rec, ok := snap.ByRel[rel]; ok {
		return rec.Text, true
	}
	b, ok := readSnapBytes(snap, rel)
	if !ok {
		return "", false
	}
	return string(b), true
}

func isIndexBarrelFilenameGo(base string) bool {
	switch base {
	case "index.ts", "index.tsx", "index.mts", "index.cts",
		"index.js", "index.jsx", "index.mjs", "index.cjs":
		return true
	}
	return false
}

func isAuthorizedPackageEntryIndex(relFile string) bool {
	parts := strings.Split(relFile, "/")
	base := parts[len(parts)-1]
	if !isIndexBarrelFilenameGo(base) {
		return true
	}
	if parts[0] == "packages" && len(parts) == 4 && parts[1] != "kits" && parts[2] == "src" {
		return true
	}
	if parts[0] == "packages" && len(parts) == 5 && parts[1] == "kits" && parts[3] == "src" {
		return true
	}
	if parts[0] == "extensions" && len(parts) == 4 && parts[2] == "src" {
		return true
	}
	if relFile == "apps/authoring-studio/src/index.ts" {
		return true
	}
	if relFile == "packages/workspace-shell/src/core/index.ts" {
		return true
	}
	if relFile == "packages/better-sqlite3/lib/index.js" {
		return true
	}
	return false
}

func isTestOrFixturePath(rel string) bool {
	ext := path.Ext(rel)
	if ext != "" {
		stem := rel[:len(rel)-len(ext)]
		if strings.HasSuffix(stem, ".test") || strings.HasSuffix(stem, ".spec") {
			return true
		}
	}
	for _, seg := range strings.Split(rel, "/") {
		switch seg {
		case "test", "tests", "__tests__", "fixtures", "__fixtures__", "__mocks__", "__snapshots__":
			return true
		}
	}
	return false
}

func isProductionTsPath(rel string) bool {
	switch path.Ext(rel) {
	case ".ts", ".tsx", ".mts", ".cts":
	default:
		return false
	}
	if strings.HasSuffix(rel, ".d.ts") || strings.HasSuffix(rel, ".d.mts") || strings.HasSuffix(rel, ".d.cts") {
		return false
	}
	if !strings.HasPrefix(rel, "apps/") && !strings.HasPrefix(rel, "packages/") && !strings.HasPrefix(rel, "extensions/") {
		return false
	}
	return !isTestOrFixturePath(rel)
}

func isAsciiAlnumOnlyGo(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
			return false
		}
	}
	return true
}

func isAuthorizedPointerCaptureFileGo(rel string) bool {
	if strings.HasPrefix(rel, "apps/web/src/features/ink/") {
		return true
	}
	if strings.HasPrefix(rel, "packages/kits/ink-kit/") {
		return true
	}
	if strings.HasPrefix(rel, "apps/web/src/kernel/Kernel") && strings.HasSuffix(rel, ".tsx") && strings.Contains(rel, "Ink") {
		rest := rel[len("apps/web/src/kernel/") : len(rel)-len(".tsx")]
		return isAsciiAlnumOnlyGo(rest)
	}
	return false
}

func isDotOrOptChainGo(tok tsToken) bool {
	return tok.kind == "punct" && (tok.val == "." || tok.val == "?.")
}

func canPrefixBangGo(tokens []tsToken) bool {
	if len(tokens) == 0 {
		return true
	}
	prev := tokens[len(tokens)-1]
	var prev2 tsToken
	if len(tokens) >= 2 {
		prev2 = tokens[len(tokens)-2]
	}
	if prev.kind == "ident" {
		return !isDotOrOptChainGo(prev2) && regexPrecedingKeywords[prev.val]
	}
	if prev.kind == "punct" {
		if prev.val == ")" {
			return prev.afterCond
		}
		if prev.val == "!" {
			return prev.unary
		}
		return bangPrecedingPunct[prev.val]
	}
	return false
}

func canStartRegexGo(tokens []tsToken) bool {
	if len(tokens) == 0 {
		return true
	}
	prev := tokens[len(tokens)-1]
	var prev2 tsToken
	if len(tokens) >= 2 {
		prev2 = tokens[len(tokens)-2]
	}
	if prev.kind == "punct" {
		if prev.val == ")" {
			return prev.afterCond
		}
		if prev.val == "!" {
			return prev.unary
		}
		if prev.val == "+" || prev.val == "-" {
			return !(prev2.kind == "punct" && (prev2.val == "++" || prev2.val == "--"))
		}
		return regexPrecedingPunct[prev.val]
	}
	if prev.kind == "ident" {
		return !isDotOrOptChainGo(prev2) && regexPrecedingKeywords[prev.val]
	}
	return false
}

func tokenizeTsGo(src string) ([]tsToken, []int) {
	lineStarts := buildLineStartsGo(src)
	var tokens []tsToken
	var tplStack []int
	var parenStack []bool
	n := len(src)
	i := 0

	skipQuoted := func(q byte) {
		i++
		for i < n {
			c := src[i]
			if c == '\\' && i+1 < n {
				i += 2
				continue
			}
			i++
			if c == q {
				break
			}
		}
	}

	skipTplSpan := func() bool {
		for i < n {
			c := src[i]
			if c == '\\' && i+1 < n {
				i += 2
				continue
			}
			if c == '`' {
				i++
				return false
			}
			if c == '$' && i+1 < n && src[i+1] == '{' {
				tplStack = append(tplStack, 0)
				i += 2
				return true
			}
			i++
		}
		return false
	}

	for i < n {
		ch := src[i]
		if isWsByte(ch) {
			i++
			continue
		}
		if ch == '/' && i+1 < n && src[i+1] == '/' {
			i += 2
			for i < n && src[i] != '\n' {
				i++
			}
			continue
		}
		if ch == '/' && i+1 < n && src[i+1] == '*' {
			i += 2
			for i < n {
				if src[i] == '*' && i+1 < n && src[i+1] == '/' {
					i += 2
					break
				}
				i++
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			start := i
			skipQuoted(ch)
			tokens = append(tokens, tsToken{kind: "str", val: src[start:i], offset: start})
			continue
		}
		if ch == '`' {
			start := i
			i++
			hasExpr := skipTplSpan()
			val := src[start:i]
			if hasExpr {
				val = "``"
			}
			tokens = append(tokens, tsToken{kind: "str", val: val, offset: start})
			continue
		}
		if ch == '{' && len(tplStack) > 0 {
			tplStack[len(tplStack)-1]++
			tokens = append(tokens, tsToken{kind: "punct", val: "{", offset: i})
			i++
			continue
		}
		if ch == '}' && len(tplStack) > 0 {
			top := len(tplStack) - 1
			if tplStack[top] == 0 {
				tplStack = tplStack[:top]
				i++
				skipTplSpan()
				continue
			}
			tplStack[top]--
			tokens = append(tokens, tsToken{kind: "punct", val: "}", offset: i})
			i++
			continue
		}
		if ch == '/' && canStartRegexGo(tokens) {
			k := i + 1
			inClass := false
			closed := false
			for k < n {
				rc := src[k]
				if rc == '\n' || rc == '\r' {
					break
				}
				if rc == '\\' && k+1 < n {
					k += 2
					continue
				}
				if rc == '[' {
					inClass = true
				} else if rc == ']' {
					inClass = false
				} else if rc == '/' && !inClass {
					k++
					for k < n && isIdentByte(src[k]) {
						k++
					}
					closed = true
					break
				}
				k++
			}
			if closed {
				tokens = append(tokens, tsToken{kind: "regex", val: "//", offset: i})
				i = k
				continue
			}
		}
		if isIdentStartByte(ch) {
			start := i
			i++
			for i < n && isIdentByte(src[i]) {
				i++
			}
			tokens = append(tokens, tsToken{kind: "ident", val: src[start:i], offset: start})
			continue
		}
		if ch >= '0' && ch <= '9' {
			start := i
			i++
			for i < n && (isIdentByte(src[i]) || src[i] == '.') {
				i++
			}
			tokens = append(tokens, tsToken{kind: "num", val: src[start:i], offset: start})
			continue
		}
		if ch == '+' && i+1 < n && src[i+1] == '+' {
			tokens = append(tokens, tsToken{kind: "punct", val: "++", offset: i})
			i += 2
			continue
		}
		if ch == '-' && i+1 < n && src[i+1] == '-' {
			tokens = append(tokens, tsToken{kind: "punct", val: "--", offset: i})
			i += 2
			continue
		}
		if ch == '?' && i+1 < n && src[i+1] == '.' && !(i+2 < n && src[i+2] >= '0' && src[i+2] <= '9') {
			tokens = append(tokens, tsToken{kind: "punct", val: "?.", offset: i})
			i += 2
			continue
		}
		if ch == '=' && i+1 < n && src[i+1] == '>' {
			tokens = append(tokens, tsToken{kind: "punct", val: "=>", offset: i})
			i += 2
			continue
		}
		if ch == '(' {
			var prev, prev2, prev3 tsToken
			if len(tokens) >= 1 {
				prev = tokens[len(tokens)-1]
			}
			if len(tokens) >= 2 {
				prev2 = tokens[len(tokens)-2]
			}
			if len(tokens) >= 3 {
				prev3 = tokens[len(tokens)-3]
			}
			directCond := prev.kind == "ident" && !isDotOrOptChainGo(prev2) && condParenKeywords[prev.val]
			forAwait := prev.kind == "ident" && prev.val == "await" &&
				prev2.kind == "ident" && prev2.val == "for" && !isDotOrOptChainGo(prev3)
			parenStack = append(parenStack, directCond || forAwait)
			tokens = append(tokens, tsToken{kind: "punct", val: "(", offset: i})
			i++
			continue
		}
		if ch == ')' {
			afterCond := false
			if len(parenStack) > 0 {
				afterCond = parenStack[len(parenStack)-1]
				parenStack = parenStack[:len(parenStack)-1]
			}
			tokens = append(tokens, tsToken{kind: "punct", val: ")", offset: i, afterCond: afterCond})
			i++
			continue
		}
		if ch == '!' {
			unary := canPrefixBangGo(tokens)
			tokens = append(tokens, tsToken{kind: "punct", val: "!", offset: i, unary: unary})
			i++
			continue
		}
		tokens = append(tokens, tsToken{kind: "punct", val: src[i : i+1], offset: i})
		i++
	}
	return tokens, lineStarts
}

func containsStandaloneIdentGo(s, word string) bool {
	wLen := len(word)
	start := 0
	for start+wLen <= len(s) {
		idx := strings.Index(s[start:], word)
		if idx < 0 {
			return false
		}
		pos := start + idx
		end := pos + wLen
		leftOk := pos == 0 || !isIdentByte(s[pos-1])
		rightOk := end == len(s) || !isIdentByte(s[end])
		if leftOk && rightOk {
			return true
		}
		start = pos + 1
	}
	return false
}

func isCallFollowingGo(tokens []tsToken, afterPropIdx int) bool {
	if afterPropIdx >= len(tokens) {
		return false
	}
	t0 := tokens[afterPropIdx]
	if t0.kind == "punct" && t0.val == "(" {
		return true
	}
	return t0.kind == "punct" && t0.val == "?." &&
		afterPropIdx+1 < len(tokens) &&
		tokens[afterPropIdx+1].kind == "punct" && tokens[afterPropIdx+1].val == "("
}

func scanProdTsHygieneGo(relFile, rawText string, violations *[]string) {
	checkPointer := strings.Contains(rawText, "setPointerCapture") && !isAuthorizedPointerCaptureFileGo(relFile)
	checkAny := containsStandaloneIdentGo(rawText, "any")
	checkDoubleCast := containsStandaloneIdentGo(rawText, "as") &&
		(containsStandaloneIdentGo(rawText, "unknown") || containsStandaloneIdentGo(rawText, "never"))
	checkConsole := containsStandaloneIdentGo(rawText, "console") && containsStandaloneIdentGo(rawText, "log")
	if !checkAny && !checkDoubleCast && !checkConsole && !checkPointer {
		return
	}

	tokens, lineStarts := tokenizeTsGo(rawText)
	for idx := 0; idx < len(tokens); idx++ {
		tok := tokens[idx]

		if checkAny && tok.kind == "ident" && tok.val == "any" {
			var prev, prev2, next tsToken
			if idx > 0 {
				prev = tokens[idx-1]
			}
			if idx > 1 {
				prev2 = tokens[idx-2]
			}
			if idx+1 < len(tokens) {
				next = tokens[idx+1]
			}
			isDotProp := isDotOrOptChainGo(prev)
			isZodAny := isDotProp && prev2.kind == "ident" && (prev2.val == "z" || prev2.val == "zod") && isCallFollowingGo(tokens, idx+1)
			isObjKey := next.kind == "punct" && next.val == ":" && prev.kind == "punct" && (prev.val == "{" || prev.val == ",")
			if (!isDotProp && !isObjKey) || isZodAny {
				line, col := offsetToLineColGo(rawText, lineStarts, tok.offset)
				label := "any"
				if isZodAny {
					label = prev2.val + ".any()"
				}
				*violations = append(*violations, fmt.Sprintf(
					"%s:%d:%d [NO_EXPLICIT_ANY] Explicit 'any' (%s) is forbidden in production code. Fix: Use 'unknown' with Zod schema validation at external boundaries, or derive concrete types from '@tutor/contract'.",
					relFile, line, col, label,
				))
			}
		}

		if checkDoubleCast && tok.kind == "ident" && tok.val == "as" &&
			idx+1 < len(tokens) &&
			tokens[idx+1].kind == "ident" &&
			(tokens[idx+1].val == "unknown" || tokens[idx+1].val == "never") {
			k := idx + 2
			for k < len(tokens) && tokens[k].kind == "punct" && tokens[k].val == ")" {
				k++
			}
			if k < len(tokens) && tokens[k].kind == "ident" && tokens[k].val == "as" {
				midType := tokens[idx+1].val
				line, col := offsetToLineColGo(rawText, lineStarts, tok.offset)
				*violations = append(*violations, fmt.Sprintf(
					"%s:%d:%d [NO_DOUBLE_CAST] Blind double-cast 'as %s as' bypasses compiler guarantees. Fix: Parse external data with a Zod schema, narrow via a verifying 'isX(v): v is X' type guard, or align the upstream type contract.",
					relFile, line, col, midType,
				))
			}
		}

		if checkConsole && tok.kind == "ident" && tok.val == "console" {
			var prev, prev2 tsToken
			if idx > 0 {
				prev = tokens[idx-1]
			}
			if idx > 1 {
				prev2 = tokens[idx-2]
			}
			hasDotBefore := isDotOrOptChainGo(prev)
			isGlobalObj := hasDotBefore && prev2.kind == "ident" && globalConsoleReceivers[prev2.val]
			if (!hasDotBefore || isGlobalObj) &&
				idx+2 < len(tokens) &&
				isDotOrOptChainGo(tokens[idx+1]) &&
				tokens[idx+2].kind == "ident" && tokens[idx+2].val == "log" &&
				isCallFollowingGo(tokens, idx+3) {
				line, col := offsetToLineColGo(rawText, lineStarts, tok.offset)
				*violations = append(*violations, fmt.Sprintf(
					"%s:%d:%d [NO_PROD_CONSOLE_LOG] Production 'console.log(...)' is forbidden. Fix: Remove debug logging, use structured telemetry, or write CLI output via 'process.stdout.write(...)'.",
					relFile, line, col,
				))
			}
		}

		if checkPointer {
			if isDotOrOptChainGo(tok) &&
				idx+1 < len(tokens) &&
				tokens[idx+1].kind == "ident" && tokens[idx+1].val == "setPointerCapture" &&
				isCallFollowingGo(tokens, idx+2) {
				line, col := offsetToLineColGo(rawText, lineStarts, tokens[idx+1].offset)
				*violations = append(*violations, fmt.Sprintf(
					"%s:%d:%d [POINTER_CAPTURE_BYPASS] Direct '.setPointerCapture(' outside ink session modules is forbidden. Fix: Coordinate competing pointer tools via 'ToolActivationController' (exclusiveGroup: 'pointer-capture') or delegate to 'apps/web/src/features/ink/engine/canvas-pointer-session.ts'.",
					relFile, line, col,
				))
			} else if tok.kind == "punct" && tok.val == "[" &&
				idx+2 < len(tokens) &&
				tokens[idx+1].kind == "str" &&
				(tokens[idx+1].val == "'setPointerCapture'" ||
					tokens[idx+1].val == `"setPointerCapture"` ||
					tokens[idx+1].val == "`setPointerCapture`") &&
				tokens[idx+2].kind == "punct" && tokens[idx+2].val == "]" {
				line, col := offsetToLineColGo(rawText, lineStarts, tokens[idx+1].offset)
				*violations = append(*violations, fmt.Sprintf(
					"%s:%d:%d [POINTER_CAPTURE_BYPASS] Bracket access ['setPointerCapture'] outside ink session modules is forbidden. Fix: Coordinate competing pointer tools via 'ToolActivationController' (exclusiveGroup: 'pointer-capture') or delegate to 'apps/web/src/features/ink/engine/canvas-pointer-session.ts'.",
					relFile, line, col,
				))
			}
		}
	}
}

func stripCommentsPreserveColsGo(src string) string {
	if !strings.Contains(src, "/") {
		return src
	}
	b := []byte(src)
	n := len(b)
	i := 0
	for i < n {
		c := b[i]
		if c == '"' || c == '\'' || c == '`' {
			q := c
			i++
			for i < n {
				if b[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if b[i] == q {
					i++
					break
				}
				i++
			}
			continue
		}
		if c == '/' && i+1 < n && b[i+1] == '/' {
			for i < n && b[i] != '\n' {
				b[i] = ' '
				i++
			}
			continue
		}
		if c == '/' && i+1 < n && b[i+1] == '*' {
			b[i] = ' '
			b[i+1] = ' '
			i += 2
			for i < n {
				if b[i] == '*' && i+1 < n && b[i+1] == '/' {
					b[i] = ' '
					b[i+1] = ' '
					i += 2
					break
				}
				if b[i] != '\n' {
					b[i] = ' '
				}
				i++
			}
			continue
		}
		i++
	}
	return string(b)
}

func maskHtmlCommentsGo(src string) string {
	if !strings.Contains(src, "<!--") {
		return src
	}
	b := []byte(src)
	for {
		idx := bytes.Index(b, []byte("<!--"))
		if idx < 0 {
			break
		}
		end := bytes.Index(b[idx+4:], []byte("-->"))
		stop := len(b)
		if end >= 0 {
			stop = idx + 4 + end + 3
		}
		for k := idx; k < stop; k++ {
			if b[k] != '\n' {
				b[k] = ' '
			}
		}
	}
	return string(b)
}

func maskDetailsBlocksOutsideStringsGo(src string) string {
	lower := strings.ToLower(src)
	if !strings.Contains(lower, "<details") {
		return src
	}
	b := []byte(src)
	lb := []byte(lower)
	n := len(b)
	var tplStack []int
	var detailsStack []int
	i := 0

	skipTplText := func() {
		for i < n {
			c := b[i]
			if c == '\\' && i+1 < n {
				i += 2
				continue
			}
			if c == '`' {
				i++
				return
			}
			if c == '$' && i+1 < n && b[i+1] == '{' {
				tplStack = append(tplStack, 0)
				i += 2
				return
			}
			i++
		}
	}

	findOpenTagEnd := func(startIdx int) (end int, selfClosing bool, ok bool) {
		k := startIdx + 8
		braceDepth := 0
		for k < n {
			c := b[k]
			if c == '"' || c == '\'' {
				q := c
				k++
				for k < n {
					if b[k] == '\\' && k+1 < n {
						k += 2
						continue
					}
					if b[k] == q {
						k++
						break
					}
					k++
				}
				continue
			}
			if c == '{' {
				braceDepth++
			} else if c == '}' && braceDepth > 0 {
				braceDepth--
			} else if c == '>' && braceDepth == 0 {
				p := k - 1
				for p > startIdx && (b[p] == ' ' || b[p] == '\t' || b[p] == '\n' || b[p] == '\r') {
					p--
				}
				return k + 1, b[p] == '/', true
			}
			k++
		}
		return 0, false, false
	}

	for i < n {
		ch := b[i]
		if ch == '"' || ch == '\'' {
			q := ch
			i++
			for i < n {
				c := b[i]
				if c == '\\' && i+1 < n {
					i += 2
					continue
				}
				i++
				if c == q || c == '\n' {
					break
				}
			}
			continue
		}
		if ch == '`' {
			i++
			skipTplText()
			continue
		}
		if ch == '{' && len(tplStack) > 0 {
			tplStack[len(tplStack)-1]++
			i++
			continue
		}
		if ch == '}' && len(tplStack) > 0 {
			top := len(tplStack) - 1
			if tplStack[top] == 0 {
				tplStack = tplStack[:top]
				i++
				skipTplText()
				continue
			}
			tplStack[top]--
			i++
			continue
		}
		if i+8 <= n && string(lb[i:i+8]) == "<details" && (i+8 == n || !isIdentByte(lb[i+8])) {
			if endIdx, selfClosing, ok := findOpenTagEnd(i); ok {
				if !selfClosing {
					detailsStack = append(detailsStack, i)
				}
				i = endIdx
				continue
			}
		}
		if i+9 <= n && string(lb[i:i+9]) == "</details" {
			k := i + 9
			for k < n && (b[k] == ' ' || b[k] == '\t' || b[k] == '\n' || b[k] == '\r') {
				k++
			}
			if k < n && b[k] == '>' {
				stop := k + 1
				if len(detailsStack) > 0 {
					start := detailsStack[len(detailsStack)-1]
					detailsStack = detailsStack[:len(detailsStack)-1]
					if len(detailsStack) == 0 {
						for pos := start; pos < stop; pos++ {
							if b[pos] != '\n' {
								b[pos] = ' '
							}
						}
					}
				}
				i = stop
				continue
			}
		}
		i++
	}
	return string(b)
}

type cdnHitGo struct {
	start int
	end   int
	url   string
}

func isAllowedLocalOrXmlUrlGo(url string) bool {
	lower := strings.ToLower(strings.TrimSpace(url))
	for _, prefix := range []string{
		"http://localhost",
		"https://localhost",
		"//localhost",
		"http://127.0.0.1",
		"https://127.0.0.1",
		"//127.0.0.1",
	} {
		if lower == prefix ||
			strings.HasPrefix(lower, prefix+":") ||
			strings.HasPrefix(lower, prefix+"/") ||
			strings.HasPrefix(lower, prefix+"?") ||
			strings.HasPrefix(lower, prefix+"#") {
			return true
		}
	}
	return strings.HasPrefix(lower, "http://www.w3.org/") ||
		strings.HasPrefix(lower, "https://www.w3.org/") ||
		strings.HasPrefix(lower, "//www.w3.org/")
}

func collectRegexHitsGo(clean string, regexes []*regexp.Regexp, checkLeftBoundary bool) []cdnHitGo {
	var hits []cdnHitGo
	for _, rx := range regexes {
		for _, m := range rx.FindAllStringSubmatchIndex(clean, -1) {
			start, end := m[0], m[1]
			if checkLeftBoundary && start > 0 {
				prev := clean[start-1]
				if isIdentByte(prev) || prev == '-' || prev == '.' {
					continue
				}
			}
			url := ""
			for g := 2; g+1 < len(m); g += 2 {
				if m[g] >= 0 {
					url = clean[m[g]:m[g+1]]
					break
				}
			}
			if url == "" {
				url = clean[start:end]
			}
			if isAllowedLocalOrXmlUrlGo(url) {
				continue
			}
			hits = append(hits, cdnHitGo{start: start, end: end, url: url})
		}
	}
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].start != hits[j].start {
			return hits[i].start < hits[j].start
		}
		return hits[i].end > hits[j].end
	})
	var deduped []cdnHitGo
	lastEnd := -1
	for _, h := range hits {
		if h.start < lastEnd {
			continue
		}
		deduped = append(deduped, h)
		lastEnd = h.end
	}
	return deduped
}

func scanFrontendExternalCdnGo(relFile, rawText string, violations *[]string) {
	if !strings.HasPrefix(relFile, "apps/web/") || isTestOrFixturePath(relFile) {
		return
	}
	if strings.HasSuffix(relFile, ".d.ts") || strings.HasSuffix(relFile, ".d.mts") || strings.HasSuffix(relFile, ".d.cts") {
		return
	}
	lineStarts := buildLineStartsGo(rawText)

	if strings.HasSuffix(relFile, ".html") {
		if !strings.Contains(rawText, "//") {
			return
		}
		clean := maskHtmlCommentsGo(rawText)
		for _, hit := range collectRegexHitsGo(clean, htmlCdnRes, false) {
			line, col := offsetToLineColGo(rawText, lineStarts, hit.start)
			*violations = append(*violations, fmt.Sprintf(
				"%s:%d:%d [NO_EXTERNAL_CDN] External CDN/remote asset URL %q is forbidden in apps/web. Fix: Bundle static assets, stylesheets, and fonts locally under 'apps/web/public/' or workspace npm packages.",
				relFile, line, col, hit.url,
			))
		}
		return
	}

	if strings.HasSuffix(relFile, ".css") {
		if !strings.Contains(rawText, "//") {
			return
		}
		clean := stripCommentsPreserveColsGo(rawText)
		for _, hit := range collectRegexHitsGo(clean, []*regexp.Regexp{cssCdnRe}, false) {
			line, col := offsetToLineColGo(rawText, lineStarts, hit.start)
			*violations = append(*violations, fmt.Sprintf(
				"%s:%d:%d [NO_EXTERNAL_CDN] External remote stylesheet/font URL %q is forbidden in CSS. Fix: Self-host fonts and assets locally inside 'apps/web/public/' or 'node_modules' imports.",
				relFile, line, col, hit.url,
			))
		}
		return
	}

	if isProductionTsPath(relFile) {
		lower := strings.ToLower(rawText)
		maybeCdn := strings.Contains(rawText, "//") ||
			strings.Contains(lower, "jsdelivr.net") ||
			strings.Contains(lower, "googleapis.com") ||
			strings.Contains(lower, "gstatic.com") ||
			strings.Contains(lower, "unpkg.com") ||
			strings.Contains(lower, "cloudflare.com") ||
			strings.Contains(lower, "esm.sh") ||
			strings.Contains(lower, "skypack.dev")
		if !maybeCdn {
			return
		}

		clean := stripCommentsPreserveColsGo(rawText)
		structHits := collectRegexHitsGo(clean, []*regexp.Regexp{tsCdnTagRe, tsCdnCssRe, tsCdnFontRe}, false)
		hostHits := collectRegexHitsGo(clean, []*regexp.Regexp{tsCdnHostRe}, true)
		combined := append(structHits, hostHits...)
		sort.Slice(combined, func(i, j int) bool {
			if combined[i].start != combined[j].start {
				return combined[i].start < combined[j].start
			}
			return combined[i].end > combined[j].end
		})
		lastEnd := -1
		for _, hit := range combined {
			if hit.start < lastEnd {
				continue
			}
			lastEnd = hit.end
			line, col := offsetToLineColGo(rawText, lineStarts, hit.start)
			*violations = append(*violations, fmt.Sprintf(
				"%s:%d:%d [NO_EXTERNAL_CDN] External CDN URL %q is forbidden in apps/web source. Fix: Bundle fonts, icons, and scripts locally via npm workspace dependencies or 'apps/web/public/'.",
				relFile, line, col, hit.url,
			))
		}
	}
}

func scanUiEngineeringJargonGo(relFile, rawText string, violations *[]string) {
	if !strings.HasPrefix(relFile, "apps/web/src/") || !strings.HasSuffix(relFile, ".tsx") {
		return
	}
	if relFile == "apps/web/src/lib/copy.ts" || isTestOrFixturePath(relFile) {
		return
	}
	lower := strings.ToLower(rawText)
	maybeHasJargon := strings.Contains(lower, "plane") ||
		strings.Contains(rawText, "平面") ||
		strings.Contains(lower, ".db") ||
		strings.Contains(rawText, "旁路追问") ||
		strings.Contains(lower, "/btw") ||
		strings.Contains(rawText, "墓碑") ||
		strings.Contains(rawText, "幂等") ||
		strings.Contains(rawText, "CAS") ||
		strings.Contains(lower, "authoring studio") ||
		strings.Contains(rawText, "删除账本")
	if !maybeHasJargon {
		return
	}

	clean := maskDetailsBlocksOutsideStringsGo(stripCommentsPreserveColsGo(rawText))
	lineStarts := buildLineStartsGo(rawText)
	for _, rx := range uiJargonRes {
		for _, loc := range rx.FindAllStringIndex(clean, -1) {
			matched := clean[loc[0]:loc[1]]
			line, col := offsetToLineColGo(rawText, lineStarts, loc[0])
			*violations = append(*violations, fmt.Sprintf(
				"%s:%d:%d [UI_RAW_JARGON] Raw engineering jargon %q exposed in UI component outside <details>. Fix: Replace with plain-Chinese teaching copy centralized in 'apps/web/src/lib/copy.ts' (protocol details belong only inside collapsible <details> blocks).",
				relFile, line, col, matched,
			))
		}
	}
}

func isDocHygieneRelPathToken(tok string) bool {
	slash := strings.IndexByte(tok, '/')
	if slash <= 0 || slash == len(tok)-1 {
		return false
	}
	if !docHygieneTopDirs[tok[:slash]] {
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

type mdCodeSeg struct {
	text   string
	offset int
}

func extractMarkdownCodeSegsWithOffset(md string) []mdCodeSeg {
	var segs []mdCodeSeg
	n := len(md)
	i := 0
	for i < n {
		if i+3 <= n && md[i:i+3] == "```" {
			nl := strings.IndexByte(md[i+3:], '\n')
			if nl >= 0 {
				bodyStart := i + 3 + nl + 1
				closeIdx := strings.Index(md[bodyStart:], "```")
				if closeIdx >= 0 {
					segs = append(segs, mdCodeSeg{text: md[bodyStart : bodyStart+closeIdx], offset: bodyStart})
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
				segs = append(segs, mdCodeSeg{text: md[i+1 : j], offset: i + 1})
				i = j + 1
				continue
			}
		}
		i++
	}
	return segs
}

func maskMarkdownCodeSpansGo(md string) string {
	b := []byte(md)
	n := len(b)
	i := 0
	for i < n {
		if i+3 <= n && md[i:i+3] == "```" {
			nl := strings.IndexByte(md[i+3:], '\n')
			if nl >= 0 {
				bodyStart := i + 3 + nl + 1
				closeIdx := strings.Index(md[bodyStart:], "```")
				if closeIdx >= 0 {
					stop := bodyStart + closeIdx + 3
					for k := i; k < stop; k++ {
						if b[k] != '\n' {
							b[k] = ' '
						}
					}
					i = stop
					continue
				}
			}
		}
		if md[i] == '`' {
			j := i + 1
			for j < n && md[j] != '`' && md[j] != '\n' {
				j++
			}
			if j < n && md[j] == '`' {
				for k := i; k <= j; k++ {
					b[k] = ' '
				}
				i = j + 1
				continue
			}
		}
		i++
	}
	return string(b)
}

func hasUrlSchemePrefixGo(s string) bool {
	colon := strings.IndexByte(s, ':')
	if colon <= 0 {
		return false
	}
	for i := 0; i < colon; i++ {
		c := s[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
			(i > 0 && ((c >= '0' && c <= '9') || c == '+' || c == '-' || c == '.'))
		if !ok {
			return false
		}
	}
	return true
}

func resolveDocMarkdownLinkGo(docRel, rawTarget string) (cleanTarget, resolvedRel string, ok bool) {
	trimmed := strings.TrimSpace(rawTarget)
	if trimmed == "" || strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, "//") {
		return "", "", false
	}
	if hasUrlSchemePrefixGo(trimmed) {
		return "", "", false
	}
	fields := strings.Fields(trimmed)
	if len(fields) == 0 {
		return "", "", false
	}
	withoutTitle := fields[0]
	if qIdx := strings.IndexAny(withoutTitle, "?#"); qIdx >= 0 {
		withoutTitle = withoutTitle[:qIdx]
	}
	cleanTarget = strings.TrimRight(withoutTitle, "/")
	if cleanTarget == "" {
		return "", "", false
	}
	docDir := path.Dir(docRel)
	joined := cleanTarget
	if docDir != "." {
		joined = path.Join(docDir, cleanTarget)
	}
	return cleanTarget, path.Clean(joined), true
}

func collectAllWorkspaceScriptsGo(snap *RepoSnapshot) (bool, map[string]bool, map[string]map[string]bool) {
	rootScripts := make(map[string]bool)
	wsScripts := make(map[string]map[string]bool)

	rawPkg, ok := readSnapBytes(snap, "package.json")
	if !ok {
		return false, rootScripts, wsScripts
	}
	var rootPkg struct {
		Scripts map[string]string `json:"scripts"`
	}
	if err := json.Unmarshal(rawPkg, &rootPkg); err != nil {
		return false, rootScripts, wsScripts
	}
	for k := range rootPkg.Scripts {
		rootScripts[k] = true
	}

	for _, rel := range snap.AllRels {
		if !strings.HasSuffix(rel, "/package.json") {
			continue
		}
		parts := strings.Split(rel, "/")
		if !(len(parts) == 3 && (parts[0] == "packages" || parts[0] == "apps" || parts[0] == "extensions")) &&
			!(len(parts) == 4 && parts[0] == "packages" && parts[1] == "kits") {
			continue
		}
		b, exists := readSnapBytes(snap, rel)
		if !exists {
			continue
		}
		var subPkg struct {
			Name    string            `json:"name"`
			Scripts map[string]string `json:"scripts"`
		}
		if err := json.Unmarshal(b, &subPkg); err != nil {
			continue
		}
		sMap := make(map[string]bool, len(subPkg.Scripts))
		for k := range subPkg.Scripts {
			sMap[k] = true
		}
		dirName := parts[len(parts)-2]
		wsScripts[dirName] = sMap
		if subPkg.Name != "" {
			wsScripts[subPkg.Name] = sMap
		}
	}
	return true, rootScripts, wsScripts
}

func checkDocsDriftGo(snap *RepoSnapshot, violations *[]string) {
	hasRootPkg, rootScripts, wsScripts := collectAllWorkspaceScriptsGo(snap)

	for _, docRel := range docFilesToCheck {
		md, ok := readSnapText(snap, docRel)
		if !ok {
			continue
		}
		lineStarts := buildLineStartsGo(md)
		seenPaths := make(map[string]bool)

		for _, seg := range extractMarkdownCodeSegsWithOffset(md) {
			start := 0
			for i := 0; i <= len(seg.text); i++ {
				if i == len(seg.text) || isDocTokenDelimByte(seg.text[i]) {
					if i > start {
						tok := strings.TrimRight(seg.text[start:i], "/")
						if (tok == "LOCKED_MANIFEST.sha256" || isDocHygieneRelPathToken(tok)) && !seenPaths[tok] {
							seenPaths[tok] = true
							if _, inSnap := snap.ByRel[tok]; !inSnap {
								if _, err := os.Stat(filepath.Join(snap.Root, filepath.FromSlash(tok))); err != nil {
									line, col := offsetToLineColGo(md, lineStarts, seg.offset+start)
									*violations = append(*violations, fmt.Sprintf(
										"%s:%d:%d [DOC_DRIFT] %s -> %q: referenced path does not exist in repository (doc drift). Fix: Update or remove stale path %q in %s to match the current workspace tree.",
										docRel, line, col, docRel, tok, tok, docRel,
									))
								}
							}
						}
					}
					start = i + 1
				}
			}
		}

		maskedMd := maskMarkdownCodeSpansGo(md)
		for _, lm := range mdLinkRe.FindAllStringSubmatchIndex(maskedMd, -1) {
			if lm[2] < 0 {
				continue
			}
			rawTarget := maskedMd[lm[2]:lm[3]]
			cleanTarget, resolvedRel, valid := resolveDocMarkdownLinkGo(docRel, rawTarget)
			if !valid || seenPaths[resolvedRel] || seenPaths[cleanTarget] {
				continue
			}
			seenPaths[resolvedRel] = true
			escapesRoot := resolvedRel == ".." || strings.HasPrefix(resolvedRel, "../")
			exists := false
			if !escapesRoot {
				if _, inSnap := snap.ByRel[resolvedRel]; inSnap {
					exists = true
				} else if _, err := os.Stat(filepath.Join(snap.Root, filepath.FromSlash(resolvedRel))); err == nil {
					exists = true
				}
			}
			if !exists {
				line, col := offsetToLineColGo(md, lineStarts, lm[2])
				*violations = append(*violations, fmt.Sprintf(
					"%s:%d:%d [DOC_DRIFT] %s -> %q: referenced path does not exist in repository (doc drift). Fix: Update or remove stale path %q in %s to match the current workspace tree.",
					docRel, line, col, docRel, cleanTarget, cleanTarget, docRel,
				))
			}
		}

		if !hasRootPkg {
			continue
		}
		seenScripts := make(map[string]bool)
		for _, m := range npmRunWsRe.FindAllStringSubmatchIndex(md, -1) {
			wsName := ""
			if m[2] >= 0 {
				wsName = md[m[2]:m[3]]
			} else if m[12] >= 0 {
				wsName = md[m[12]:m[13]]
			}
			scriptName := ""
			isBareTest := false
			if m[4] >= 0 {
				scriptName = md[m[4]:m[5]]
			} else if m[6] >= 0 {
				scriptName = md[m[6]:m[7]]
				isBareTest = true
			} else if m[8] >= 0 {
				scriptName = md[m[8]:m[9]]
			} else if m[10] >= 0 {
				scriptName = md[m[10]:m[11]]
				isBareTest = true
			}
			if isBareTest && wsName == "" {
				continue
			}
			key := wsName + "::" + scriptName
			if seenScripts[key] {
				continue
			}
			seenScripts[key] = true

			exists := false
			if wsName != "" {
				exists = wsScripts[wsName] != nil && wsScripts[wsName][scriptName]
			} else {
				exists = rootScripts[scriptName]
			}
			if !exists {
				line, col := offsetToLineColGo(md, lineStarts, m[0])
				targetDesc := "package.json"
				if wsName != "" {
					targetDesc = fmt.Sprintf("workspace %q package.json", wsName)
				}
				*violations = append(*violations, fmt.Sprintf(
					"%s:%d:%d [DOC_DRIFT] %s -> \"npm run %s\": referenced npm script does not exist in %s (doc drift). Fix: Reference an existing script in %s or remove the stale command.",
					docRel, line, col, docRel, scriptName, targetDesc, targetDesc,
				))
			}
		}
	}
}

func firstDifferingLineGo(aText, bText string) int {
	aLines := strings.Split(aText, "\n")
	bLines := strings.Split(bText, "\n")
	limit := len(aLines)
	if len(bLines) < limit {
		limit = len(bLines)
	}
	for i := 0; i < limit; i++ {
		if aLines[i] != bLines[i] {
			return i + 1
		}
	}
	return limit + 1
}

func checkHandoffAndDslMirrorsGo(snap *RepoSnapshot, violations *[]string) {
	for _, rel := range snap.AllRels {
		lowerBase := strings.ToLower(path.Base(rel))
		if (strings.HasSuffix(lowerBase, ".md") && strings.Contains(lowerBase, "handoff")) ||
			rel == "docs/OwnClass-v9-Merge-Architecture-Plan.md" {
			*violations = append(*violations, fmt.Sprintf(
				"%s:1:1 [NO_HANDOFF_LOG] Session handoff/changelog prose file %q is forbidden in repository. Fix: Delete the handoff file; rely on Git commit history and archive cross-session retrospectives in the lab notebook repository.",
				rel, rel,
			))
		}
		if strings.HasPrefix(rel, "packages/ownclass-plugins/tests/fixtures/ownclass-samples/") {
			*violations = append(*violations, fmt.Sprintf(
				"%s:1:1 [NO_DUPLICATE_SAMPLES] Duplicate sample fixture %q is forbidden. Fix: Read canonical corpus files directly from root 'samples/{qm,v2}/' so test fixtures never drift.",
				rel, rel,
			))
		}
	}

	for _, pair := range dslMirrorPairs {
		srcRel, mirrorRel := pair[0], pair[1]
		srcBytes, okSrc := readSnapBytes(snap, srcRel)
		mirBytes, okMir := readSnapBytes(snap, mirrorRel)
		if !okSrc || !okMir {
			continue
		}
		if !bytes.Equal(srcBytes, mirBytes) {
			diffLine := firstDifferingLineGo(string(srcBytes), string(mirBytes))
			*violations = append(*violations, fmt.Sprintf(
				"%s:%d:1 [DSL_MIRROR_DRIFT] Published DSL mirror %q drifted from canonical %q at line %d. Fix: Do not hand-edit generated mirrors; run 'npm run gen-spec --workspace @tutor/md-dsl' to regenerate.",
				mirrorRel, diffLine, mirrorRel, srcRel, diffLine,
			))
		}
	}
}

func runHygieneGates(snap *RepoSnapshot) []string {
	var violations []string
	checkHandoffAndDslMirrorsGo(snap, &violations)
	checkDocsDriftGo(snap, &violations)

	for _, relFile := range snap.AllRels {
		if hasDotPathSegment(relFile) || isTestOrFixturePath(relFile) {
			continue
		}
		if !strings.HasPrefix(relFile, "apps/") &&
			!strings.HasPrefix(relFile, "packages/") &&
			!strings.HasPrefix(relFile, "extensions/") {
			continue
		}
		ext := strings.ToLower(path.Ext(relFile))
		switch ext {
		case ".ts", ".tsx", ".mts", ".cts", ".html", ".css":
		default:
			continue
		}
		if (ext == ".ts" || ext == ".tsx" || ext == ".mts" || ext == ".cts") &&
			(strings.HasSuffix(relFile, ".d.ts") || strings.HasSuffix(relFile, ".d.mts") || strings.HasSuffix(relFile, ".d.cts")) {
			continue
		}
		rawText, ok := readSnapText(snap, relFile)
		if !ok {
			continue
		}
		if isProductionTsPath(relFile) && !hasGeneratedMarkFirst5(rawText) {
			scanProdTsHygieneGo(relFile, rawText, &violations)
		}
		scanFrontendExternalCdnGo(relFile, rawText, &violations)
		scanUiEngineeringJargonGo(relFile, rawText, &violations)
	}

	return violations
}
