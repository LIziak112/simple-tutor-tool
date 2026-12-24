package main

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
)

var (
	rawBodyMethodsGo = map[string]bool{
		"json": true, "text": true, "arrayBuffer": true, "formData": true, "blob": true,
	}
	allowedCsrfExemptPathsGo = map[string]bool{
		"/mcp":                             true,
		"/mcp/student":                     true,
		"/mcp/personal":                    true,
		"/api/teacher/backup/ops-snapshot": true,
	}
	exemptDbCopyFilesGo = map[string]bool{
		"packages/better-sqlite3/lib/index.js": true,
		"apps/server/src/offline-backup.ts":    true,
		"ops/hot-backup.mjs":                   true,
	}
	routeRegMethodsGo = map[string]bool{
		"get": true, "post": true, "put": true, "patch": true,
		"delete": true, "all": true, "on": true, "use": true,
	}
	globalScrollReceiversGo = map[string]bool{
		"window": true, "globalThis": true, "self": true, "visualViewport": true,
	}
	hollowAttemptTargetsGo = map[string]bool{
		"KernelRunPage":             true,
		"KernelAttemptWorkspace":    true,
		"KernelAttemptHost":         true,
		"KernelStudentAttemptPage":  true,
		"KernelAssignmentPage":      true,
		"KernelStandalonePages":     true,
		"KernelCorrectionWorkspace": true,
		"PersonalLearningWorkspace": true,
		"PortalHost":                true,
	}
	v22WorkspaceRe = regexp.MustCompile(`^apps/web/src/(?:kernel|portals|v22|features/ink)/`)
	dbCopyArgReGo  = regexp.MustCompile(`(?i)(?:\.db(?:\b|-)|\.sqlite[0-9]*\b|-wal\b|-shm\b|\b[A-Za-z0-9_$]*(?:db|database|sqlite|wal|shm|workspacePath|authorityPath|cognitivePath|annotationPath|mediaPublicPath|artifactsPrincipalPath)[A-Za-z0-9_$]*\b)`)
)

type tokenSpanGo struct {
	start int
	end   int
}

func isDeclarationPathGo(rel string) bool {
	lower := strings.ToLower(rel)
	return strings.HasSuffix(lower, ".d.ts") ||
		strings.HasSuffix(lower, ".d.mts") ||
		strings.HasSuffix(lower, ".d.cts")
}

func isTestSpecFileRelGo(rel string) bool {
	lower := strings.ToLower(rel)
	ext := path.Ext(lower)
	switch ext {
	case ".ts", ".tsx", ".mjs", ".js", ".mts", ".cts", ".jsx", ".cjs":
	default:
		return false
	}
	if isDeclarationPathGo(lower) {
		return false
	}
	stem := lower[:len(lower)-len(ext)]
	return strings.HasSuffix(stem, ".test") || strings.HasSuffix(stem, ".spec")
}

func unquoteTokenStrGo(tok tsToken) string {
	if tok.kind != "str" || len(tok.val) < 2 {
		return ""
	}
	q := tok.val[0]
	if (q != '\'' && q != '"' && q != '`') || tok.val[len(tok.val)-1] != q {
		return ""
	}
	return tok.val[1 : len(tok.val)-1]
}

