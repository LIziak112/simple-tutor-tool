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

type erasureTargets map[string]map[string]bool

type erasureRule struct {
	Action string `json:"action"`
	Reason string `json:"reason"`
}

var (
	erasureSource = regexp.MustCompile(`^(?:apps/server/v22|packages/(?:ownclass-l[0-4]|authority-store/v22))/`)
	erasureRename = regexp.MustCompile(`(?i)\bALTER\s+TABLE\s+(\w+)\s+RENAME\s+TO\s+(\w+)`)
	erasureCreate = regexp.MustCompile(`(?i)\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s*\(([^;]+?)\)\s*(?:STRICT\s*)?;`)
	erasureField  = regexp.MustCompile(`(?i)(?:^|,)\s*(\w+)\s+(?:TEXT|INTEGER|REAL|NUMERIC|BLOB|ANY)\b`)
	erasureAdd    = regexp.MustCompile(`(?i)\bALTER\s+TABLE\s+(\w+)\s+ADD\s+(?:COLUMN\s+)?(\w+)`)
	erasureEvent  = regexp.MustCompile(`\bbuildSkeleton\s*\(\s*\{[^{}]*?\bkind\s*:\s*['"]([^'"]+)['"]`)
	erasureRecord = regexp.MustCompile(`\b(?:record|events\.push)\s*\(([^,)]*)`)
	erasureKind   = regexp.MustCompile(`(?:^|[?:])\s*['"]([^'"]+)['"]`)
	erasurePool   = regexp.MustCompile(`\bfolder\(\s*['"]([^'"]+)['"]`)
	erasureCamel  = regexp.MustCompile(`([a-z])([A-Z])`)
	erasureScoped = regexp.MustCompile(`(?:^|_)(?:student|learner|actor|principal|owner|participant|teacher|user|subject|account|run|rid|entity|space|namespace|ns)(?:_opaque)?(?:_ids?)?$`)
)

func isErasureColumn(table, col string) bool {
	name := strings.ToLower(erasureCamel.ReplaceAllString(col, "${1}_${2}"))
	switch strings.ToLower(table) + "." + name {
	case "principals.id", "memberships.id", "private_files.id", "staging_proposals_v22.id",
		"oc_runs.id", "alias_history.old_id", "alias_history.current_id",
		"spaces_v22.id", "entities.id", "entities.superseded_by", "entity_components.id",
		"entity_revisions.id", "knowledge_edges.src", "knowledge_edges.dst",
		"oc_commands.k", "login_rate_limits_v22.scope_key", "causal_events.payload":
		return true
	}
	return erasureScoped.MatchString(name) || name == "target" || name == "target_key"
}

func newErasureTargets() erasureTargets {
	t := erasureTargets{"columns": {}, "events": {}, "pools": {"media_public": true, "artifacts_principal": true}}
	for _, event := range []string{"Event", "Attempt", "ObserveAid", "Govern", "Evaluate", "EvaluateSelf", "Synthesize", "Calibrate", "Consume", "Govern.RunReleased", "Govern.RunUnpublished"} {
		t["events"][event] = true
	}
	return t
}

// 静态检查补充运行时审计，只提取源码中可读的建表、事件和建池语句。
func (targets erasureTargets) collect(file, src string) {
	db := "workspace"
	if strings.HasPrefix(file, "packages/authority-store/v22/") {
		db = "authority"
	}
	renames := map[string]string{}
	for _, m := range erasureRename.FindAllStringSubmatch(src, -1) {
		renames[m[1]] = m[2]
	}
	column := func(name, col string) {
		if dst, ok := renames[name]; ok {
			name = dst
		}
		if isErasureColumn(name, col) {
			targets["columns"][db+"."+name+"."+col] = true
		}
	}
	for _, m := range erasureCreate.FindAllStringSubmatch(src, -1) {
		for _, c := range erasureField.FindAllStringSubmatch(m[2], -1) {
			column(m[1], c[1])
		}
	}
	for _, m := range erasureAdd.FindAllStringSubmatch(src, -1) {
		column(m[1], m[2])
	}
	for _, m := range erasureEvent.FindAllStringSubmatch(src, -1) {
		targets["events"][m[1]] = true
	}
	if strings.HasPrefix(file, "packages/ownclass-l3/") {
		for _, m := range erasureRecord.FindAllStringSubmatch(src, -1) {
			for _, kind := range erasureKind.FindAllStringSubmatch(m[1], -1) {
				targets["events"][kind[1]] = true
			}
		}
	}
	if db == "authority" {
		for _, m := range erasurePool.FindAllStringSubmatch(src, -1) {
			targets["pools"][m[1]] = true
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
			targets[section][target] = true
		}
		var keys []string
		for key := range targets[section] {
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
