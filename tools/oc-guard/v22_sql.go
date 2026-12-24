package main

import (
	"regexp"
	"strconv"
	"strings"
)

var (
	v22SQLToken        = regexp.MustCompile(`--[^\n\r]*|/\*[\s\S]*?(?:\*/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|\x60(?:\x60\x60|[^\x60])*\x60|\[[^\]]*\]|\?\d*|[:@$][\p{L}\p{M}\p{N}\p{Pc}$]+|[\p{L}\p{M}\p{N}\p{Pc}$]+|\|\||==|[^\s\v\p{Z}\x{feff}]`)
	v22TableName       = regexp.MustCompile(`(?i)^host_[a-z0-9_]*\??$`)
	v22Catalog         = regexp.MustCompile(`^(?:sqlite_(?:temp_)?(?:master|schema)|pragma_table_list)$`)
	v22TablePragma     = regexp.MustCompile(`^(?:table_info|table_xinfo|table_list|index_list|foreign_key_list|foreign_key_check|integrity_check|quick_check)$`)
	v22EndFrom         = regexp.MustCompile(`^(?:where|group|having|window|order|limit|returning|set|values|union|except|intersect)$`)
	v22AfterTable      = regexp.MustCompile(`^(?:join|left|right|inner|outer|full|cross|natural|on|using|indexed|not|,|;|\()$`)
	v22ExpressionStart = regexp.MustCompile(`^(?:select|distinct|all|where|having|on|and|or|not|when|then|else|case|by|returning)$`)
	v22FunctionName    = regexp.MustCompile(`^(?:[\p{L}_]|$)`)
)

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

// 选择列表与纯常量子查询共用一个投影解析器。表达式整体有效时，末尾名称才是隐式别名。
func (words v22SQL) projection() (*v22SQLWord, string) {
	n := len(words)
	if words.key(n-2) == "as" {
		return words[:n-2].operand(), words.name(n - 1)
	}
	field := words.operand()
	if field != nil || n < 2 || words[n-1].items != nil || words[n-1].slot != 0 {
		return field, ""
	}
	return words[:n-1].operand(), words.name(n - 1)
}

// 只合并可确定的文本。比较仍指向第一段非空字面量或绑定值。
func (words v22SQL) operand() *v22SQLWord {
	for words.key(len(words)-2) == "collate" {
		words = words[:len(words)-2]
	}
	if len(words) == 0 {
		return nil
	}
	if len(words) == 1 {
		if words[0].items != nil {
			return words[0].items.operand()
		}
		return words[0]
	}
	if words.key(0) == "select" {
		start := 1
		if words.key(1) == "distinct" || words.key(1) == "all" {
			start++
		}
		value, _ := words[start:].projection()
		if value != nil && (value.key == "'" || value.slot != 0) {
			return value
		}
		return nil
	}
	for _, word := range words {
		if word.key == "||" {
			return words.concat()
		}
	}
	if len(words) == 2 && words.key(0) == "cast" {
		args := words[1].items
		if args.key(len(args)-2) == "as" && args.key(len(args)-1) == "text" {
			return args[:len(args)-2].operand()
		}
	}
	if end := len(words); (end == 3 || end == 5) && words.key(end-2) == "." {
		token := *words[end-1]
		token.qualifier = words.name(end - 3)
		return &token
	}
	return nil
}

func (words v22SQL) concat() *v22SQLWord {
	var first *v22SQLWord
	var name strings.Builder
	start := 0
	for i := 0; i <= len(words); i++ {
		if i < len(words) && words.key(i) != "||" {
			continue
		}
		part := words[start:i].operand()
		if part == nil {
			return nil
		}
		text := part.name
		if part.key != "'" {
			if part.value.text == "" {
				return nil
			}
			text = part.value.text
		}
		if first == nil && text != "" {
			first = part
		}
		name.WriteString(text)
		start = i + 1
	}
	if first == nil {
		return nil
	}
	result := *first
	if first.slot != 0 {
		result.value.text = name.String()
	} else {
		result.name = name.String()
	}
	return &result
}

type v22Column struct {
	name    string
	catalog bool
}

type v22Relation struct {
	alias   string
	columns []v22Column
}

type v22SQLScope struct {
	parent     *v22SQLScope
	sources    []v22Relation
	projection []v22Column
}

func (scope *v22SQLScope) columnInCatalog(token *v22SQLWord) bool {
	if token == nil || token.key == "'" || token.slot != 0 {
		return false
	}
	name := strings.ToLower(token.name)
	for current := scope; current != nil; current = current.parent {
		matched := false
		for _, source := range current.sources {
			if token.qualifier != "" && token.qualifier != source.alias {
				continue
			}
			matched = true
			for _, column := range source.columns {
				if column.name == name {
					return column.catalog
				}
			}
		}
		// SQLite 在 WHERE 和 ON 中先查原列，找不到时才查本层结果别名。
		if token.qualifier == "" {
			for _, column := range current.projection {
				if column.name == name {
					return column.catalog
				}
			}
		}
		if matched {
			return false
		}
	}
	return false
}

