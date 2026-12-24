package main

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

type v22Issue struct {
	Reason      string `json:"reason"`
	File        string `json:"file"`
	Line        int    `json:"line"`
	Column      int    `json:"column"`
	Target      string `json:"target"`
	Kind        string `json:"kind"`
	ExitPackage string `json:"exitPackage"`
	Fix         string `json:"fix"`
}

type v22Report struct {
	Reason     string     `json:"reason"`
	Scanned    int        `json:"scanned"`
	Files      []string   `json:"files"`
	Manifests  []string   `json:"manifests"`
	Violations []v22Issue `json:"violations"`
}

var v22Layers = []string{
	"packages/ownclass-l0", "packages/ownclass-l1", "packages/ownclass-l2",
	"packages/ownclass-l3", "packages/ownclass-l4",
}

// 门户和客户端必须分别有生产源码。扫描整个前端和共享包也能发现相邻目录里的旧调用。
var v22Required = append(v22Layers,
	"packages/authority-store/v22", "packages/workspace-shell/src", "packages/kits/ink-kit/src",
	"apps/server/v22", "apps/web/src/portals", "apps/web/src/portals/clients", "apps/web/src/kernel",
	"apps/web/src/features/ink", "apps/web/src/v22", "apps/web/src/App.tsx", "apps/web/src/main.tsx",
)
var v22Roots = append(v22Layers,
	"packages/authority-store", "packages/workspace-shell", "packages/kits/ink-kit",
	"packages/contract/src", "packages/grading/src", "packages/md-dsl/src",
	"apps/server/v22", "apps/web/src",
)

var (
	v22Ignored     = regexp.MustCompile(`^(?:node_modules|dist|build|coverage|tests?|__tests__|fixtures|__fixtures__|__mocks__|__snapshots__)$`)
	v22TestFile    = regexp.MustCompile(`\.(?:test|spec)\.`)
	v22Declaration = regexp.MustCompile(`\.d\.[cm]?ts$`)

	v22ManifestKey = regexp.MustCompile(`"([^"\r\n]+)"\s*:`)
	v22Legacy      = regexp.MustCompile(`(?:^|/)(?:@learning-kernel/|(?:v22-migrator-|migrate-v[23]-)[\w.-]+|(?:@ownclass/(?:plugins|web-sdk|authority-store-legacy)|kernel-core|kernel-runtime|ownclass-plugins|ownclass-web-sdk|annotation-store|cognitive-core|portal-compat-routes)(?:[./]|$))`)
	v22Layer       = regexp.MustCompile(`(?:^|/)(?:@ownclass/l|ownclass-l)([0-4])(?:[./]|$)`)
	v22Frontend    = regexp.MustCompile(`^(?:apps/web/|packages/(?:workspace-shell|kits/))`)
	v22Persistence = regexp.MustCompile(`(?:^|/)(?:apps/server|@ownclass/server|authority-store|better-sqlite3|node:sqlite)(?:[./]|$)`)
	v22UI          = regexp.MustCompile(`(?:^|/)(?:workspace-shell|ink-kit|apps/web)(?:[./]|$)`)
)

var v22Fixes = map[string]string{
	"EMPTY":      "补齐该位置的生产源码，测试、声明和构建产物不能替代。",
	"LEGACY":     "改用 v2.2 契约与适配器，移除旧包、旧路由或迁移器引用。",
	"REVERSE":    "按 L4 到 L0 单向依赖，前端经服务端访问存储，动态导入使用固定路径。",
	"HOST_TABLE": "只在独立迁移器读取旧表，运行时改读双库中的原生数据。",
}

var v22Owners = []struct {
	pattern *regexp.Regexp
	owner   string
}{
	{regexp.MustCompile(`(?i)teacher|grading`), "P10"},
	{regexp.MustCompile(`(?i)mcp`), "P30"},
	{regexp.MustCompile(`ai[-_]|AiCompanion`), "P31"},
	{regexp.MustCompile(`(?i)ink|annotation|scratchpad|toolmount`), "P27"},
	{regexp.MustCompile(`/portals/|/(?:App|main)\.tsx$`), "P23"},
	{regexp.MustCompile(`/kernel/`), "P26"},
}