func findMatchingTokenGo(tokens []tsToken, openIdx int, openVal string, closeVal string) int {
	if openIdx < 0 || openIdx >= len(tokens) {
		return -1
	}
	if tokens[openIdx].kind != "punct" || tokens[openIdx].val != openVal {
		return -1
	}
	depth := 1
	for i := openIdx + 1; i < len(tokens); i++ {
		t := tokens[i]
		if t.kind != "punct" {
			continue
		}
		if t.val == openVal {
			depth++
		} else if t.val == closeVal {
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

func skipOptionalGenericArgsGo(tokens []tsToken, idx int) int {
	if idx >= len(tokens) || tokens[idx].kind != "punct" || tokens[idx].val != "<" {
		return idx
	}
	depth := 1
	for i := idx + 1; i < len(tokens); i++ {
		t := tokens[i]
		if t.kind == "punct" {
			if t.val == "<" {
				depth++
			} else if t.val == ">" {
				depth--
				if depth == 0 {
					return i + 1
				}
			} else if t.val == ";" || t.val == "{" || t.val == "}" {
				return idx
			}
		}
	}
	return idx
}

func afterCallParenIndexGo(tokens []tsToken, afterIdentIdx int) int {
	idx := afterIdentIdx
	if idx < len(tokens) && tokens[idx].kind == "punct" && tokens[idx].val == "?." {
		idx++
	}
	idx = skipOptionalGenericArgsGo(tokens, idx)
	if idx < len(tokens) && tokens[idx].kind == "punct" && tokens[idx].val == "(" {
		return idx
	}
	return -1
}

func isCallFollowingRedlineGo(tokens []tsToken, afterIdentIdx int) bool {
	return afterCallParenIndexGo(tokens, afterIdentIdx) >= 0
}

func isEnsureSchemaIdentGo(name string) bool {
	return len(name) > 12 && strings.HasPrefix(name, "ensure") && strings.HasSuffix(name, "Schema")
}

func inAnySpanGo(idx int, spans []tokenSpanGo) bool {
	for _, sp := range spans {
		if idx >= sp.start && idx <= sp.end {
			return true
		}
	}
	return false
}

func findFunctionBodySpanAfterParamsGo(tokens []tsToken, openParamIdx int) (tokenSpanGo, bool) {
	closeParam := findMatchingTokenGo(tokens, openParamIdx, "(", ")")
	if closeParam < 0 {
		return tokenSpanGo{}, false
	}
	for k := closeParam + 1; k < len(tokens); k++ {
		t := tokens[k]
		if t.kind == "punct" && t.val == "{" {
			closeBrace := findMatchingTokenGo(tokens, k, "{", "}")
			if closeBrace > k {
				return tokenSpanGo{start: k, end: closeBrace}, true
			}
			return tokenSpanGo{}, false
		}
		if t.kind == "punct" && (t.val == ";" || t.val == "=>") {
			return tokenSpanGo{}, false
		}
	}
	return tokenSpanGo{}, false
}

func snapFileExistsGo(snap *RepoSnapshot, rel string) bool {
	if _, ok := snap.ByRel[rel]; ok {
		return true
	}
	_, err := os.Stat(filepath.Join(snap.Root, filepath.FromSlash(rel)))
	return err == nil
}

func checkV22GatewayGo(snap *RepoSnapshot, violations *[]string) {
	const server = "apps/server/v22/server.mjs"
	const session = "packages/ownclass-l4/session.mjs"
	const routes = "apps/server/v22/portal-routes.mjs"
	read := func(rel string) string {
		src, _ := readSnapText(snap, rel)
		return stripCommentsPreserveLines(src)
	}
	main, guard, portal := read(server), read(session), read(routes)
	if !regexp.MustCompile(`(?s)\bcreateServer\s*\(.*\btransport\s*\(\s*req\s*,`).MatchString(main) ||
		!regexp.MustCompile(`\bfunction\s+resolveRequestActor\s*\([^)]*\)\s*\{[^;]*\btransport\s*\(\s*req\s*,`).MatchString(main) {
		*violations = append(*violations, server+":1:1 [CSRF_ROUTE_BYPASS] Fix: 写请求和会话解析都必须执行 transport 来源校验。")
	}
	if !regexp.MustCompile(`\bfunction\s+handleRestRoute\s*\([^)]*\)\s*\{[^;]*\bresolveRequestActor\s*\(\s*req\s*\)`).MatchString(portal) {
		*violations = append(*violations, routes+":1:1 [CSRF_ROUTE_BYPASS] Fix: 分发门户请求前先通过服务端解析请求人。")
	}
	if !regexp.MustCompile(`\bexport\s+function\s+transport\s*\(`).MatchString(guard) ||
		!regexp.MustCompile(`\breq\.headers\.origin\s*!==[^;]*\breq\.headers\.host[^;]*\bthrow\b`).MatchString(guard) {
		*violations = append(*violations, session+":1:1 [CSRF_ROUTE_BYPASS] Fix: 请求来源与主机不一致时必须拒绝请求。")
	}
	for _, match := range regexp.MustCompile(`['"](/[^'"]*)['"]`).FindAllStringSubmatch(guard, -1) {
		if match[1] != "/mcp" {
			*violations = append(*violations, session+":1:1 [CSRF_ROUTE_BYPASS] "+match[1]+". Fix: 新服务只允许统一的 /mcp 入口。")
		}
	}
}

func checkCsrfGatewayRedlineGo(snap *RepoSnapshot, violations *[]string) {
	hasServerPkg := snapFileExistsGo(snap, "apps/server/package.json")

	v3AppRel := "apps/server/src/v3-app.ts"
	v3MissingMsg := "Root app.use('*', ...) middleware in apps/server/src/v3-app.ts must invoke checkCsrfRequest(). Fix: Enforce checkCsrfRequest(c.req.raw, ...) inside the root app.use('*', ...) gateway middleware."
	if rawV3, ok := readSnapText(snap, v3AppRel); !ok {
		if hasServerPkg {
			*violations = append(*violations, fmt.Sprintf("%s:1:1 [CSRF_ROUTE_BYPASS] %s", v3AppRel, v3MissingMsg))
		}
	} else {
		tokens, lineStarts := tokenizeTsGo(rawV3)
		firstStarOff := -1
		foundCsrf := false
		for i := 0; i+4 < len(tokens); i++ {
			if tokens[i].kind == "ident" && tokens[i].val == "app" &&
				tokens[i+1].kind == "punct" && tokens[i+1].val == "." &&
				tokens[i+2].kind == "ident" && tokens[i+2].val == "use" &&
				tokens[i+3].kind == "punct" && tokens[i+3].val == "(" &&
				tokens[i+4].kind == "str" && unquoteTokenStrGo(tokens[i+4]) == "*" {
				if firstStarOff < 0 {
					firstStarOff = tokens[i].offset
				}
				closeParen := findMatchingTokenGo(tokens, i+3, "(", ")")
				if closeParen > i+4 {
					for k := i + 5; k < closeParen; k++ {
						if tokens[k].kind == "ident" && tokens[k].val == "checkCsrfRequest" && isCallFollowingRedlineGo(tokens, k+1) {
							foundCsrf = true
							break
						}
					}
				}
			}
		}
		if !foundCsrf {
			line, col := 1, 1
			if firstStarOff >= 0 {
				line, col = offsetToLineColGo(rawV3, lineStarts, firstStarOff)
			}
			*violations = append(*violations, fmt.Sprintf("%s:%d:%d [CSRF_ROUTE_BYPASS] %s", v3AppRel, line, col, v3MissingMsg))
		}
	}

	boundaryRel := "apps/server/src/http-boundary.ts"
	boundaryMissingMsg := "Missing exported checkCsrfRequest() in apps/server/src/http-boundary.ts. Fix: Keep checkCsrfRequest() and lock exemptions strictly to {'/mcp', '/mcp/student', '/mcp/personal', '/api/teacher/backup/ops-snapshot'}."
	rawBoundary, ok := readSnapText(snap, boundaryRel)
	if !ok {
		if hasServerPkg {
			*violations = append(*violations, fmt.Sprintf("%s:1:1 [CSRF_ROUTE_BYPASS] %s", boundaryRel, boundaryMissingMsg))
		}
		return
	}

	tokens, lineStarts := tokenizeTsGo(rawBoundary)
	var checkFnSpan tokenSpanGo
	hasCheckFn := false
	var reqFnSpan tokenSpanGo
	hasReqFn := false

	for i := 0; i+2 < len(tokens); i++ {
		if tokens[i].kind == "ident" && tokens[i].val == "function" && tokens[i+1].kind == "ident" {
			fnName := tokens[i+1].val
			openParam := afterCallParenIndexGo(tokens, i+2)
			if openParam < 0 {
				continue
			}
			bodySpan, okSpan := findFunctionBodySpanAfterParamsGo(tokens, openParam)
			if !okSpan {
				continue
			}
			if fnName == "checkCsrfRequest" && i > 0 && tokens[i-1].kind == "ident" && tokens[i-1].val == "export" {
				checkFnSpan = bodySpan
				hasCheckFn = true
			} else if fnName == "requiresCsrfCheck" {
				reqFnSpan = bodySpan
				hasReqFn = true
			}
		}
	}

	hasCrossSiteGuard := false
	if hasCheckFn {
		for k := checkFnSpan.start + 1; k < checkFnSpan.end; k++ {
			if tokens[k].kind == "str" && strings.ToLower(unquoteTokenStrGo(tokens[k])) == "cross-site" {
				hasCrossSiteGuard = true
				break
			}
		}
	}
	if !hasCheckFn || !hasCrossSiteGuard {
		*violations = append(*violations, fmt.Sprintf("%s:1:1 [CSRF_ROUTE_BYPASS] %s", boundaryRel, boundaryMissingMsg))
	}

	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if tok.kind != "str" {
			continue
		}
		val := unquoteTokenStrGo(tok)
		if len(val) < 2 || val[0] != '/' || val[1] == '/' {
			continue
		}
		inRequiresFn := hasReqFn && i >= reqFnSpan.start && i <= reqFnSpan.end
		if inRequiresFn {
			if val == "/api/teacher/backup/download" {
				continue
			}
		} else if allowedCsrfExemptPathsGo[val] {
			continue
		}
		line, col := offsetToLineColGo(rawBoundary, lineStarts, tok.offset)
		*violations = append(*violations, fmt.Sprintf(
			"%s:%d:%d [CSRF_ROUTE_BYPASS] Unauthorized CSRF path exemption %q in apps/server/src/http-boundary.ts. Fix: Restrict CSRF exemptions strictly to {'/mcp', '/mcp/student', '/mcp/personal', '/api/teacher/backup/ops-snapshot'}.",
			boundaryRel, line, col, val,
		))
	}
}

func hasNonEmptyExportedConstGo(tokens []tsToken, targetName string) bool {
	for i := 0; i+3 < len(tokens); i++ {
		if tokens[i].kind == "ident" && tokens[i].val == "export" &&
			tokens[i+1].kind == "ident" && tokens[i+1].val == "const" &&
			tokens[i+2].kind == "ident" && tokens[i+2].val == targetName {
			eqIdx := -1
			for k := i + 3; k < len(tokens); k++ {
				if tokens[k].kind == "punct" && tokens[k].val == "=" {
					eqIdx = k
					break
				}
				if tokens[k].kind == "punct" && tokens[k].val == ";" {
					break
				}
			}
			if eqIdx < 0 {
				return false
			}
			depth := 0
			hasEntry := false
			for k := eqIdx + 1; k < len(tokens); k++ {
				t := tokens[k]
				if t.kind == "punct" {
					if t.val == "(" || t.val == "[" || t.val == "{" {
						depth++
					} else if t.val == ")" || t.val == "]" || t.val == "}" {
						if depth > 0 {
							depth--
						}
					} else if t.val == ";" && depth == 0 {
						break
					}
				} else if t.kind == "str" && len(unquoteTokenStrGo(t)) > 0 {
					hasEntry = true
				} else if t.kind == "ident" && (t.val == "HOST_RUN_ERASURE_TABLES" || t.val == "HOST_SUBJECT_ERASURE_TABLES") {
					hasEntry = true
				}
			}
			return hasEntry
		}
	}
	return false
}

func checkErasureRegistryExportRedlineGo(snap *RepoSnapshot, violations *[]string) {
	hasServerPkg := snapFileExistsGo(snap, "apps/server/package.json")
	erasureRel := "apps/server/src/host-blob-erasure.ts"
	msg := "Missing exported ERASURE_REGISTERED_TABLES or ERASURE_EXEMPT_TABLES ledger in apps/server/src/host-blob-erasure.ts. Fix: Export ERASURE_REGISTERED_TABLES and ERASURE_EXEMPT_TABLES in apps/server/src/host-blob-erasure.ts and register every student/run table."
	raw, ok := readSnapText(snap, erasureRel)
	if !ok {
		if hasServerPkg {
			*violations = append(*violations, fmt.Sprintf("%s:1:1 [UNREGISTERED_ERASURE_TABLE] %s", erasureRel, msg))
		}
		return
	}
	tokens, _ := tokenizeTsGo(raw)
	if !hasNonEmptyExportedConstGo(tokens, "ERASURE_REGISTERED_TABLES") ||
		!hasNonEmptyExportedConstGo(tokens, "ERASURE_EXEMPT_TABLES") {
		*violations = append(*violations, fmt.Sprintf("%s:1:1 [UNREGISTERED_ERASURE_TABLE] %s", erasureRel, msg))
	}
}

func stripModuleBasenameGo(spec string) string {
	noQuery := spec
	if idx := strings.IndexAny(noQuery, "?#"); idx >= 0 {
		noQuery = noQuery[:idx]
	}
	base := noQuery
	if slash := strings.LastIndexByte(noQuery, '/'); slash >= 0 {
		base = noQuery[slash+1:]
	}
	lower := strings.ToLower(base)
	for _, ext := range []string{".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".mts", ".cts"} {
		if strings.HasSuffix(lower, ext) {
			return base[:len(base)-len(ext)]
		}
	}
	return base
}

func scanHollowAttemptMockGo(relFile string, rawText string, violations *[]string) {
	tokens, lineStarts := tokenizeTsGo(rawText)
	for i := 0; i+4 < len(tokens); i++ {
		if tokens[i].kind == "ident" && tokens[i].val == "vi" &&
			tokens[i+1].kind == "punct" && tokens[i+1].val == "." &&
			tokens[i+2].kind == "ident" && (tokens[i+2].val == "mock" || tokens[i+2].val == "doMock") &&
			tokens[i+3].kind == "punct" && tokens[i+3].val == "(" &&
			tokens[i+4].kind == "str" {
			targetName := stripModuleBasenameGo(unquoteTokenStrGo(tokens[i+4]))
			if hollowAttemptTargetsGo[targetName] {
				line, col := offsetToLineColGo(rawText, lineStarts, tokens[i].offset)
				*violations = append(*violations, fmt.Sprintf(
					"%s:%d:%d [HOLLOW_ATTEMPT_MOCK] Hollow vi.mock() on %s hollow-mocks core attempt lifecycle state. Fix: Mount the real %s component against an OwnClassKernelClient / in-process harness instead of vi.mock().",
					relFile, line, col, targetName, targetName,
				))
			}
		}
	}
}

func scanRawBodyParseBypassGo(relFile string, rawText string, tokens []tsToken, lineStarts []int, violations *[]string) {
	for i := 1; i < len(tokens); i++ {
		prev := tokens[i-1]
		tok := tokens[i]
		if prev.kind == "punct" && (prev.val == "." || prev.val == "?.") &&
			tok.kind == "ident" && rawBodyMethodsGo[tok.val] {
			if strings.HasPrefix(relFile, "apps/server/v22/") && (i < 2 || tokens[i-2].val != "req" && tokens[i-2].val != "request" && tokens[i-2].val != "raw") {
				continue
			}
			openParen := afterCallParenIndexGo(tokens, i+1)
			if openParen >= 0 && openParen+1 < len(tokens) {
				closeTok := tokens[openParen+1]
				if closeTok.kind == "punct" && closeTok.val == ")" {
					line, col := offsetToLineColGo(rawText, lineStarts, tok.offset)
					*violations = append(*violations, fmt.Sprintf(
						"%s:%d:%d [RAW_BODY_PARSE_BYPASS] Direct zero-arg .%s() body parse bypasses streaming byte limits. Fix: Route request/multipart body reads through bounded helpers in apps/server/src/http-boundary.ts.",
						relFile, line, col, tok.val,
					))
				}
			}
		}
	}
}

func scanRawDbCopyFileSyncGo(relFile string, rawText string, tokens []tsToken, lineStarts []int, violations *[]string) {
	for i := 0; i+1 < len(tokens); i++ {
		tok := tokens[i]
		if tok.kind == "ident" && tok.val == "copyFileSync" &&
			tokens[i+1].kind == "punct" && tokens[i+1].val == "(" {
			closeParen := findMatchingTokenGo(tokens, i+1, "(", ")")
			if closeParen > i+1 {
				endOff := tokens[closeParen].offset + 1
				if endOff > len(rawText) {
					endOff = len(rawText)
				}
				argSlice := stripCommentsPreserveLines(rawText[tokens[i+1].offset:endOff])
				if dbCopyArgReGo.MatchString(argSlice) {
					line, col := offsetToLineColGo(rawText, lineStarts, tok.offset)
					*violations = append(*violations, fmt.Sprintf(
						"%s:%d:%d [RAW_DB_COPYFILESYNC] Direct copyFileSync() on SQLite database/WAL/SHM path risks torn hot-WAL corruption. Fix: Use VACUUM INTO / SQLite backup API or atomic offline replacement in packages/better-sqlite3/lib/index.js.",
						relFile, line, col,
					))
				}
			}
		}
	}
}

func isAllowedRouteInitFnNameGo(name string) bool {
	return strings.HasPrefix(name, "mount") || isEnsureSchemaIdentGo(name)
}

func collectHotPathRouteSpansGo(tokens []tsToken, v22 bool) []tokenSpanGo {
	var spans []tokenSpanGo
	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if v22 && tok.val == "createServer" && i+1 < len(tokens) && tokens[i+1].val == "(" {
			end := findMatchingTokenGo(tokens, i+1, "(", ")")
			if end > i {
				spans = append(spans, tokenSpanGo{start: i + 1, end: end})
			}
		}
		if i > 0 && tok.kind == "ident" && routeRegMethodsGo[tok.val] &&
			tokens[i-1].kind == "punct" && (tokens[i-1].val == "." || tokens[i-1].val == "?.") {
			openParen := afterCallParenIndexGo(tokens, i+1)
			if openParen >= 0 {
				closeParen := findMatchingTokenGo(tokens, openParen, "(", ")")
				if closeParen > openParen {
					spans = append(spans, tokenSpanGo{start: openParen, end: closeParen})
				}
			}
		}
		if tok.kind == "ident" && tok.val == "function" && i+1 < len(tokens) && tokens[i+1].kind == "ident" {
			fnName := tokens[i+1].val
			if !isAllowedRouteInitFnNameGo(fnName) && (!v22 || strings.HasPrefix(fnName, "handle")) {
				openParam := afterCallParenIndexGo(tokens, i+2)
				if openParam >= 0 {
					if bodySpan, ok := findFunctionBodySpanAfterParamsGo(tokens, openParam); ok {
						spans = append(spans, bodySpan)
					}
				}
			}
		}
		if tok.kind == "ident" && (tok.val == "const" || tok.val == "let" || tok.val == "var") &&
			i+1 < len(tokens) && tokens[i+1].kind == "ident" && !isAllowedRouteInitFnNameGo(tokens[i+1].val) {
			eqIdx := -1
			for k := i + 2; k < len(tokens); k++ {
				if tokens[k].kind == "punct" && tokens[k].val == "=" {
					eqIdx = k
					break
				}
				if tokens[k].kind == "punct" && (tokens[k].val == ";" || tokens[k].val == ",") {
					break
				}
			}
			if eqIdx >= 0 {
				ptr := eqIdx + 1
				if ptr < len(tokens) && tokens[ptr].kind == "ident" && tokens[ptr].val == "async" {
					ptr++
				}
				if ptr < len(tokens) && tokens[ptr].kind == "punct" && tokens[ptr].val == "(" {
					closeParam := findMatchingTokenGo(tokens, ptr, "(", ")")
					if closeParam > ptr {
						arrowIdx := -1
						for k := closeParam + 1; k < len(tokens); k++ {
							if tokens[k].kind == "punct" && tokens[k].val == "=>" {
								arrowIdx = k
								break
							}
							if tokens[k].kind == "punct" && (tokens[k].val == ";" || tokens[k].val == "{") {
								break
							}
						}
						if arrowIdx >= 0 && arrowIdx+1 < len(tokens) {
							if tokens[arrowIdx+1].kind == "punct" && tokens[arrowIdx+1].val == "{" {
								closeBrace := findMatchingTokenGo(tokens, arrowIdx+1, "{", "}")
								if closeBrace > arrowIdx+1 {
									spans = append(spans, tokenSpanGo{start: arrowIdx + 1, end: closeBrace})
								}
							} else {
								endIdx := arrowIdx + 1
								depth := 0
								for endIdx < len(tokens) {
									et := tokens[endIdx]
									if et.kind == "punct" {
										if et.val == "(" || et.val == "[" || et.val == "{" {
											depth++
										} else if et.val == ")" || et.val == "]" || et.val == "}" {
											if depth == 0 {
												break
											}
											depth--
										} else if (et.val == ";" || et.val == ",") && depth == 0 {
											break
										}
									}
									endIdx++
								}
								spans = append(spans, tokenSpanGo{start: arrowIdx + 1, end: endIdx})
							}
						}
					}
				}
			}
		}
	}
	return spans
}

func scanHotPathSchemaInitGo(relFile string, rawText string, tokens []tsToken, lineStarts []int, violations *[]string) {
	forbiddenSpans := collectHotPathRouteSpansGo(tokens, strings.HasPrefix(relFile, "apps/server/v22/"))
	if len(forbiddenSpans) == 0 {
		return
	}
	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if tok.kind != "ident" || !isEnsureSchemaIdentGo(tok.val) {
			continue
		}
		if i > 0 && tokens[i-1].kind == "ident" && tokens[i-1].val == "function" {
			continue
		}
		if !isCallFollowingRedlineGo(tokens, i+1) {
			continue
		}
		if inAnySpanGo(i, forbiddenSpans) {
			line, col := offsetToLineColGo(rawText, lineStarts, tok.offset)
			*violations = append(*violations, fmt.Sprintf(
				"%s:%d:%d [HOT_PATH_SCHEMA_INIT] Hot-path %s() inside route request handler causes per-request DDL contention. Fix: Run schema initialization once during startup/mount/reinitializeHostAfterRestore instead of route handlers.",
				relFile, line, col, tok.val,
			))
		}
	}
}