// 括号表组保留原表的可见名称，SELECT 子查询只暴露明确投影的列。
func (words v22SQL) projectedColumns(scope *v22SQLScope) []v22Column {
	var columns []v22Column
	if words.key(0) != "select" {
		return nil
	}
	first := 1
	if words.key(1) == "distinct" || words.key(1) == "all" {
		first++
	}
	for i := first; i <= len(words); i++ {
		if i < len(words) && words.key(i) != "," && words.key(i) != "from" {
			continue
		}
		expr := words[first:i]
		first = i + 1
		field, label := expr.projection()
		if field != nil && field.key == "*" {
			for _, source := range scope.sources {
				if field.qualifier == "" || field.qualifier == source.alias {
					columns = append(columns, source.columns...)
				}
			}
		} else {
			if label == "" && field != nil {
				label = strings.ToLower(field.name)
			}
			columns = append(columns, v22Column{label, scope.columnInCatalog(field)})
		}
		if words.key(i) == "from" {
			break
		}
	}
	return columns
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
		start := left
		for start >= 0 {
			for key(start-1) == "collate" || key(start-1) == "." {
				start -= 2
			}
			// 函数调用的参数括号不能独立作比较值。由 operand 决定整个调用能否静态求值。
			if key(start) == "(" && start > 0 && !v22ExpressionStart.MatchString(key(start-1)) && v22FunctionName.MatchString(key(start-1)) {
				start--
			}
			if key(start-1) != "||" {
				break
			}
			start -= 2
		}
		if start < 0 {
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
		end := right
		for end < len(words) {
			if key(end) == "cast" && key(end+1) == "(" {
				end++
			}
			end++
			for key(end) == "." || key(end) == "collate" {
				end += 2
			}
			if key(end) != "||" {
				break
			}
			end++
		}
		if end > len(words) {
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
type v22CTE struct {
	name   string
	fields []string
	words  v22SQL
}

func (words v22SQL) withClauses(hidden map[string][]v22Column) (map[string][]v22Column, []v22CTE, v22SQL) {
	local := map[string][]v22Column{}
	for name, columns := range hidden {
		local[name] = columns
	}
	key := words.key
	i := 1
	if key(i) == "recursive" {
		i++
	}
	var bodies []v22CTE
	for i < len(words) {
		cte := v22CTE{name: words.name(i)}
		i++
		if key(i) == "(" {
			for _, field := range words[i].items {
				if field.key != "," {
					cte.fields = append(cte.fields, strings.ToLower(field.name))
				}
			}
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
		local[cte.name] = nil
		cte.words = words[i].items
		bodies = append(bodies, cte)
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

// 递归处理括号。先收全当前层的来源，再判断投影和条件。
func (words v22SQL) query(parent *v22SQLScope, hidden map[string][]v22Column, groupFrom bool, found v22SQLMatch) []v22Relation {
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
		return nil
	}
	if key(0) == "with" {
		local, bodies, main := words.withClauses(hidden)
		if len(bodies) > 0 {
			for _, body := range bodies {
				if result := body.words.query(parent, local, false, found); len(result) > 0 {
					columns := result[0].columns
					for j := range columns {
						if j < len(body.fields) {
							columns[j].name = body.fields[j]
						}
					}
					local[body.name] = columns
				}
			}
			return main.query(parent, local, false, found)
		}
	}
	if key(0) == "pragma" {
		words.pragma(found)
	}
	scope := &v22SQLScope{parent: parent}
	consumed := map[int]bool{}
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
			return nil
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
		alias := j + 1
		if key(alias) == "(" {
			alias++
		}
		if key(alias) == "as" {
			alias++
		}
		named := alias < len(words) && !v22EndFrom.MatchString(key(alias)) && !v22AfterTable.MatchString(key(alias))
		if table.items != nil {
			if !source {
				continue
			}
			consumed[j] = true
			group, outer := true, scope
			switch table.items.key(0) {
			case "select", "with", "values":
				group, outer = false, parent
			}
			nested := table.items.query(outer, hidden, group, found)
			// 单表外层命名会替换内层别名，连接组外层命名仍保留各个成员。
			if !named || len(nested) > 1 {
				scope.sources = append(scope.sources, nested...)
			}
			if named {
				relation := v22Relation{alias: name(alias)}
				for _, rel := range nested {
					relation.columns = append(relation.columns, rel.columns...)
				}
				scope.sources = append(scope.sources, relation)
			}
			continue
		}
		origin := name(j)
		columns, local := hidden[origin]
		if !local || qualified || !source && word != "in" {
			found(table)
			columns = nil
			if v22Catalog.MatchString(origin) {
				fields := []string{"type", "name", "tbl_name", "rootpage", "sql"}
				if origin == "pragma_table_list" {
					fields = []string{"schema", "name", "type", "ncol", "wr", "strict"}
				}
				for _, field := range fields {
					columns = append(columns, v22Column{field, field == "name" || field == "tbl_name"})
				}
			}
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
		if source {
			if named {
				origin = name(alias)
			}
			scope.sources = append(scope.sources, v22Relation{origin, columns})
		}
	}
	scope.projection = words.projectedColumns(scope)
	words.checkComparisons(scope, found)
	for i, token := range words {
		if token.items != nil && !consumed[i] {
			token.items.query(scope, hidden, false, found)
		}
	}
	if groupFrom {
		return scope.sources
	}
	return []v22Relation{{columns: scope.projection}}
}

func (parts v22Tokens) checkSQL(call string, bindings []v22Binding, report func(int, string)) {
	sql := parts.joined()
	lower := strings.ToLower(sql)
	if !strings.Contains(lower, "host_") && (len(bindings) == 0 && !strings.Contains(sql, "||") || !strings.Contains(lower, "pragma_") && !strings.Contains(lower, "sqlite_")) {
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
