#!/bin/sh
# OwnClass v2.2 `:8787` POSIX Cutover & 1-Minute Rollback Script (`ops/cutover-8787.sh`)
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
NODE_BIN=${NODE_BIN:-node}
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=384}"

HAS_REQUIRE_OWNER=0

validate_args() {
  v_source=""
  v_target=""
  v_cold=""
  v_pointer=""
  v_prev=""
  v_cand=""
  v_upgrade_existing=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --source)
        [ "$#" -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }
        v_source="$2"
        shift 2
        ;;
      --target)
        [ "$#" -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }
        v_target="$2"
        shift 2
        ;;
      --cold-backup)
        [ "$#" -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }
        v_cold="$2"
        shift 2
        ;;
      --pointer)
        [ "$#" -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }
        v_pointer="$2"
        shift 2
        ;;
      --prev-release)
        [ "$#" -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }
        v_prev="$2"
        shift 2
        ;;
      --cand-release)
        [ "$#" -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }
        v_cand="$2"
        shift 2
        ;;
      --simulate-disk-free-bytes)
        [ "$#" -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }
        shift 2
        ;;
      --require-owner)
        [ "$#" -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }
        HAS_REQUIRE_OWNER=1
        shift 2
        ;;
      --inject-smoke-failure|--open-new-writes)
        shift 1
        ;;
      --upgrade-existing-target)
        v_upgrade_existing=1
        shift 1
        ;;
      *)
        echo "Unknown option: $1" >&2
        exit 2
        ;;
    esac
  done

  if [ "$v_upgrade_existing" -eq 1 ]; then
    if [ -z "$v_target" ]; then
      echo "Usage: sh ops/cutover-8787.sh --upgrade-existing-target --target <v22-data> [--source <v3-data>] [--pointer <current-symlink> --cand-release <v22-rel> [--prev-release <v3-rel>]] [--require-owner tutor:tutor] [--open-new-writes]" >&2
      exit 2
    fi
    if [ -n "$v_pointer" ] && [ -z "$v_cand" ]; then
      echo "Missing --cand-release when --pointer is provided with --upgrade-existing-target" >&2
      exit 2
    fi
  elif [ -z "$v_source" ] || [ -z "$v_target" ] || [ -z "$v_cold" ] || [ -z "$v_pointer" ] || [ -z "$v_prev" ] || [ -z "$v_cand" ]; then
    echo "Usage: sh ops/cutover-8787.sh --source <v3-data> --cold-backup <cold-snap> --target <v22-data> --pointer <current-symlink> --prev-release <v3-rel> --cand-release <v22-rel> [--require-owner tutor:tutor] [--open-new-writes]" >&2
    exit 2
  fi
}

validate_args "$@"

if [ "$HAS_REQUIRE_OWNER" -eq 0 ] && [ "$(id -u)" -eq 0 ] && id tutor >/dev/null 2>&1; then
  set -- "$@" --require-owner "tutor:tutor"
fi

exec "$NODE_BIN" "$REPO_ROOT/ops/v22-cutover.mjs" "$@"