func scanReadPathSyncMutationGo(relFile string, rawText string, tokens []tsToken, lineStarts []int, violations *[]string) {
	var getRouteSpans []tokenSpanGo
	var authorizeRunSpans []tokenSpanGo

	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if tok.val == "function" && i+2 < len(tokens) && (tokens[i+1].val == "handleGet" || tokens[i+1].val == "handleBinaryGet") {
			if span, ok := findFunctionBodySpanAfterParamsGo(tokens, i+2); ok {
				getRouteSpans = append(getRouteSpans, span)
			}
		}
		if tok.kind == "ident" && tok.val == "app" && i+3 < len(tokens) &&
			tokens[i+1].kind == "punct" && tokens[i+1].val == "." &&
			tokens[i+2].kind == "ident" && tokens[i+2].val == "get" {
			openParen := afterCallParenIndexGo(tokens, i+3)
			if openParen >= 0 {
				closeParen := findMatchingTokenGo(tokens, openParen, "(", ")")
				if closeParen > openParen {
					getRouteSpans = append(getRouteSpans, tokenSpanGo{start: openParen, end: closeParen})
				}
			}
		}
		if tok.kind == "ident" && tok.val == "authorizeRun" &&
			!(i > 0 && tokens[i-1].kind == "punct" && (tokens[i-1].val == "." || tokens[i-1].val == "?.")) {
			openParam := afterCallParenIndexGo(tokens, i+1)
			if openParam >= 0 {
				if bodySpan, ok := findFunctionBodySpanAfterParamsGo(tokens, openParam); ok {
					authorizeRunSpans = append(authorizeRunSpans, bodySpan)
				}
			}
		}
	}

	if len(getRouteSpans) == 0 && len(authorizeRunSpans) == 0 {
		return
	}
	v22 := strings.HasPrefix(relFile, "apps/server/v22/")
	isRoutesFile := v22 || strings.HasSuffix(relFile, "-routes.ts")

	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if tok.kind != "ident" || !isCallFollowingRedlineGo(tokens, i+1) {
			continue
		}
		isSyncOrResolve := tok.val == "withSynchronousPersistence" || tok.val == "resolveActorOpaqueId"
		dbExec := tok.val == "exec" && i >= 2 && (tokens[i-2].val == "db" || tokens[i-2].val == "workspace" || tokens[i-2].val == "authority")
		isExecCmd := isRoutesFile && tok.val == "executeCommand" || v22 && (dbExec || tok.val == "run" || tok.val == "append" || tok.val == "save" || tok.val == "submit")
		if !isSyncOrResolve && !isExecCmd {
			continue
		}
		hit := (isSyncOrResolve && (inAnySpanGo(i, getRouteSpans) || inAnySpanGo(i, authorizeRunSpans))) ||
			(isExecCmd && inAnySpanGo(i, getRouteSpans))
		if hit {
			line, col := offsetToLineColGo(rawText, lineStarts, tok.offset)
			*violations = append(*violations, fmt.Sprintf(
				"%s:%d:%d [READ_PATH_SYNC_MUTATION] Synchronous write/command mutation %s() is forbidden inside GET route handlers or authorizeRun(). Fix: Use read-only getPrincipalOpaqueId() on GET paths and keep synchronous persistence mutations out of read/authorization paths.",
				relFile, line, col, tok.val,
			))
		}
	}
}

