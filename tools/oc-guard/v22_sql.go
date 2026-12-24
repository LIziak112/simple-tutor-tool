package main

import (
	"regexp"
	"strings"
)

var (
	v22SQLSource     = regexp.MustCompile(`(?i)host_|\+|\$\{`)
	v22Interpolation = regexp.MustCompile(`\\[\s\S]|\$\{([^{}]*)\}`)
	v22SQLToken      = regexp.MustCompile(`--[^\n\r]*|/\*[\s\S]*?(?:\*/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|\x60(?:\x60\x60|[^\x60])*\x60|\[[^\]]*\]|[\p{L}\p{M}\p{N}\p{Pc}$]+|[^\s\v\p{Z}\x{feff}]`)
	v22TableName     = regexp.MustCompile(`(?i)^host_[a-z0-9_]*\??$`)
	v22Catalog       = regexp.MustCompile(`(?i)^sqlite_(?:temp_)?(?:master|schema)$`)
)

type v22Strings map[string]v22Tokens

// 拼接与插值只展开当前作用域里已知的常量。未知值占据原来的 SQL 参数位置。
func (constants v22Strings) stringParts(t v22Token) v22Tokens {
	text := t.text
	if !v22Quoted(text) {
		return constants[text]
	}
	if !strings.ContainsAny(text, "\\$") {
		if len(text) <= 2 {
			return v22Tokens{}
		}
		return v22Tokens{{text[1 : len(text)-1], t.offset + 1}}
	}
	parts := v22Tokens{}
	start := 1
	for _, m := range v22Interpolation.FindAllStringSubmatchIndex(text, -1) {
		if m[2] >= 0 && text[0] != '`' {
			continue
		}
		if m[0] > start {
			parts = append(parts, v22Token{text[start:m[0]], t.offset + start})
		}
		at := t.offset + m[0]
		if m[2] < 0 {
			esc := text[m[0]+1 : m[1]]
			switch esc {
			case "n":
				esc = "\n"
			case "r":
				esc = "\r"
			case "t":
				esc = "\t"
			}
			parts = append(parts, v22Token{esc, at})
		} else {
			expr := v22Tokenize(text[m[2]:m[3]])
			for j := range expr {
				expr[j].offset += t.offset + m[2]
			}
			if value, next := constants.stringExpression(expr, 0); next == len(expr) && next > 0 {
				parts = append(parts, value...)
			} else {
				parts = append(parts, v22Token{"?", at})
			}
		}
		start = m[1]
	}
	if start < len(text)-1 {
		parts = append(parts, v22Token{text[start : len(text)-1], t.offset + start})
	}
	return parts
}

// 常量声明、模板表达式和调用参数共用同一套拼接规则。遇到未知值即停止。
func (constants v22Strings) stringExpression(tokens v22Tokens, start int) (v22Tokens, int) {
	parts, next := v22Tokens{}, start
	for i := start; i < len(tokens); i = next + 1 {
		if tokens.at(i) == "(" {
			group, end := constants.stringExpression(tokens, i+1)
			if end == i+1 || tokens.at(end) != ")" {
				break
			}
			parts = append(parts, group...)
			i = end
		} else {
			value := constants.stringParts(tokens[i])
			if value == nil {
				break
			}
			parts = append(parts, value...)
		}
		next = i + 1
		if tokens.at(next) != "+" {
			break
		}
	}
	return parts, next
}

type v22SQLScope struct {
	from, list, ddl bool
	catalog         map[string]bool
}

// 只把同一条 prepare(...).get(...) 等调用里的位置参数与问号配对。
func (tokens v22Tokens) boundNames(after int, constants v22Strings) v22Tokens {
	if tokens.at(after) != ")" || tokens.at(after+1) != "." || tokens.at(after+3) != "(" {
		return nil
	}
	switch tokens.at(after + 2) {
	case "get", "all", "iterate", "bind", "run":
	default:
		return nil
	}
	var names v22Tokens
	for j := after + 4; j < len(tokens) && tokens.at(j) != ")"; j++ {
		parts, next := constants.stringExpression(tokens, j)
		if next == j {
			next++
		}
		j = next
		if tokens.at(j) != "," && tokens.at(j) != ")" {
			return nil
		}
		var name v22Token
		if len(parts) > 0 {
			name = v22Token{parts.joined(), parts[0].offset}
		}
		names = append(names, name)
		if tokens.at(j) == ")" {
			break
		}
	}
	return names
}

func (parts v22Tokens) joined() string {
	var b strings.Builder
	for _, part := range parts {
		b.WriteString(part.text)
	}
	return b.String()
}