func v22ExitPackage(file, reason string) string {
	if reason == "HOST_TABLE" {
		return "P13"
	}
	if reason != "LEGACY" {
		return ""
	}
	for _, item := range v22Owners {
		if item.pattern.MatchString(file) {
			return item.owner
		}
	}
	return "UNASSIGNED"
}

func v22Dependency(file, spec string) string {
	clean, _, _ := strings.Cut(strings.ReplaceAll(spec, "\\", "/"), "?")
	clean, _, _ = strings.Cut(clean, "#")
	target := path.Clean(clean)
	if strings.HasPrefix(clean, ".") {
		target = path.Join(path.Dir(file), clean)
	}
	if v22Legacy.MatchString(target) || v22Legacy.MatchString(clean) ||
		strings.HasPrefix(target, "apps/server/src/") || strings.HasPrefix(target, "apps/server/dist/") {
		return "LEGACY"
	}
	layer, to := v22Layer.FindStringSubmatch(file), v22Layer.FindStringSubmatch(target)
	if layer != nil && (to != nil && to[1] > layer[1] || strings.Contains("/"+target, "/apps/") ||
		v22UI.MatchString(target) || v22Persistence.MatchString(target)) {
		return "REVERSE"
	}
	if v22Frontend.MatchString(file) && (v22Persistence.MatchString(target) || to != nil && to[1] > "0") {
		return "REVERSE"
	}
	if strings.HasPrefix(file, "apps/server/v22/") && v22UI.MatchString(target) {
		return "REVERSE"
	}
	return ""
}

// token 和拼接后的字符串片段都记录原始字节偏移，列号在输出时统一换算成字符数。
type v22Token struct {
	text   string
	offset int
}

type v22Tokens []v22Token

func (tokens v22Tokens) at(i int) string {
	if i < 0 || i >= len(tokens) {
		return ""
	}
	return tokens[i].text
}

type v22Add func(reason string, offset int, target, kind string)

var (
	v22Literal      = regexp.MustCompile(`^(?://[^\r\n\x{2028}\x{2029}]*|/\*[\s\S]*?\*/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60)`)
	v22RegexLiteral = regexp.MustCompile(`^/(?:\\.|[^\r\n/\\\[]|\[(?:\\.|[^\r\n\\\]])*\])+/[\w$]*`)
	v22RegexPrefix  = regexp.MustCompile(`^(?:[=(!,:\[|&?{};*%^~+-]|return|typeof|instanceof|in|of|void|delete|throw|new|case|yield|await|else|do)$`)
)

// 静态模块路径和 SQL 文本共用字面量解码，调用方仍使用原文偏移。
func v22DecodeEscape(raw string) string {
	code := raw[1:]
	switch code {
	case "\n", "\r", "\r\n", "\u2028", "\u2029":
		return ""
	case "0":
		return "\x00"
	case "b":
		return "\b"
	case "f":
		return "\f"
	case "n":
		return "\n"
	case "r":
		return "\r"
	case "t":
		return "\t"
	case "v":
		return "\v"
	}
	if len(code) == 11 && code[0] == 'u' && code[5] == '\\' {
		hi, _ := strconv.ParseUint(code[1:5], 16, 16)
		lo, _ := strconv.ParseUint(code[7:], 16, 16)
		return string(utf16.DecodeRune(rune(hi), rune(lo)))
	}
	if len(code) > 1 && (code[0] == 'x' || code[0] == 'u') {
		point, err := strconv.ParseUint(strings.Trim(code[1:], "{}"), 16, 32)
		if err == nil && point <= utf8.MaxRune {
			return string(rune(point))
		}
	}
	return code
}

func v22Quoted(s string) bool {
	return len(s) > 0 && (s[0] == '\'' || s[0] == '"' || s[0] == '`')
}

func v22WordSize(s string) int {
	if isIdentByte(s[0]) {
		return 1
	}
	if s[0] < utf8.RuneSelf {
		return 0
	}
	ch, size := utf8.DecodeRuneInString(s)
	if unicode.IsLetter(ch) || unicode.IsNumber(ch) || unicode.IsMark(ch) || unicode.Is(unicode.Pc, ch) || ch == '\u200c' || ch == '\u200d' {
		return size
	}
	return 0
}

