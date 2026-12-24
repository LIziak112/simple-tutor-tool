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
	"strings"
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
	v22Imports     = regexp.MustCompile(`\b(import|export|require)\s*(?:(\()\s*|((?:type\s+)?(?:[\w$]+\s*,?\s*)?(?:\*\s*(?:as\s+[\w$]+)?|\{[^{};]*\})?)\s*from\s*)?['"\x60]([^'"\x60\r\n]+)['"\x60]`)
	v22Calls       = regexp.MustCompile(`\b(?:import|require)\s*\(([^)]*)\)`)
	v22Literal     = regexp.MustCompile(`^\s*(?:'[^'\n]+'|"[^"\n]+"|\x60[^\x60$]+\x60)\s*(?:,|\s*$)`)
	v22ManifestKey = regexp.MustCompile(`"([^"\r\n]+)"\s*:`)
	v22Legacy      = regexp.MustCompile(`(?:^|/)(?:@learning-kernel/|(?:v22-migrator-|migrate-v[23]-)[\w.-]+|(?:@ownclass/(?:plugins|web-sdk|authority-store-legacy)|kernel-core|kernel-runtime|ownclass-plugins|ownclass-web-sdk|annotation-store|cognitive-core|portal-compat-routes)(?:[./]|$))`)
	v22Layer       = regexp.MustCompile(`(?:^|/)(?:@ownclass/l|ownclass-l)([0-4])(?:[./]|$)`)
	v22Frontend    = regexp.MustCompile(`^(?:apps/web/|packages/(?:workspace-shell|kits/))`)
	v22Persistence = regexp.MustCompile(`(?:^|/)(?:apps/server|@ownclass/server|authority-store|better-sqlite3|node:sqlite)(?:[./]|$)`)
	v22UI          = regexp.MustCompile(`(?:^|/)(?:workspace-shell|ink-kit|apps/web)(?:[./]|$)`)
	v22OldTable    = regexp.MustCompile(`(?i)\b(?:(?:from|join|update|into|table|references|on)\s+(?:(?:if\s+(?:not\s+)?exists|or\s+\w+)\s+)?(?:['"\x60\[]?\w+['"\x60\]]?\s*\.\s*)?|(?:table_(?:x?info)|table|query|prepare|exec)\s*\(\s*|name\s*=\s*)['"\x60\[]?(host_[a-z0-9_]*)`)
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

func (r *v22Report) checkSource(file, raw, src string) {
	add := func(reason string, offset int, target, kind string) {
		prefix := raw[:offset]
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
		return
	}
	for _, m := range v22Imports.FindAllStringSubmatchIndex(src, -1) {
		spec := src[m[8]:m[9]]
		reason := v22Dependency(file, spec)
		if reason == "" {
			continue
		}
		kind := "runtime"
		if m[6] >= 0 && isPureTypeClause(src[m[6]:m[7]]) ||
			m[4] >= 0 && m[1] < len(src) && isTypeOnlyDynamicAt(src, m[0], m[1]+1) {
			kind = "type"
		}
		add(reason, m[8], spec, kind)
	}
	for _, m := range v22Calls.FindAllStringSubmatchIndex(src, -1) {
		arg := src[m[2]:m[3]]
		if !v22Literal.MatchString(arg) {
			add("REVERSE", m[0], strings.TrimSpace(arg), "runtime")
		}
	}
	if strings.Contains(strings.ToLower(src), "host_") {
		for _, m := range v22OldTable.FindAllStringSubmatchIndex(src, -1) {
			add("HOST_TABLE", m[2], src[m[2]:m[3]], "sql")
		}
	}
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
			raw := string(data)
			src := stripCommentsPreserveColsGo(raw)
			if strings.TrimSpace(src) != "" && !v22Declaration.MatchString(rel) && isCodePath(rel) {
				for _, key := range v22Required {
					if key == "apps/web/src/portals" && strings.HasPrefix(rel, key+"/clients/") {
						continue
					}
					if hasPrefixSegment(rel, key) {
						covered[key] = true
					}
				}
			}
			r.checkSource(rel, raw, src)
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