func (parts v22Tokens) checkSQL(tableArgument bool, bindings v22Tokens, report func(int, string)) {
	sql := parts.joined()
	if len(bindings) == 0 && !strings.Contains(strings.ToLower(sql), "host_") {
		return
	}
	var words v22Tokens
	var keys []string
	for _, m := range v22SQLToken.FindAllStringIndex(sql, -1) {
		raw := sql[m[0]:m[1]]
		if strings.HasPrefix(raw, "--") || strings.HasPrefix(raw, "/*") {
			continue
		}
		name, key, offset := raw, strings.ToLower(raw), m[0]
		if len(raw) >= 2 && (v22Quoted(raw) || raw[0] == '[') {
			name, key, offset = raw[1:len(raw)-1], "", offset+1
			if raw[0] == '\'' {
				key = "'"
			}
		}
		words = append(words, v22Token{name, offset})
		keys = append(keys, key)
	}
	key := func(i int) string {
		if i < 0 || i >= len(keys) {
			return ""
		}
		return keys[i]
	}
	parameter := 0
	found := func(i int) {
		for key(i) == "(" {
			i++
		}
		if key(i) == "?" {
			if name := bindings.at(parameter); v22TableName.MatchString(name) {
				report(bindings[parameter].offset, name)
			}
			return
		}
		name := words.at(i)
		if !v22TableName.MatchString(name) {
			return
		}
		offset := words[i].offset
		for _, part := range parts {
			if offset < len(part.text) {
				report(part.offset+offset, name)
				return
			}
			offset -= len(part.text)
		}
	}
	if tableArgument && len(words) == 1 && key(0) != "?" {
		found(0)
	}

	// 每层括号有自己的 FROM 列表。函数参数、子查询和 ORDER BY 的逗号不会开始下一张表。
	var parents []v22SQLScope
	var scope v22SQLScope
	catalogColumn := func(i int) bool {
		if scope.catalog == nil {
			return false
		}
		for key(i) == ")" || key(i-1) == "collate" {
			if key(i) == ")" {
				i--
			} else {
				i -= 2
			}
		}
		if key(i) == "'" || !strings.EqualFold(words.at(i), "name") && !strings.EqualFold(words.at(i), "tbl_name") {
			return false
		}
		return key(i-1) != "." || scope.catalog[strings.ToLower(words.at(i-2))]
	}
	for i, word := range keys {
		if scope.list && (key(i-1) == "(" || key(i-1) == ",") {
			found(i)
		}
		if word == "?" {
			parameter++
		}
		switch word {
		case "(":
			parents = append(parents, scope)
			prev := key(i - 1)
			scope = v22SQLScope{
				catalog: scope.catalog,
				list:    prev == "in" && catalogColumn(i-2),
				from:    scope.from && (prev == "from" || prev == "join" || prev == ","),
			}
			continue
		case ")":
			scope = v22SQLScope{}
			if n := len(parents); n > 0 {
				scope = parents[n-1]
				parents = parents[:n-1]
			}
			continue
		case ";", "select":
			scope = v22SQLScope{}
		case "where", "group", "having", "window", "order", "limit", "returning", "set", "values", "union", "except", "intersect":
			scope.from = false
		case "from":
			if key(i-1) == "distinct" && (key(i-2) == "is" || key(i-2) == "not" && key(i-3) == "is") {
				continue
			}
			scope.from = true
		case "index", "trigger":
			scope.ddl = true
		}
		if (word == "=" || word == "is") && catalogColumn(i-1) {
			j := i + 1
			if key(j) == "=" || key(j) == "not" {
				j++
			}
			if key(j) == "distinct" && key(j+1) == "from" {
				j += 2
			}
			found(j)
		}
		switch word {
		case "pragma_table_info", "pragma_table_xinfo", "table_info", "table_xinfo":
			if key(i+1) == "(" {
				found(i + 2)
			}
		}
		switch word {
		case "from", "join", "into", "update", "references", "table":
		default:
			if !(scope.from && word == ",") && !(scope.ddl && word == "on") {
				continue
			}
		}
		j := i + 1
		if key(j) == "if" {
			if key(j+1) == "not" {
				j += 3
			} else {
				j += 2
			}
		}
		if key(j) == "or" {
			j += 2
		}
		for key(j) == "(" {
			j++
		}
		if key(j+1) == "." {
			j += 2
		}
		if v22Catalog.MatchString(words.at(j)) {
			if scope.catalog == nil {
				scope.catalog = map[string]bool{}
			}
			scope.catalog[strings.ToLower(words.at(j))] = true
			alias := j + 1
			if key(alias) == "as" {
				alias++
			}
			if alias < len(words) {
				scope.catalog[strings.ToLower(words.at(alias))] = true
			}
		}
		found(j)
	}
}

func (tokens v22Tokens) checkTables(add v22Add) {
	scopes := []v22Strings{{}}
	nextDeclaration := -1
	reported := map[v22Token]bool{}
	report := func(offset int, name string) {
		key := v22Token{name, offset}
		if !reported[key] {
			reported[key] = true
			add("HOST_TABLE", offset, name, "sql")
		}
	}
	for i := 0; i < len(tokens); i++ {
		switch tokens.at(i) {
		case "{":
			child := v22Strings{}
			for k, v := range scopes[len(scopes)-1] {
				child[k] = v
			}
			scopes = append(scopes, child)
		case "}":
			if len(scopes) > 1 {
				scopes = scopes[:len(scopes)-1]
			}
		}
		constants := scopes[len(scopes)-1]
		declaration := ""
		if tokens.at(i-1) == "=" {
			name := i - 2
			if tokens.at(i-3) == ":" {
				name = i - 4
			}
			if tokens.at(name-1) == "const" || name == nextDeclaration {
				declaration = tokens.at(name)
				delete(constants, declaration)
			}
		}
		tableArgument := false
		switch tokens.at(i - 2) {
		case "table", "query", "prepare", "exec":
			tableArgument = tokens.at(i-1) == "("
		}
		if declaration == "" && !tableArgument && !v22Quoted(tokens.at(i)) && tokens.at(i+1) != "+" {
			continue
		}
		parts, next := constants.stringExpression(tokens, i)
		if next == i {
			continue
		}
		i = next - 1
		if declaration != "" {
			constants[declaration] = parts
			if tokens.at(i+1) == "," {
				nextDeclaration = i + 2
			}
		}
		var bindings v22Tokens
		if tableArgument {
			bindings = tokens.boundNames(i+1, constants)
		}
		parts.checkSQL(tableArgument, bindings, report)
	}
}