// 保留原文偏移，注释、正则和普通字符串中的 import 不构成依赖。
func v22Tokenize(src string) v22Tokens {
	var tokens v22Tokens
	for i := 0; i < len(src); {
		start := i
		if isWsByte(src[i]) {
			i++
			continue
		}
		if src[i] == '/' || src[i] == '\'' || src[i] == '"' || src[i] == '`' {
			if text := v22Literal.FindString(src[i:]); text != "" {
				i += len(text)
				if !strings.HasPrefix(text, "//") && !strings.HasPrefix(text, "/*") {
					tokens = append(tokens, v22Token{text, start})
				}
				continue
			}
			if src[i] == '/' && (len(tokens) == 0 || v22RegexPrefix.MatchString(tokens.at(len(tokens)-1))) {
				if literal := v22RegexLiteral.FindString(src[i:]); literal != "" {
					i += len(literal)
					tokens = append(tokens, v22Token{"//", start})
					continue
				}
			}
		}
		for i < len(src) {
			n := v22WordSize(src[i:])
			if n == 0 {
				break
			}
			i += n
		}
		if i == start {
			ch, n := utf8.DecodeRuneInString(src[i:])
			i += n
			if unicode.Is(unicode.Z, ch) || ch == '\ufeff' {
				continue
			}
		}
		tokens = append(tokens, v22Token{src[start:i], start})
	}
	return tokens
}

// 只读当前声明的默认绑定、命名空间或具名列表，不越过无分号的下一条语句。
func (tokens v22Tokens) fromIndex(i int) int {
	if tokens.at(i) == "type" && tokens.at(i+1) != "from" && tokens.at(i+1) != "," {
		i++
	}
	if tokens.at(i) != "*" && tokens.at(i) != "{" {
		i++
		if tokens.at(i) == "," {
			i++
		}
	}
	switch tokens.at(i) {
	case "*":
		if tokens.at(i+1) == "as" {
			i += 3
		} else {
			i++
		}
	case "{":
		for i < len(tokens) && tokens.at(i) != "}" {
			i++
		}
		i++
	}
	if tokens.at(i) == "from" && v22Quoted(tokens.at(i+1)) {
		return i
	}
	return -1
}

func (tokens v22Tokens) typeClause(start, end int) bool {
	if tokens.at(start) == "type" {
		return end > start+1 && tokens.at(start+1) != ","
	}
	if tokens.at(start) != "{" || end <= start+2 {
		return false
	}
	for i := start + 1; i < end-1; i++ {
		if tokens.at(i-1) != "{" && tokens.at(i-1) != "," {
			continue
		}
		next := tokens.at(i + 1)
		if tokens.at(i) != "type" || next == "as" || next == "," || next == "}" {
			return false
		}
	}
	return true
}

