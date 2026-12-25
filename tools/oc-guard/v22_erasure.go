package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

const erasureFile = "scripts/v22-erasure-policy.json"

type erasureTargets struct {
	required map[string]map[string]bool
	fields   map[string]string
	primary  map[string]string
	children map[string][]string
}

type erasureRule struct {
	Action string `json:"action"`
	Reason string `json:"reason"`
}

var (
	erasureSource  = regexp.MustCompile(`^(?:apps/server/v22|packages/(?:ownclass-l[0-4]|authority-store/v22))/`)
	erasureQuoted  = regexp.MustCompile(`["\x60\[]([\w]+)["\x60\]]`)
	erasureLiteral = regexp.MustCompile(`'(?:''|[^'])*'`)
	erasureRename  = regexp.MustCompile(`(?i)\bALTER\s+TABLE\s+(\w+)\s+RENAME\s+TO\s+(\w+)`)
	erasureCreate  = regexp.MustCompile(`(?i)\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s*\(([^;]+?)\)\s*(?:STRICT\s*)?;`)
	erasureField   = regexp.MustCompile(`(?i)(?:^|,)\s*(\w+)\s+(?:TEXT|INTEGER|REAL|NUMERIC|BLOB|ANY)\b([^,]*)`)
	erasureAdd     = regexp.MustCompile(`(?i)\bALTER\s+TABLE\s+(\w+)\s+ADD\s+(?:COLUMN\s+)?(\w+)([^;'"\x60]*)`)
	erasurePK      = regexp.MustCompile(`(?i)\bPRIMARY\s+KEY\b`)
	erasureTablePK = regexp.MustCompile(`(?i)\bPRIMARY\s+KEY\s*\(([^)]+)\)`)
	erasureRef     = regexp.MustCompile(`(?i)\bREFERENCES\s+(\w+)(?:\s*\(\s*(\w+)\s*\))?`)
	erasureTableFK = regexp.MustCompile(`(?i)\bFOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+(\w+)(?:\s*\(([^)]+)\))?`)
	erasureEvent   = regexp.MustCompile(`\bbuildSkeleton\s*\(\s*\{[^{}]*?\bkind\s*:\s*['"]([^'"]+)['"]`)
	erasureRecord  = regexp.MustCompile(`\b(?:record|events\.push)\s*\(([^,)]*)`)
	erasureKind    = regexp.MustCompile(`(?:^|[?:])\s*['"]([^'"]+)['"]`)
	erasurePool    = regexp.MustCompile(`\bfolder\(\s*['"]([^'"]+)['"]`)
	erasureCamel   = regexp.MustCompile(`([a-z])([A-Z])`)
	erasureScoped  = regexp.MustCompile(`(?:^|_)(?:student|learner|actor|principal|owner|participant|teacher|user|subject|account|run|rid|entity|space|namespace|ns)(?:_?opaque)?(?:_?ids?)?$`)
	erasureRoleID  = regexp.MustCompile(`(?:^|_)(?:member|admin|author|creator|editor|reviewer|assignee|submitter|operator|recipient|sender)(?:_?opaque)?_?ids?$`)
)

func isErasureColumn(table, col string) bool {
	return matchesErasureName(table, strings.ToLower(col)) ||
		matchesErasureName(table, strings.ToLower(erasureCamel.ReplaceAllString(col, "${1}_${2}")))
}

func matchesErasureName(table, name string) bool {
	switch strings.ToLower(table) + "." + name {
	case "principals.id", "memberships.id", "private_files.id", "staging_proposals_v22.id",
		"oc_runs.id", "alias_history.old_id", "alias_history.current_id",
		"spaces_v22.id", "entities.id", "entities.superseded_by", "entity_components.id",
		"entity_revisions.id", "knowledge_edges.src", "knowledge_edges.dst",
		"oc_commands.k", "login_rate_limits_v22.scope_key", "causal_events.payload":
		return true
	}
	return erasureScoped.MatchString(name) || erasureRoleID.MatchString(name) || name == "target" || name == "target_key"
}

func newErasureTargets() erasureTargets {
	t := erasureTargets{
		required: map[string]map[string]bool{"columns": {}, "events": {}, "pools": {"media_public": true, "artifacts_principal": true}},
		fields:   map[string]string{}, primary: map[string]string{}, children: map[string][]string{},
	}
	for _, event := range []string{"Event", "Attempt", "ObserveAid", "Govern", "Evaluate", "EvaluateSelf", "Synthesize", "Calibrate", "Consume", "Govern.RunReleased", "Govern.RunUnpublished", "Govern.VerdictRevoked", "Govern.Errata"} {
		t.required["events"][event] = true
	}
	return t
}

func erasureNames(list string) []string {
	var names []string
	for _, item := range strings.Split(list, ",") {
		if parts := strings.Fields(item); len(parts) > 0 {
			names = append(names, strings.ToLower(parts[0]))
		}
	}
	return names
}

