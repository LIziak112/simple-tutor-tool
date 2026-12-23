package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

func stripCommentsV22(raw []byte) []byte {
	return []byte(stripCommentsPreserveColsGo(string(raw)))
}

func checkV22(root string, only bool) {
	base := filepath.Join(root, "packages")
	_, gitErr := os.Stat(filepath.Join(root, ".git"))
	requireNonEmpty := only || gitErr == nil

	if _, bErr := os.Stat(base); bErr != nil {
		reason := ""
		if requireNonEmpty {
			reason = "EMPTY"
		}
		if only {
			fmt.Fprintf(os.Stdout, "{\"reason\":%q,\"scanned\":0}\n", reason)
		} else if reason != "" {
			fmt.Fprintf(os.Stderr, "{\"reason\":%q,\"scanned\":0}\n", reason)
		}
		if reason != "" {
			os.Exit(1)
		}
		return
	}

	n := 0
	allowed := regexp.MustCompile(`^(ownclass-l[0-4]|authority-store|workspace-shell)/`)
	ext := regexp.MustCompile(`(\.[cm]?[jt]sx?|/package\.json)$`)
	codeOnlyExt := regexp.MustCompile(`\.[cm]?[jt]sx?$`)
	testSpecRe := regexp.MustCompile(`\.(test|spec)\.`)
	legacy := regexp.MustCompile(`[\x27"\x60][^\x27"\x60\n]*(@learning-kernel/|kernel-core|ownclass-plugins|ownclass-web-sdk|@ownclass/(plugins|web-sdk|authority-store-legacy)|portal-compat-routes)`)
	appsReverse := regexp.MustCompile(`[\x27"\x60](apps/|([^\x27"\x60\n]*/)?apps/)`)
	shell := regexp.MustCompile(`[\x27"\x60][^\x27"\x60\n]*workspace-shell`)
	layer := regexp.MustCompile(`^ownclass-l([0-4])/`)
	ref := regexp.MustCompile(`[\x27"\x60][^\x27"\x60\n]*?(@ownclass/l|ownclass-l)([0-4])`)
	dynImport := regexp.MustCompile(`\bimport\s*\(([^)]*)\)`)
	cleanDynArg := regexp.MustCompile(`^\s*(\x27[^\x27\n]+\x27|"[^"\n]+"|\x60[^\x60${}\n]+\x60)\s*$`)

	err := filepath.WalkDir(base, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == base {
			return nil
		}
		name := filepath.ToSlash(strings.TrimPrefix(path, base+string(os.PathSeparator)))
		if d.IsDir() {
			switch d.Name() {
			case "node_modules", "tests", "dist":
				return filepath.SkipDir
			}
			if !allowed.MatchString(name + "/") {
				return filepath.SkipDir
			}
			return nil
		}
		if !allowed.MatchString(name) || !ext.MatchString(name) {
			return nil
		}
		b, e := os.ReadFile(path)
		if e != nil {
			return e
		}
		if !strings.HasSuffix(name, ".json") {
			n++
			b = stripCommentsV22(b)
		}
		if legacy.Match(b) {
			return errors.New("LEGACY")
		}
		if m := layer.FindStringSubmatch(name); m != nil {
			if !strings.HasSuffix(name, ".json") {
				for _, dm := range dynImport.FindAllSubmatch(b, -1) {
					if !cleanDynArg.Match(dm[1]) {
						return errors.New("REVERSE")
					}
				}
			}
			if appsReverse.Match(b) {
				return errors.New("REVERSE")
			}
			if m[1] <= "2" && shell.Match(b) {
				return errors.New("REVERSE")
			}
			for _, t := range ref.FindAllSubmatch(b, -1) {
				if string(t[2]) > m[1] {
					return errors.New("REVERSE")
				}
			}
		}
		return nil
	})

	if err == nil {
		for _, appSub := range []string{"apps/server/v22", "apps/web/src/v22"} {
			appDir := filepath.Join(root, filepath.FromSlash(appSub))
			if _, sErr := os.Stat(appDir); sErr != nil {
				continue
			}
			err = filepath.WalkDir(appDir, func(path string, d fs.DirEntry, wErr error) error {
				if wErr != nil {
					return wErr
				}
				if d.IsDir() {
					if path != appDir {
						switch d.Name() {
						case "node_modules", "tests", "dist":
							return filepath.SkipDir
						}
					}
					return nil
				}
				name := filepath.ToSlash(strings.TrimPrefix(path, appDir+string(os.PathSeparator)))
				if !codeOnlyExt.MatchString(name) || testSpecRe.MatchString(name) {
					return nil
				}
				b, rErr := os.ReadFile(path)
				if rErr != nil {
					return rErr
				}
				n++
				b = stripCommentsV22(b)
				if legacy.Match(b) {
					return errors.New("LEGACY")
				}
				return nil
			})
			if err != nil {
				break
			}
		}
	}

	reason := ""
	if err != nil {
		reason = err.Error()
	} else if n == 0 && requireNonEmpty {
		reason = "EMPTY"
	}

	if only {
		fmt.Fprintf(os.Stdout, "{\"reason\":%q,\"scanned\":%d}\n", reason, n)
	} else if reason != "" {
		fmt.Fprintf(os.Stderr, "{\"reason\":%q,\"scanned\":%d}\n", reason, n)
	}
	if reason != "" {
		os.Exit(1)
	}
}