// 只沿当前表达式和它的外层声明回溯。跳过完整的兄弟成员、函数参数和泛型实参。
func (tokens v22Tokens) typeImport(i int) bool {
	word := tokens.at
	if word(i) == "require" {
		return word(i-1) == "=" && word(i-3) == "type" && word(i-4) == "import"
	}
	pairs := map[string]string{")": "(", "]": "[", "}": "{", ">": "<"}
	opener := func(j int) int {
		close := word(j)
		open := pairs[close]
		if open == "" || close == ">" && word(j-1) == "=" {
			return j
		}
		depth := 1
		for k := j - 1; k >= 0; k-- {
			if word(k) == close && !(close == ">" && word(k-1) == "=") {
				depth++
			}
			if word(k) == open {
				depth--
				if depth == 0 {
					return k
				}
			}
		}
		return j
	}
	// 只有后面配对的 > 才能把当前引用放进类型参数。值比较里的 < 不跨语句生效。
	generic := func(start int) bool {
		depth, nested := 1, 0
		for k := start + 1; k < len(tokens); k++ {
			switch word(k) {
			case "{", "[", "(":
				nested++
			case "}", "]", ")":
				nested--
				if nested < 0 {
					return false
				}
			case ";":
				if nested == 0 {
					return false
				}
			case "<":
				depth++
			case ">":
				if word(k-1) != "=" {
					depth--
					if depth == 0 {
						return k > i
					}
				}
			}
		}
		return false
	}
	container := func(j int) int {
		for k := j - 1; k >= 0; k = opener(k) - 1 {
			switch word(k) {
			case "{", "[", "(":
				return k
			case "<":
				if generic(k) {
					return k
				}
			}
		}
		return -1
	}
	var annotation, method, branch bool
	for j := i - 1; j >= 0; j-- {
		token := word(j)
		switch token {
		case ">":
			if word(j-1) == "=" {
				if word(j-2) != ")" {
					return false
				}
				j--
			} else {
				j = opener(j)
			}
		case "=":
			name := j - 1
			if word(name) == ">" {
				name = opener(name) - 1
			}
			return method || word(name-1) == "type" || word(container(j)) == "<"
		case ":":
			annotation = true
			method = word(j-1) == ")"
		case "|", "&", "?":
			if word(j-1) == token {
				return false
			}
			if token == "?" && word(j+1) != ":" && !(method && word(j+1) == "(") {
				annotation, method, branch = false, false, true
			}
		case ",", ";":
			j = container(j)
			if j < 0 {
				return annotation
			}
			j++
		case "{", "(", "[":
			if method || token == "(" && annotation {
				return true
			}
			if token == "{" && (!annotation || word(j-1) == ")") {
				return false
			}
			annotation = false
		case "<":
			if generic(j) {
				return true
			}
		case "extends":
			if branch {
				return true
			}
		case "as", "satisfies":
			if !branch {
				return true
			}
		case "keyof", "implements", "interface", "class":
			return true
		case "function", "const", "let", "var", "return", "throw", "await", "yield", "default":
			return annotation
		default:
			j = opener(j)
		}
	}
	return annotation
}

func (tokens v22Tokens) checkModules(file, src string, add v22Add) {
	for i, t := range tokens {
		if t.text != "import" && t.text != "export" && t.text != "require" {
			continue
		}
		j := i + 1
		isType := false
		if tokens.at(j) == "(" {
			if t.text == "export" {
				continue
			}
			j++
			depth, end := 1, j
			for end < len(tokens) {
				switch tokens.at(end) {
				case "(":
					depth++
				case ")":
					depth--
				}
				if depth == 0 {
					break
				}
				end++
			}
			arg := tokens.at(j)
			if !v22Quoted(arg) || (arg[0] == '`' && strings.Contains(arg, "${")) ||
				(end != j+1 && tokens.at(j+1) != ",") {
				stop := len(src)
				if end < len(tokens) {
					stop = tokens[end].offset
				}
				add("REVERSE", t.offset, strings.TrimSpace(src[tokens[i+1].offset+1:stop]), "runtime")
				continue
			}
			isType = tokens.typeImport(i)
		} else {
			if t.text == "require" {
				continue
			}
			if !v22Quoted(tokens.at(j)) {
				j = tokens.fromIndex(j)
				if j < 0 {
					continue
				}
				isType = tokens.typeClause(i+1, j)
				j++
			}
		}
		literal := tokens.at(j)
		if len(literal) < 2 {
			continue
		}
		spec := literal[1 : len(literal)-1]
		if strings.Contains(spec, "\\") {
			spec = v22Strings{}.stringParts(tokens[j]).joined()
		}
		if reason := v22Dependency(file, spec); reason != "" {
			kind := "runtime"
			if isType {
				kind = "type"
			}
			add(reason, tokens[j].offset+1, spec, kind)
		}
	}
}

func (r *v22Report) checkSource(file, src string) bool {
	add := func(reason string, offset int, target, kind string) {
		prefix := src[:offset]
		line := strings.Count(prefix, "\n") + 1
		column := utf8.RuneCountInString(prefix[strings.LastIndexByte(prefix, '\n')+1:]) + 1
		r.Violations = append(r.Violations, v22Issue{reason, file, line, column, target, kind, v22ExitPackage(file, reason), v22Fixes[reason]})
	}
	if strings.HasSuffix(file, ".json") {
		for _, m := range v22ManifestKey.FindAllStringSubmatchIndex(src, -1) {
			spec := src[m[2]:m[3]]
			if reason := v22Dependency(file, spec); reason != "" {
				add(reason, m[2], spec, "manifest")
			}
		}
		return false
	}
	return v22CheckScript(file, src, add)
}