func scanKernelLocalStorageWriteGo(relFile string, rawText string, tokens []tsToken, lineStarts []int, violations *[]string) {
	for i := 0; i+2 < len(tokens); i++ {
		tok := tokens[i]
		if tok.kind != "ident" || (tok.val != "localStorage" && tok.val != "sessionStorage") {
			continue
		}
		matched := false
		if tokens[i+1].kind == "punct" && (tokens[i+1].val == "." || tokens[i+1].val == "?.") &&
			tokens[i+2].kind == "ident" && tokens[i+2].val == "setItem" &&
			isCallFollowingRedlineGo(tokens, i+3) {
			matched = true
		} else if i+4 < len(tokens) &&
			tokens[i+1].kind == "punct" && tokens[i+1].val == "[" &&
			tokens[i+2].kind == "str" && unquoteTokenStrGo(tokens[i+2]) == "setItem" &&
			tokens[i+3].kind == "punct" && tokens[i+3].val == "]" &&
			isCallFollowingRedlineGo(tokens, i+4) {
			matched = true
		}
		if matched {
			line, col := offsetToLineColGo(rawText, lineStarts, tok.offset)
			*violations = append(*violations, fmt.Sprintf(
				"%s:%d:%d [KERNEL_LOCALSTORAGE_WRITE] Forbidden %s.setItem() in kernel workspace module %s. Fix: Persist handwriting, draft, submission, and grading state via InkDraftVault / server APIs instead of %s.",
				relFile, line, col, tok.val, relFile, tok.val,
			))
		}
	}
}

