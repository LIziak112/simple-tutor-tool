package main

import (
	"regexp"
	"strconv"
	"strings"
)

var (
	v22SQLSource     = regexp.MustCompile(`(?i)host_|\+|\$\{`)
	v22Interpolation = regexp.MustCompile(`\\[\s\S]|\$\{([^{}]*)\}`)
	v22SQLToken      = regexp.MustCompile(`--[^\n\r]*|/\*[\s\S]*?(?:\*/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|\x60(?:\x60\x60|[^\x60])*\x60|\[[^\]]*\]|\?\d*|[:@$][\p{L}\p{M}\p{N}\p{Pc}$]+|[\p{L}\p{M}\p{N}\p{Pc}$]+|==|[^\s\v\p{Z}\x{feff}]`)
	v22TableName     = regexp.MustCompile(`(?i)^host_[a-z0-9_]*\??$`)
	v22Catalog       = regexp.MustCompile(`^(?:sqlite_(?:temp_)?(?:master|schema)|pragma_table_list)$`)
	v22TablePragma   = regexp.MustCompile(`^(?:table_info|table_xinfo|table_list|index_list|foreign_key_list|foreign_key_check|integrity_check|quick_check)$`)
	v22EndFrom       = regexp.MustCompile(`^(?:where|group|having|window|order|limit|returning|set|values|union|except|intersect)$`)
	v22AfterTable    = regexp.MustCompile(`^(?:join|left|right|inner|outer|full|cross|natural|on|using|indexed|not|,|;|\()$`)
)

type v22Binding struct {
	key   string
	value v22Token
}

type v22Constant struct {
	parts v22Tokens
	group []v22Binding
}

type v22Strings map[string]v22Constant