var v22EmbeddedCode = regexp.MustCompile(`(?i)import|require|host_`)

func v22CheckScript(file, src string, add v22Add) bool {
	tokens := v22Tokenize(src)
	tokens.checkModules(file, src, add)
	if v22SQLSource.MatchString(src) {
		tokens.checkTables(add)
	}
	// 模板的文本和表达式分开检查，表达式中仍可能调用 require 或执行查询。
	for _, token := range tokens {
		if token.text[0] != '`' || !v22EmbeddedCode.MatchString(token.text) {
			continue
		}
		for _, m := range v22Interpolation.FindAllStringSubmatchIndex(token.text, -1) {
			if m[2] < 0 || m[2] == m[3] {
				continue
			}
			base := token.offset + m[2]
			v22CheckScript(file, token.text[m[2]:m[3]], func(reason string, offset int, target, kind string) {
				add(reason, base+offset, target, kind)
			})
		}
	}
	return len(tokens) > 0
}

func isV22Path(file string) bool {
	for _, dir := range v22Roots {
		if strings.HasPrefix(file, dir+"/") {
			return true
		}
	}
	return false
}

func scanV22(root string, requireNonEmpty bool) (v22Report, error) {
	r := v22Report{Files: []string{}, Manifests: []string{}, Violations: []v22Issue{}}
	covered := make(map[string]bool)
	for _, dir := range v22Roots {
		base := filepath.Join(root, dir)
		err := filepath.WalkDir(base, func(file string, d fs.DirEntry, err error) error {
			if err != nil {
				if file == base && os.IsNotExist(err) {
					return nil
				}
				return err
			}
			if d.IsDir() {
				if strings.HasPrefix(d.Name(), ".") || v22Ignored.MatchString(d.Name()) {
					return filepath.SkipDir
				}
				return nil
			}
			if !d.Type().IsRegular() || strings.HasPrefix(d.Name(), ".") {
				return nil
			}
			rel, err := filepath.Rel(root, file)
			if err != nil {
				return err
			}
			rel = filepath.ToSlash(rel)
			if isCodePath(rel) && !v22TestFile.MatchString(d.Name()) {
				r.Files = append(r.Files, rel)
			} else if d.Name() == "package.json" {
				r.Manifests = append(r.Manifests, rel)
			} else {
				return nil
			}
			data, err := os.ReadFile(file)
			if err != nil {
				return err
			}
			hasCode := r.checkSource(rel, string(data))
			if hasCode && !v22Declaration.MatchString(rel) {
				for _, key := range v22Required {
					if key == "apps/web/src/portals" && strings.HasPrefix(rel, key+"/clients/") {
						continue
					}
					if hasPrefixSegment(rel, key) {
						covered[key] = true
					}
				}
			}
			return nil
		})
		if err != nil {
			return r, err
		}
	}
	if requireNonEmpty {
		for _, key := range v22Required {
			if !covered[key] {
				r.Violations = append(r.Violations, v22Issue{"EMPTY", key, 1, 1, key, "source", "", v22Fixes["EMPTY"]})
			}
		}
	}
	r.Scanned = len(r.Files)
	sort.Strings(r.Files)
	sort.Strings(r.Manifests)
	sort.SliceStable(r.Violations, func(i, j int) bool {
		a, b := r.Violations[i], r.Violations[j]
		if a.File != b.File {
			return a.File < b.File
		}
		if a.Line != b.Line {
			return a.Line < b.Line
		}
		return a.Column < b.Column
	})
	if len(r.Violations) > 0 {
		r.Reason = r.Violations[0].Reason
	}
	return r, nil
}

func checkV22(root string) {
	report, err := scanV22(root, true)
	if err == nil {
		err = json.NewEncoder(os.Stdout).Encode(report)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	if report.Reason != "" {
		os.Exit(1)
	}
}