func isJsxPrecedingIdentGo(val string) bool {
	return val == "return" || val == "yield" || val == "else" || val == "throw" || val == "case"
}

func scanCanvasGpuLeakGo(relFile string, rawText string, tokens []tsToken, lineStarts []int, violations *[]string) {
	firstCanvasOffset := -1
	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if tok.kind == "punct" && tok.val == "<" &&
			i+1 < len(tokens) && tokens[i+1].kind == "ident" && tokens[i+1].val == "canvas" &&
			!(i > 0 && tokens[i-1].kind == "ident" && !isJsxPrecedingIdentGo(tokens[i-1].val)) {
			firstCanvasOffset = tok.offset
			break
		}
		if tok.kind == "ident" && tok.val == "createElement" &&
			i+3 < len(tokens) &&
			tokens[i+1].kind == "punct" && tokens[i+1].val == "(" &&
			tokens[i+2].kind == "str" && strings.ToLower(unquoteTokenStrGo(tokens[i+2])) == "canvas" {
			firstCanvasOffset = tok.offset
			break
		}
	}

	if firstCanvasOffset < 0 {
		return
	}

	hasRelease := false
	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if tok.kind == "ident" && tok.val == "useInkCanvasSurface" {
			hasRelease = true
			break
		}
		if i+3 < len(tokens) &&
			tok.kind == "punct" && (tok.val == "." || tok.val == "?.") &&
			tokens[i+1].kind == "ident" && tokens[i+1].val == "width" &&
			tokens[i+2].kind == "punct" && tokens[i+2].val == "=" &&
			tokens[i+3].kind == "num" && tokens[i+3].val == "0" {
			hasRelease = true
			break
		}
	}

	if !hasRelease {
		line, col := offsetToLineColGo(rawText, lineStarts, firstCanvasOffset)
		*violations = append(*violations, fmt.Sprintf(
			"%s:%d:%d [CANVAS_GPU_LEAK] Canvas surface created without useInkCanvasSurface or explicit .width = 0 GPU texture release in %s. Fix: Manage <canvas> via useInkCanvasSurface or explicitly zero canvas.width = 0 and canvas.height = 0 in cleanup/finally.",
			relFile, line, col, relFile,
		))
	}
}