// 静态检查只读源码中的简单标识符。运行期另按 SQLite 的实际建表结果核对。
func (targets erasureTargets) collectSchema(db, src string) {
	src = erasureQuoted.ReplaceAllString(src, "$1")
	renames := map[string]string{}
	for _, m := range erasureRename.FindAllStringSubmatch(src, -1) {
		renames[strings.ToLower(m[1])] = m[2]
	}
	renamed := func(table string) string {
		if dst, ok := renames[strings.ToLower(table)]; ok {
			return dst
		}
		return table
	}
	key := func(tbl, col string) string { return strings.ToLower(db + "." + tbl + "." + col) }
	link := func(tbl, col, parent, target string, seq int) {
		if target == "" {
			target = fmt.Sprintf("#%d", seq)
		}
		from := key(renamed(parent), target)
		targets.children[from] = append(targets.children[from], key(tbl, col))
	}
	column := func(tbl, col, tail string) {
		id := key(tbl, col)
		targets.fields[id] = db + "." + tbl + "." + col
		if isErasureColumn(tbl, col) {
			targets.required["columns"][targets.fields[id]] = true
		}
		if erasurePK.MatchString(tail) {
			targets.primary[id] = key(tbl, "#0")
		}
		for _, ref := range erasureRef.FindAllStringSubmatch(tail, -1) {
			link(tbl, col, ref[1], ref[2], 0)
		}
	}
	for _, m := range erasureCreate.FindAllStringSubmatch(src, -1) {
		tbl := renamed(m[1])
		body := erasureLiteral.ReplaceAllString(m[2], "''")
		if pk := erasureTablePK.FindStringSubmatch(body); pk != nil {
			for seq, col := range erasureNames(pk[1]) {
				targets.primary[key(tbl, col)] = key(tbl, fmt.Sprintf("#%d", seq))
			}
		}
		for _, c := range erasureField.FindAllStringSubmatch(body, -1) {
			column(tbl, c[1], c[2])
		}
		for _, fk := range erasureTableFK.FindAllStringSubmatch(body, -1) {
			dest := erasureNames(fk[3])
			for seq, col := range erasureNames(fk[1]) {
				var target string
				if seq < len(dest) {
					target = dest[seq]
				}
				link(tbl, col, fk[2], target, seq)
			}
		}
	}
	for _, m := range erasureAdd.FindAllStringSubmatch(src, -1) {
		column(renamed(m[1]), m[2], m[3])
	}
}

func (targets erasureTargets) collect(file, src string) {
	db := "workspace"
	if strings.HasPrefix(file, "packages/authority-store/v22/") {
		db = "authority"
	}
	targets.collectSchema(db, src)
	for _, m := range erasureEvent.FindAllStringSubmatch(src, -1) {
		targets.required["events"][m[1]] = true
	}
	if strings.HasPrefix(file, "packages/ownclass-l3/") {
		for _, m := range erasureRecord.FindAllStringSubmatch(src, -1) {
			for _, kind := range erasureKind.FindAllStringSubmatch(m[1], -1) {
				targets.required["events"][kind[1]] = true
			}
		}
	}
	if db == "authority" {
		for _, m := range erasurePool.FindAllStringSubmatch(src, -1) {
			targets.required["pools"][m[1]] = true
		}
	}
}

// 所有文件收齐后再沿外键展开，显式目标列与省略列的主键序号都要核对。
func (targets erasureTargets) followReferences() {
	columns := targets.required["columns"]
	var queue []string
	for name := range columns {
		queue = append(queue, strings.ToLower(name))
	}
	for i := 0; i < len(queue); i++ {
		id := queue[i]
		if pk := targets.primary[id]; pk != "" {
			queue = append(queue, pk)
		}
		for _, child := range targets.children[id] {
			if name := targets.fields[child]; name != "" && !columns[name] {
				columns[name] = true
				queue = append(queue, child)
			}
		}
	}
}

func erasureAction(section, target string) string {
	if section == "pools" {
		switch target {
		case "media_public":
			return "RETAIN_SHARED_MEDIA"
		case "artifacts_principal":
			return "PURGE_PRINCIPAL_FILES"
		}
		return ""
	}
	if section == "events" || strings.HasPrefix(target, "workspace.causal_events.") || target == "workspace.spaces_v22.owner_principal_id" {
		return "REDACT_PAYLOAD_AND_PSEUDONYMIZE"
	}
	if strings.HasPrefix(target, "authority.") {
		return "RETAIN_AUTHORITY"
	}
	if strings.HasPrefix(target, "workspace.") {
		return "PURGE_ROWS"
	}
	return ""
}

func (targets erasureTargets) validate(root string, violations *[]string) {
	targets.followReferences()
	var policy map[string]map[string]erasureRule
	raw, err := os.ReadFile(filepath.Join(root, erasureFile))
	if err != nil || json.Unmarshal(raw, &policy) != nil {
		*violations = append(*violations, erasureFile+":1:1 [INVALID_ERASURE_POLICY] Fix: 补齐可解析的双库、事件和文件池登记。")
		return
	}
	add := func(code, target string) {
		*violations = append(*violations, fmt.Sprintf("%s:1:1 [%s] %s. Fix: 登记对应处置动作和非空依据。", erasureFile, code, target))
	}
	for _, section := range []string{"columns", "events", "pools"} {
		rules := policy[section]
		for target := range rules {
			targets.required[section][target] = true
		}
		var keys []string
		for key := range targets.required[section] {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		if section == "columns" && len(keys) == 0 {
			add("INVALID_ERASURE_POLICY", section)
		}
		for _, target := range keys {
			rule, ok := rules[target]
			if !ok {
				add("UNREGISTERED_ERASURE_"+strings.ToUpper(strings.TrimSuffix(section, "s")), target)
				continue
			}
			expected := erasureAction(section, target)
			if strings.TrimSpace(target) == "" || expected == "" || rule.Action != expected || strings.TrimSpace(rule.Reason) == "" {
				add("INVALID_ERASURE_POLICY", target)
			}
		}
	}
}
