package main

import (
	"fmt"
	"os"
	"strings"
	"sync"
)

func parseArgs(args []string) (root string, fastHook bool) {
	cwd, err := os.Getwd()
	if err != nil {
		cwd = "."
	}
	root = cwd
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--fast-hook" {
			fastHook = true
		} else if arg == "--root" && i+1 < len(args) {
			root = args[i+1]
			i++
		} else if strings.HasPrefix(arg, "--root=") {
			root = strings.TrimPrefix(arg, "--root=")
		}
	}
	return root, fastHook
}

func main() {
	if len(os.Args) == 3 && os.Args[1] == "--v22" {
		checkV22(os.Args[2], true)
		return
	}
	root, fastHook := parseArgs(os.Args[1:])
	checkV22(root, false)
	snap, err := buildRepoSnapshot(root, fastHook)
	if err != nil {
		fmt.Fprintf(os.Stderr, "oc-guard snapshot failed: %v\n", err)
		os.Exit(1)
	}

	results := make([]GateResult, 4)
	var wg sync.WaitGroup
	runners := []func(*RepoSnapshot) GateResult{
		runPurityGate,
		runDepsGate,
		runFileSizeGate,
		runInkRedlinesGate,
	}
	for i, fn := range runners {
		wg.Add(1)
		go func(idx int, f func(*RepoSnapshot) GateResult) {
			defer wg.Done()
			results[idx] = f(snap)
		}(i, fn)
	}
	wg.Wait()

	failed := false
	for _, r := range results {
		for _, line := range r.Stdout {
			fmt.Fprintln(os.Stdout, line)
		}
		for _, line := range r.Stderr {
			fmt.Fprintln(os.Stderr, line)
		}
		if r.Failed {
			failed = true
		}
	}

	if failed {
		os.Exit(1)
	}
}
