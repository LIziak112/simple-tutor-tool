package main

import (
	"regexp"
	"strings"
)

var v22EscapePattern = regexp.MustCompile(`\\(?:u[dD][89aAbB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}|u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\})|x[\da-fA-F]{2}|\r\n|[\s\S])`)

type v22Binding struct {
	key   string
	value v22Token
}

type v22Constant struct {
	parts     v22Tokens
	group     []v22Binding
	statement v22Tokens
}

type v22Strings struct {
	values    map[string]v22Constant
	templates v22Templates
}

func (constants v22Strings) clone() v22Strings {
	scope := v22Strings{make(map[string]v22Constant, len(constants.values)), constants.templates}
	for k, v := range constants.values {
		scope.values[k] = v
	}
	return scope
}

// 拼接与插值只展开当前作用域里已知的常量。未知值占据原来的 SQL 参数位置。
func (constants v22Strings) stringParts(t v22Token) v22Tokens {
	text := t.text
	if !v22Quoted(text) {
		return constants.values[text].parts
	}
	var expressions []v22Expression
	if text[0] == '`' {
		expressions = constants.templates[t.offset]
	}
	if len(expressions) == 0 && !strings.Contains(text, "\\") {
		if len(text) <= 2 {
			return v22Tokens{}
		}
		return v22Tokens{{text[1 : len(text)-1], t.offset + 1}}
	}
	parts := v22Tokens{}
	start := 1
	literal := func(end int) {
		base := start
		for _, m := range v22EscapePattern.FindAllStringIndex(text[base:end], -1) {
			at := base + m[0]
			if at > start {
				parts = append(parts, v22Token{text[start:at], t.offset + start})
			}
			if esc := v22DecodeEscape(text[at : base+m[1]]); esc != "" {
				parts = append(parts, v22Token{esc, t.offset + at})
			}
			start = base + m[1]
		}
		if start < end {
			parts = append(parts, v22Token{text[start:end], t.offset + start})
		}
	}
	for _, expr := range expressions {
		literal(expr.start - t.offset)
		if value, next := constants.stringExpression(expr.tokens, 0); next == len(expr.tokens) && next > 0 {
			parts = append(parts, value...)
		} else {
			parts = append(parts, v22Token{"?", expr.start})
		}
		start = expr.end - t.offset
	}
	literal(len(text) - 1)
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

// 括号和简单的 TS 断言不会改变绑定值，无论它来自声明、整个参数还是展开项。
func (tokens v22Tokens) valueRange(pairs []int, start, end int) (int, int) {
	for end-start >= 2 {
		if tokens.at(end-2) == "as" {
			end -= 2
		} else if tokens.at(start) == "(" && pairs[start] == end-1 {
			start++
			end--
		} else {
			break
		}
	}
	return start, end
}

func (tokens v22Tokens) readBindings(open int, constants v22Strings, pairs []int) []v22Binding {
	word := tokens.at
	ranges := tokens.argumentRanges(open)
	bindings := []v22Binding{}
	for _, bounds := range ranges {
		start, end := bounds[0], bounds[1]
		first := word(start)
		firstArg := start == open+1
		var binding v22Binding
		if word(open) == "{" {
			if first == "" {
				continue
			}
			binding.key = first
			if v22Quoted(first) && len(first) > 1 {
				binding.key = constants.stringParts(tokens[start]).joined()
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
		}
		spread := word(open) != "{" && word(start) == "." && word(start+1) == "." && word(start+2) == "."
		if spread {
			start += 3
		}
		start, end = tokens.valueRange(pairs, start, end)
		if word(open) != "{" && (spread || firstArg) {
			first = word(start)
			if start < end && pairs[start] == end-1 && (first == "{" || (spread || len(ranges) == 1) && first == "[") {
				bindings = append(bindings, tokens.readBindings(start, constants, pairs)...)
				continue
			}
			if group := constants.values[first].group; end == start+1 && group != nil {
				bindings = append(bindings, group...)
				continue
			}
			if spread {
				break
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

func (tokens v22Tokens) boundNames(after int, constants v22Strings, pairs []int) []v22Binding {
	word := tokens.at
	for word(after+1) == ")" {
		before := pairs[after+1] - 1
		switch word(before) {
		case "", "return", "await", "=", "(", ",", ":", "[", "!", ">":
			after++
		default:
			return nil
		}
	}
	for word(after+1) == "." && word(after+3) == "(" {
		switch word(after + 2) {
		case "get", "all", "iterate", "bind", "run":
			return tokens.readBindings(after+3, constants, pairs)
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

// 先配对定界符，声明列表中的逗号才不会和调用参数、数组元素、对象属性混淆。
func (tokens v22Tokens) groupPairs() []int {
	pairs := make([]int, len(tokens))
	var stack []int
	for i, t := range tokens {
		switch t.text {
		case "[", "(", "{":
			stack = append(stack, i)
		case "]", ")", "}":
			if n := len(stack); n > 0 {
				start := stack[n-1]
				stack = stack[:n-1]
				pairs[start], pairs[i] = i, start
			}
		}
	}
	return pairs
}

type v22Local struct {
	name   string
	end    int
	stable bool
}

// 声明和简写箭头函数都只占当前表达式。跳过成对的括号，外层条件分支另算。
func (tokens v22Tokens) expressionEnd(pairs []int, start int) int {
	word := tokens.at
	branches := 0
	j := start
	for j < len(tokens) {
		t := word(j)
		prev := word(j - 1)
		if t == "," || t == ";" || t == ")" || t == "]" || t == "}" || t == "const" && prev != "as" || t == "let" || t == "var" || t == "return" || t == "export" {
			break
		}
		if j > start && v22WordSize(t) > 0 && t != "as" && prev != "as" && (prev == ")" || prev == "]" || prev == "}" || v22Quoted(prev)) {
			break
		}
		if t == "?" && prev != "?" && word(j+1) != "?" && word(j+1) != "." {
			branches++
		}
		if t == ":" {
			if branches == 0 {
				break
			}
			branches--
		}
		if pairs[j] > j {
			j = pairs[j]
		}
		j++
	}
	return j
}

func (tokens v22Tokens) declarationsAt(pairs []int, i int, declared map[int]v22Local) {
	word := tokens.at
	stable := word(i) == "const"
	j := i + 1
	for j < len(tokens) {
		name := word(j)
		j++
		if word(j) == ":" {
			angles := 0
			for j++; j < len(tokens); j++ {
				if word(j) == "<" {
					angles++
				}
				if word(j) == ">" && word(j-1) != "=" {
					angles--
				}
				if angles == 0 && word(j) == "," || word(j) == ";" || word(j) == "=" && word(j+1) != ">" {
					break
				}
				if pairs[j] > j {
					j = pairs[j]
				}
			}
		}
		if word(j) != "=" {
			break
		}
		j++
		start := j
		j = tokens.expressionEnd(pairs, start)
		declared[start] = v22Local{name, j, stable}
		if word(j) != "," {
			break
		}
		j++
	}
}

func (tokens v22Tokens) localValue(pairs []int, start, end int, constants v22Strings) v22Constant {
	word := tokens.at
	start, end = tokens.valueRange(pairs, start, end)
	if end == start+1 {
		if value, ok := constants.values[word(start)]; ok {
			return value
		}
	}
	if (word(start) == "[" || word(start) == "{") && pairs[start] == end-1 {
		return v22Constant{group: tokens.readBindings(start, constants, pairs)}
	}
	if end > start && word(end-1) == ")" {
		open := pairs[end-1]
		for open > start && (word(open-1) == "raw" || word(open-1) == "pluck") && word(open-2) == "." && word(open-3) == ")" {
			end = open - 2
			open = pairs[end-1]
		}
		if open >= start+3 && word(open-1) == "prepare" && word(open-2) == "." {
			for i := start; i < open-2; i++ {
				t := word(i)
				if t != "(" && t != ")" && t != "." && v22WordSize(t) == 0 {
					return v22Constant{}
				}
			}
			sql, next := constants.stringExpression(tokens, open+1)
			if next == end-1 {
				return v22Constant{statement: sql}
			}
		}
	}
	parts, next := constants.stringExpression(tokens, start)
	if next == end && end > start {
		return v22Constant{parts: parts}
	}
	return v22Constant{}
}

// 新函数的同名形参会遮蔽外层常量。函数体内的运行时参数不作静态推断。
func (tokens v22Tokens) childScope(pairs []int, i int, constants v22Strings) v22Strings {
	scope := constants.clone()
	word := tokens.at
	arrow := word(i-1) == ">" && word(i-2) == "="
	last := i - 1
	if arrow {
		last -= 2
	}
	if word(last) == ")" {
		open := pairs[last]
		if arrow || word(open-1) == "function" || word(open-2) == "function" {
			for _, arg := range tokens.argumentRanges(open) {
				delete(scope.values, word(arg[0]))
			}
		}
	} else if arrow {
		delete(scope.values, word(last))
	}
	return scope
}

func (tokens v22Tokens) checkTables(add v22Add, initial v22Strings, reported map[v22Token]bool) {
	scopes := []v22Strings{initial}
	declared := map[int]v22Local{}
	pairs := tokens.groupPairs()
	report := func(offset int, name string) {
		key := v22Token{name, offset}
		if !reported[key] {
			reported[key] = true
			add("HOST_TABLE", offset, name, "sql")
		}
	}
	word := tokens.at
	for i := 0; i < len(tokens); i++ {
		if word(i) == "}" && len(scopes) > 1 {
			scopes = scopes[:len(scopes)-1]
		}
		constants := scopes[len(scopes)-1]
		if word(i) == "const" || word(i) == "let" || word(i) == "var" {
			tokens.declarationsAt(pairs, i, declared)
		}
		declaration, ok := declared[i]
		if ok {
			delete(constants.values, declaration.name)
			if declaration.stable {
				value := tokens.localValue(pairs, i, declaration.end, constants)
				if value.parts != nil || value.group != nil || value.statement != nil {
					constants.values[declaration.name] = value
				}
			}
		}
		if word(i) == "{" {
			scopes = append(scopes, tokens.childScope(pairs, i, constants))
		}
		if word(i) == ">" && word(i-1) == "=" && word(i+1) != "{" && len(constants.values) > 0 {
			scope := tokens.childScope(pairs, i+1, constants)
			if len(scope.values) < len(constants.values) && !tokens.typeImport(i-1) {
				end := tokens.expressionEnd(pairs, i+1)
				tokens[i+1:end].checkTables(add, scope, reported)
				i = end - 1
				continue
			}
		}
		if (word(i+1) == "." || word(i+1) == ")") && word(i-1) != "." {
			if sql := constants.values[word(i)].statement; sql != nil {
				sql.checkSQL("prepare", tokens.boundNames(i, constants, pairs), report)
			}
		}
		call := ""
		switch word(i - 2) {
		case "table", "query", "prepare", "exec", "pragma":
			if word(i-1) == "(" {
				call = word(i - 2)
			}
		}
		if !ok && call == "" && !v22Quoted(word(i)) && word(i+1) != "+" {
			continue
		}
		parts, next := constants.stringExpression(tokens, i)
		if next == i {
			continue
		}
		// 拼接可能一次跨过多个模板。各插值共享当前位置的可见常量，局部声明不能带入相邻表达式。
		for _, t := range tokens[i:next] {
			if t.text[0] != '`' {
				continue
			}
			for _, expr := range constants.templates[t.offset] {
				expr.tokens.checkTables(add, constants.clone(), reported)
			}
		}
		i = next - 1
		var bindings []v22Binding
		if call != "" && word(i+1) == ")" {
			bindings = tokens.boundNames(i+1, constants, pairs)
		}
		parts.checkSQL(call, bindings, report)
	}
}