func scanDirectWindowScrollListenerGo(relFile string, rawText string, tokens []tsToken, lineStarts []int, violations *[]string) {
	for i := 0; i+2 < len(tokens); i++ {
		tok := tokens[i]
		if tok.kind != "ident" || tok.val != "addEventListener" ||
			tokens[i+1].kind != "punct" || tokens[i+1].val != "(" ||
			tokens[i+2].kind != "str" || unquoteTokenStrGo(tokens[i+2]) != "scroll" {
			continue
		}

		anchorOffset := -1
		if i == 0 || !(tokens[i-1].kind == "punct" && (tokens[i-1].val == "." || tokens[i-1].val == "?.")) {
			anchorOffset = tok.offset
		} else if i >= 2 && tokens[i-2].kind == "ident" && globalScrollReceiversGo[tokens[i-2].val] {
			anchorOffset = tokens[i-2].offset
			if tokens[i-2].val == "visualViewport" &&
				i >= 4 &&
				tokens[i-3].kind == "punct" && (tokens[i-3].val == "." || tokens[i-3].val == "?.") &&
				tokens[i-4].kind == "ident" && globalScrollReceiversGo[tokens[i-4].val] {
				anchorOffset = tokens[i-4].offset
			}
		}

		if anchorOffset >= 0 {
			line, col := offsetToLineColGo(rawText, lineStarts, anchorOffset)
			*violations = append(*violations, fmt.Sprintf(
				"%s:%d:%d [DIRECT_WINDOW_SCROLL_LISTENER] Direct window scroll listener bypasses the shared single-rAF viewport scheduler. Fix: Subscribe through blockHostViewportScheduler in apps/web/src/kernel/block-host-scheduler.ts instead of window.addEventListener('scroll', ...).",
				relFile, line, col,
			))
		}
	}
}

