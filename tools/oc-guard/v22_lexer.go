package main

import (
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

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
	v22Comment      = regexp.MustCompile(`^(?://[^\r\n\x{2028}\x{2029}]*|/\*[\s\S]*?\*/)`)
	v22JSXHead      = regexp.MustCompile(`^<(?:>|[\p{L}_$][\p{L}\p{N}_$:.-]*)`)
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

// 每个模板的插值只分词一次。偏移相对整份源文件，模块检查和 SQL 检查共用。
type v22Expression struct {
	start, end int
	tokens     v22Tokens
}

type v22Templates map[int][]v22Expression

func (templates v22Templates) templateEnd(src string, start int, jsx bool) int {
	var expressions []v22Expression
	for i := start + 1; i < len(src); i++ {
		switch src[i] {
		case '\\':
			i++
		case '`':
			if len(expressions) > 0 {
				templates[start] = expressions
			}
			return i + 1
		case '$':
			if i+1 < len(src) && src[i+1] == '{' {
				var tokens v22Tokens
				end := templates.readCode(src, i+2, jsx, &tokens, true)
				if src[end-1] == '}' {
					expressions = append(expressions, v22Expression{i, end, tokens})
				}
				i = end - 1
			}
		}
	}
	return len(src)
}

// JSX 子节点文本和属性字面量只作显示。花括号内仍是代码，保留块边界和源码列。
func (templates v22Templates) jsxEnd(src string, start int, tokens *v22Tokens) int {
	head := v22JSXHead.FindString(src[start:])
	if head == "" {
		return 0
	}
	suffix := src[start+len(head):]
	if head != "<>" && (len(suffix) == 0 || !isWsByte(suffix[0]) && suffix[0] != '/' && suffix[0] != '>') {
		return 0
	}
	if strings.HasPrefix(strings.TrimLeft(suffix, " \t\r\n"), "extends ") {
		return 0
	}
	saved := len(*tokens)
	*tokens = append(*tokens, v22Token{"#jsx", start})
	depth := 0
	tag, close := false, false
	for i := start; i < len(src); i++ {
		ch := src[i]
		switch {
		case ch == '{':
			*tokens = append(*tokens, v22Token{"{", i})
			i = templates.readCode(src, i+1, true, tokens, true) - 1
			*tokens = append(*tokens, v22Token{"}", i})
		case !tag && ch == '<':
			tag = true
			close = i+1 < len(src) && src[i+1] == '/'
		case tag && (ch == '"' || ch == '\''):
			end := strings.IndexByte(src[i+1:], ch)
			if end < 0 {
				i = len(src)
				continue
			}
			i += end + 1
		case tag && ch == '>':
			tag = false
			if close {
				depth--
			} else if src[i-1] != '/' {
				depth++
			}
			if depth == 0 {
				return i + 1
			}
		}
	}
	*tokens = (*tokens)[:saved]
	return 0
}

func v22StringEnd(src string, start int) int {
	for i := start + 1; i < len(src); i++ {
		if src[i] == '\\' {
			i++
		} else if src[i] == src[start] {
			return i + 1
		}
	}
	return start + 1
}

// 保留原文偏移，注释、正则和普通字符串中的 import 不构成依赖。
func (templates v22Templates) readCode(src string, start int, jsx bool, tokens *v22Tokens, embedded bool) int {
	depth := 0
	previous := ""
	for i := start; i < len(src); {
		if isWsByte(src[i]) {
			i++
			continue
		}
		at := i
		switch src[i] {
		case '{':
			depth++
		case '}':
			if embedded && depth == 0 {
				return i + 1
			}
			depth--
		case '`':
			i = templates.templateEnd(src, i, jsx)
		case '\'', '"':
			i = v22StringEnd(src, i)
		case '<':
			if jsx && (previous == "" || previous == ">" || v22RegexPrefix.MatchString(previous)) {
				if end := templates.jsxEnd(src, i, tokens); end != 0 {
					previous = "#jsx"
					i = end
					continue
				}
			}
		case '/':
			if i+1 < len(src) && (src[i+1] == '/' || src[i+1] == '*') {
				if comment := v22Comment.FindString(src[i:]); comment != "" {
					i += len(comment)
					continue
				}
			}
			if previous == "" || v22RegexPrefix.MatchString(previous) {
				if literal := v22RegexLiteral.FindString(src[i:]); literal != "" {
					i += len(literal)
					previous = "//"
					*tokens = append(*tokens, v22Token{"//", at})
					continue
				}
			}
		}
		if i == at {
			for i < len(src) {
				n := v22WordSize(src[i:])
				if n == 0 {
					break
				}
				i += n
			}
			if i == at {
				ch, n := utf8.DecodeRuneInString(src[i:])
				i += n
				if unicode.Is(unicode.Z, ch) || ch == '\ufeff' {
					continue
				}
			}
		}
		previous = src[at:i]
		*tokens = append(*tokens, v22Token{previous, at})
	}
	return len(src)
}