// 拼接与插值只展开当前作用域里已知的常量。未知值占据原来的 SQL 参数位置。
func (constants v22Strings) stringParts(t v22Token) v22Tokens {
	text := t.text
	if !v22Quoted(text) {
		return constants[text].parts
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

func (parts v22Tokens) joined() string {
	var b strings.Builder
	for _, part := range parts {
		b.WriteString(part.text)
	}
	return b.String()
}

// 仅展开这次调用的实参。对象的键保留原始大小写，未知表达式仍占用参数位置。
func (tokens v22Tokens) argumentRanges(open int) [][2]int {
	var ranges [][2]int
	depth, start := 0, open+1
	for i := start; i < len(tokens); i++ {
		text := tokens.at(i)
		switch text {
		case "[", "(", "{":
			depth++
		case ",", "]", ")", "}":
			if depth > 0 {
				if text != "," {
					depth--
				}
				continue
			}
			if i > start || text == "," {
				ranges = append(ranges, [2]int{start, i})
			}
			if text != "," {
				return ranges
			}
			start = i + 1
		}
	}
	return ranges
}

func (tokens v22Tokens) readBindings(open int, constants v22Strings) []v22Binding {
	word := tokens.at
	ranges := tokens.argumentRanges(open)
	bindings := []v22Binding{}
	for _, bounds := range ranges {
		start, end := bounds[0], bounds[1]
		first := word(start)
		var binding v22Binding
		if word(open) == "{" {
			if first == "" {
				continue
			}
			binding.key = first
			if v22Quoted(first) && len(first) > 1 {
				binding.key = first[1 : len(first)-1]
			}
			if first == "[" {
				field, next := constants.stringExpression(tokens, start+1)
				if word(next) != "]" {
					continue
				}
				binding.key = field.joined()
				start = next
			}
			if word(start+1) == ":" {
				start += 2
			} else if end != start+1 {
				continue
			}
		} else if start == open+1 {
			if first == "{" || len(ranges) == 1 && first == "[" {
				bindings = append(bindings, tokens.readBindings(start, constants)...)
				continue
			}
			if group := constants[first].group; end == start+1 && group != nil {
				bindings = append(bindings, group...)
				continue
			}
		}
		parts, next := constants.stringExpression(tokens, start)
		if next == end && len(parts) > 0 {
			binding.value = v22Token{parts.joined(), parts[0].offset}
		}
		bindings = append(bindings, binding)
	}
	return bindings
}

func (tokens v22Tokens) boundNames(after int, constants v22Strings) []v22Binding {
	word := tokens.at
	for word(after) == ")" && word(after+1) == "." && word(after+3) == "(" {
		switch word(after + 2) {
		case "get", "all", "iterate", "bind", "run":
			return tokens.readBindings(after+3, constants)
		case "raw", "pluck":
			after += 4
			if word(after) != ")" {
				after++
			}
		default:
			return nil
		}
	}
	return nil
}

type v22SQLWord struct {
	key, name, qualifier string
	offset, slot         int
	value                v22Token
	items                v22SQL
}

type v22SQL []*v22SQLWord

func (words v22SQL) key(i int) string {
	if i < 0 || i >= len(words) {
		return ""
	}
	return words[i].key
}

func (words v22SQL) name(i int) string {
	if i < 0 || i >= len(words) {
		return ""
	}
	return strings.ToLower(words[i].name)
}

// SQLite 先给每个占位符编号。项目驱动先绑定对象，再用位置值覆盖匿名和 ?NNN 槽。
func v22SQLGroups(sql string, bindings []v22Binding) v22SQL {
	var root v22SQL
	stack := []*v22SQL{&root}
	slots := map[int]string{}
	names := map[string]int{}
	var parameters v22SQL
	largest := 0
	for _, m := range v22SQLToken.FindAllStringIndex(sql, -1) {
		raw := sql[m[0]:m[1]]
		if strings.HasPrefix(raw, "--") || strings.HasPrefix(raw, "/*") {
			continue
		}
		if raw == ")" {
			if len(stack) > 1 {
				stack = stack[:len(stack)-1]
			}
			continue
		}
		token := &v22SQLWord{name: raw, key: strings.ToLower(raw), offset: m[0]}
		if len(raw) >= 2 && (v22Quoted(raw) || raw[0] == '[') {
			token.name = raw[1 : len(raw)-1]
			token.key = ""
			token.offset++
			if raw[0] == '\'' {
				token.key = "'"
			}
		}
		group := stack[len(stack)-1]
		*group = append(*group, token)
		if raw == "(" {
			token.items = v22SQL{}
			stack = append(stack, &token.items)
		} else if raw[0] == '?' || len(raw) > 1 && strings.ContainsAny(raw[:1], ":@$") {
			slot := names[raw]
			if raw[0] == '?' {
				slot, _ = strconv.Atoi(raw[1:])
			}
			if slot == 0 {
				slot = largest + 1
			}
			if slot > largest {
				largest = slot
			}
			if raw != "?" && slots[slot] == "" {
				slots[slot] = raw
				names[raw], names[raw[1:]] = slot, slot
			}
			token.slot = slot
			parameters = append(parameters, token)
		}
	}
	values := map[int]v22Token{}
	position := 0
	for _, binding := range bindings {
		if binding.key != "" {
			values[names[binding.key]] = binding.value
		} else {
			position++
			for slots[position] != "" && slots[position][0] != '?' {
				position++
			}
			values[position] = binding.value
		}
	}
	for _, token := range parameters {
		token.value = values[token.slot]
	}
	return root
}

// 仅剥去包住整个操作数的括号和排序规则。保留列的限定名，不把普通列当成字符串值。
func (words v22SQL) operand() *v22SQLWord {
	for words.key(len(words)-2) == "collate" {
		words = words[:len(words)-2]
	}
	if len(words) == 1 {
		if words[0].items != nil {
			return words[0].items.operand()
		}
		return words[0]
	}
	if end := len(words); (end == 3 || end == 5) && words.key(end-2) == "." {
		token := *words[end-1]
		token.qualifier = words.name(end - 3)
		return &token
	}
	return nil
}

type v22SQLScope struct {
	parent  *v22SQLScope
	sources map[string]string
}

func (scope *v22SQLScope) columnInCatalog(token *v22SQLWord) bool {
	if token == nil || token.key == "'" {
		return false
	}
	column := strings.ToLower(token.name)
	if column != "name" && column != "tbl_name" {
		return false
	}
	matches := func(source string) bool {
		return v22Catalog.MatchString(source) && (source != "pragma_table_list" || column == "name")
	}
	for current := scope; current != nil; current = current.parent {
		if token.qualifier != "" {
			if source, ok := current.sources[token.qualifier]; ok {
				return matches(source)
			}
		} else if len(current.sources) > 0 {
			for _, source := range current.sources {
				if matches(source) {
					return true
				}
			}
			return false
		}
	}
	return false
}

type v22SQLMatch func(*v22SQLWord)

func (found v22SQLMatch) literal(token *v22SQLWord) {
	if token != nil && (token.key == "'" || token.slot != 0) {
		found(token)
	}
}

func (words v22SQL) checkComparisons(scope *v22SQLScope, found v22SQLMatch) {
	key := words.key
	for i, token := range words {
		op := token.key
		switch op {
		case "=", "==", "is", "in", "like", "glob":
		default:
			continue
		}
		left := i - 1
		if key(left) == "not" {
			left--
		}
		for key(left-1) == "collate" {
			left -= 2
		}
		start := left
		if key(left-1) == "." {
			start -= 2
		}
		if start < 0 || key(start-1) == "|" {
			continue
		}
		a := words[start : left+1].operand()
		if op == "in" {
			if key(i+1) != "(" || !scope.columnInCatalog(a) {
				continue
			}
			list := words[i+1].items
			first := 0
			for j := 0; j <= len(list); j++ {
				if j == len(list) || list.key(j) == "," {
					found.literal(list[first:j].operand())
					first = j + 1
				}
			}
			continue
		}
		right := i + 1
		if op == "is" && key(right) == "not" {
			right++
		}
		if op == "is" && key(right) == "distinct" && key(right+1) == "from" {
			right += 2
		}
		end := right + 1
		for key(end) == "." {
			end += 2
		}
		if end > len(words) || key(end) == "|" {
			continue
		}
		b := words[right:end].operand()
		if scope.columnInCatalog(a) {
			found.literal(b)
		}
		if scope.columnInCatalog(b) {
			found.literal(a)
		}
	}
}

// CTE 的列名和查询体都用括号包裹。先登记所有局部名称，限定库名的访问仍直达物理表。
func (words v22SQL) withClauses(hidden map[string]bool) (map[string]bool, []v22SQL, v22SQL) {
	local := map[string]bool{}
	for name := range hidden {
		local[name] = true
	}
	key := words.key
	i := 1
	if key(i) == "recursive" {
		i++
	}
	var bodies []v22SQL
	for i < len(words) {
		cte := words.name(i)
		i++
		if key(i) == "(" {
			i++
		}
		if key(i) != "as" {
			break
		}
		i++
		if key(i) == "not" {
			i++
		}
		if key(i) == "materialized" {
			i++
		}
		if key(i) != "(" {
			break
		}
		local[cte] = true
		bodies = append(bodies, words[i].items)
		i++
		if key(i) != "," {
			break
		}
		i++
	}
	return local, bodies, words[i:]
}

func (words v22SQL) pragma(found v22SQLMatch) {
	key := words.key
	i := 0
	if key(i) == "pragma" {
		i++
	}
	if key(i+1) == "." {
		i += 2
	}
	if v22TablePragma.MatchString(words.name(i)) {
		if key(i+1) == "=" && i+2 < len(words) {
			found(words[i+2])
		} else if key(i+1) == "(" {
			found(words[i+1].items.operand())
		}
	}
}

// 递归处理括号，但只让当前查询的 FROM、JOIN 和同名 CTE 影响本层。先收全来源再判断投影和条件。
func (words v22SQL) query(parent *v22SQLScope, hidden map[string]bool, groupFrom bool, found v22SQLMatch) {
	key, name := words.key, words.name
	first := 0
	for i, w := range words {
		if w.key == ";" {
			if i > first {
				words[first:i].query(parent, hidden, false, found)
			}
			first = i + 1
		}
	}
	if first > 0 {
		words[first:].query(parent, hidden, false, found)
		return
	}
	if key(0) == "with" {
		local, bodies, main := words.withClauses(hidden)
		if len(bodies) > 0 {
			for _, body := range bodies {
				body.query(parent, local, false, found)
			}
			main.query(parent, local, false, found)
			return
		}
	}
	if key(0) == "pragma" {
		words.pragma(found)
	}
	scope := &v22SQLScope{parent: parent, sources: map[string]string{}}
	joined := map[int]bool{}
	from, ddl := groupFrom, false
	start := 0
	if groupFrom {
		start = -1
	}
	for i := start; i < len(words); i++ {
		word := key(i)
		if v22EndFrom.MatchString(word) {
			from = false
		}
		switch word {
		case "union", "except", "intersect":
			words[:i].query(parent, hidden, false, found)
			words[i+1:].query(parent, hidden, false, found)
			return
		case "from":
			if key(i-1) == "distinct" && (key(i-2) == "is" || key(i-2) == "not" && key(i-3) == "is") {
				continue
			}
			from = true
		case "index", "trigger":
			ddl = true
		}
		source := i < 0 || word == "from" || word == "join" || from && word == ","
		switch word {
		case "in", "into", "update", "references", "table":
		default:
			if !source && !(ddl && word == "on") {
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
		qualified := key(j+1) == "."
		if qualified {
			j += 2
		}
		if j >= len(words) {
			continue
		}
		table := words[j]
		origin := name(j)
		local := !qualified && (source || word == "in") && hidden[origin]
		if table.items != nil {
			if !source {
				continue
			}
			switch table.items.key(0) {
			case "select", "with", "values":
			default:
				joined[j] = true
			}
			origin = ""
			if inner := table.items.operand(); inner != nil {
				origin = strings.ToLower(inner.name)
				local = inner.qualifier == "" && hidden[origin]
			}
		} else if !local {
			found(table)
			if strings.HasPrefix(origin, "pragma_") && v22TablePragma.MatchString(origin[7:]) && key(j+1) == "(" {
				args := words[j+1].items
				for k, arg := range args {
					if arg.key == "," {
						args = args[:k]
						break
					}
				}
				found.literal(args.operand())
			}
		}
		if !source {
			continue
		}
		alias := j + 1
		if key(alias) == "(" {
			alias++
		}
		if key(alias) == "as" {
			alias++
		}
		label := origin
		if alias < len(words) && !v22EndFrom.MatchString(key(alias)) && !v22AfterTable.MatchString(key(alias)) {
			label = name(alias)
		}
		if local {
			origin = ""
		}
		scope.sources[label] = origin
	}
	words.checkComparisons(scope, found)
	for i, token := range words {
		if token.items != nil {
			token.items.query(scope, hidden, joined[i], found)
		}
	}
}

func (parts v22Tokens) checkSQL(call string, bindings []v22Binding, report func(int, string)) {
	sql := parts.joined()
	lower := strings.ToLower(sql)
	if !strings.Contains(lower, "host_") && (len(bindings) == 0 || !strings.Contains(lower, "pragma_") && !strings.Contains(lower, "sqlite_")) {
		return
	}
	found := func(token *v22SQLWord) {
		if token == nil {
			return
		}
		if token.slot != 0 {
			if value := token.value; v22TableName.MatchString(value.text) {
				report(value.offset, value.text)
			}
			return
		}
		if !v22TableName.MatchString(token.name) {
			return
		}
		offset := token.offset
		for _, part := range parts {
			if offset < len(part.text) {
				report(part.offset+offset, token.name)
				return
			}
			offset -= len(part.text)
		}
	}
	words := v22SQLGroups(sql, bindings)
	if call != "" && len(words) == 1 && words[0].slot == 0 {
		found(words[0])
	}
	if call == "pragma" {
		words.pragma(found)
	}
	words.query(nil, nil, false, found)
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
		if tokens.at(i) == "}" && len(scopes) > 1 {
			scopes = scopes[:len(scopes)-1]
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
				if tokens.at(i) == "{" || tokens.at(i) == "[" {
					constants[declaration] = v22Constant{group: tokens.readBindings(i, constants)}
				}
			}
		}
		if tokens.at(i) == "{" {
			child := v22Strings{}
			for k, v := range constants {
				child[k] = v
			}
			scopes = append(scopes, child)
		}
		call := ""
		switch tokens.at(i - 2) {
		case "table", "query", "prepare", "exec", "pragma":
			if tokens.at(i-1) == "(" {
				call = tokens.at(i - 2)
			}
		}
		if declaration == "" && call == "" && !v22Quoted(tokens.at(i)) && tokens.at(i+1) != "+" {
			continue
		}
		parts, next := constants.stringExpression(tokens, i)
		if next == i {
			continue
		}
		i = next - 1
		if declaration != "" {
			constants[declaration] = v22Constant{parts: parts}
			if tokens.at(i+1) == "," {
				nextDeclaration = i + 2
			}
		}
		var bindings []v22Binding
		if call != "" {
			bindings = tokens.boundNames(i+1, constants)
		}
		parts.checkSQL(call, bindings, report)
	}
}