func runStructuralRedlines(snap *RepoSnapshot) []string {
	var violations []string
	hasV22 := snapFileExistsGo(snap, "apps/server/v22/server.mjs")
	erasure := newErasureTargets()
	if hasV22 {
		checkV22GatewayGo(snap, &violations)
	}
	if !hasV22 || snapFileExistsGo(snap, "apps/server/src") {
		checkCsrfGatewayRedlineGo(snap, &violations)
		checkErasureRegistryExportRedlineGo(snap, &violations)
	}

	for _, relFile := range snap.AllRels {
		if hasDotPathSegment(relFile) || !isCodePath(relFile) || isDeclarationPathGo(relFile) {
			continue
		}

		if isTestSpecFileRelGo(relFile) {
			rawTest, ok := readSnapText(snap, relFile)
			if !ok {
				continue
			}
			scanHollowAttemptMockGo(relFile, rawTest, &violations)
			continue
		}

		if isTestOrFixturePath(relFile) {
			continue
		}
		if !strings.HasPrefix(relFile, "apps/") &&
			!strings.HasPrefix(relFile, "packages/") &&
			!strings.HasPrefix(relFile, "ops/") {
			continue
		}

		rawText, ok := readSnapText(snap, relFile)
		if hasV22 && ok && erasureSource.MatchString(relFile) {
			erasure.collect(relFile, stripCommentsPreserveLines(rawText))
		}
		if !ok || hasGeneratedMarkFirst5(rawText) {
			continue
		}

		tokens, lineStarts := tokenizeTsGo(rawText)

		serverV22 := strings.HasPrefix(relFile, "apps/server/v22/")
		workspace := v22WorkspaceRe.MatchString(relFile)
		if serverV22 || strings.HasPrefix(relFile, "apps/server/src/") &&
			strings.HasSuffix(relFile, ".ts") &&
			relFile != "apps/server/src/http-boundary.ts" {
			scanRawBodyParseBypassGo(relFile, rawText, tokens, lineStarts, &violations)
		}

		if !exemptDbCopyFilesGo[relFile] {
			scanRawDbCopyFileSyncGo(relFile, rawText, tokens, lineStarts, &violations)
		}

		if serverV22 || strings.HasPrefix(relFile, "apps/server/src/") && strings.HasSuffix(relFile, "-routes.ts") {
			scanHotPathSchemaInitGo(relFile, rawText, tokens, lineStarts, &violations)
		}

		if serverV22 || strings.HasPrefix(relFile, "apps/server/src/") && strings.HasSuffix(relFile, ".ts") {
			scanReadPathSyncMutationGo(relFile, rawText, tokens, lineStarts, &violations)
		}

		if workspace {
			scanKernelLocalStorageWriteGo(relFile, rawText, tokens, lineStarts, &violations)
		}

		if (strings.HasPrefix(relFile, "apps/web/src/") || strings.HasPrefix(relFile, "packages/")) &&
			(strings.HasSuffix(relFile, ".ts") || strings.HasSuffix(relFile, ".tsx")) {
			scanCanvasGpuLeakGo(relFile, rawText, tokens, lineStarts, &violations)
		}

		if workspace && relFile != "apps/web/src/kernel/block-host-scheduler.ts" {
			scanDirectWindowScrollListenerGo(relFile, rawText, tokens, lineStarts, &violations)
		}
	}

	if hasV22 {
		erasure.validate(snap.Root, &violations)
	}
	return violations
}
