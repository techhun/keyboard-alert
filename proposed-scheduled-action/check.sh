#!/usr/bin/env bash
# Isolated proposal for review.
set -euo pipefail
readonly FETCH_SECONDS=20 REF_SECONDS=10 HEALTH_SECONDS=20
readonly LIST_SECONDS=45 VIEW_SECONDS=45 LOG_SECONDS=90
readonly EVIDENCE_SECONDS=240 COLLECT_SECONDS=45 STARTUP_ALLOWANCE_SECONDS=60
readonly TOTAL_BUDGET_SECONDS=$((EVIDENCE_SECONDS + COLLECT_SECONDS + STARTUP_ALLOWANCE_SECONDS))
repo=${KEYBOARD_ALERT_REPO:-/workspace/keyboard-alert}
state=${SWAGKEYS_STATE_DIR:-"$PWD/state"}
cli="$repo/scripts/swagkeys-degraded-alert.mjs"
bounded() { timeout --signal=KILL "$@"; }
in_evidence() { timeout --foreground --signal=KILL "$@"; }

gather() {
  local dir=$1 ref=$2 sha selected run attempt
  in_evidence "$FETCH_SECONDS" git -C "$repo" fetch --no-tags --no-write-fetch-head origin "refs/heads/watcher-state:$ref" >"$dir/fetch.log" 2>&1 || return
  sha=$(in_evidence "$REF_SECONDS" git -C "$repo" rev-parse --verify "$ref^{commit}") || return
  [[ $sha =~ ^[0-9a-f]{40}$ ]] || return 1
  in_evidence "$HEALTH_SECONDS" bash -eu -c '
    git -C "$1" show "$2:system-health-slow.json" > "$3/health.json"
    git -C "$1" log -1 --format=%ct "$2" -- system-health-slow.json > "$3/health-time.txt"
  ' _ "$repo" "$sha" "$dir" || return
  in_evidence "$LIST_SECONDS" gh api 'repos/techhun/keyboard-alert/actions/workflows/keyboard-alert-slow.yml/runs?per_page=5' >"$dir/runs.json" || return
  selected=$(node "$helper" select "$dir") || return
  read -r run attempt <<< "$selected"
  local attempt_endpoint="repos/techhun/keyboard-alert/actions/runs/$run/attempts/$attempt"
  in_evidence "$VIEW_SECONDS" bash -eu -c '
    gh api "$1" > "$2/view.json"
    gh api "$1/jobs?per_page=100" > "$2/jobs.json"
  ' _ "$attempt_endpoint" "$dir" || return
  in_evidence "$LOG_SECONDS" gh run view "$run" --repo techhun/keyboard-alert --attempt "$attempt" --log >"$dir/slow.log" || return
  node "$helper" snapshot "$dir" "$sha" "$run" "$attempt"
}

helper="$(cd -- "$(dirname -- "$0")" && pwd -P)/snapshot.mjs"
if [[ ${1:-} == --evidence ]]; then
  if ! gather "$2" "$3"; then
    printf '%s\n' 'swagkeys-degraded-alert: hold (evidence-collection-failed)' >&2
    exit 1
  fi
  exec node "$cli" check --health "$2/health.json" --slow-run "$2/slow-run.json" \
    --swag-log "$2/slow.log" --snapshot "$2/snapshot.json" --marker "$4"
fi

mkdir -p "$state/.degraded-evidence"
state=$(cd "$state" && pwd -P)
evidence=$(mktemp -d "$state/.degraded-evidence/run-XXXXXXXX")
ref="refs/swagkeys-degraded-evidence/${evidence##*/}"
cleanup() {
  if [[ -f $cli ]]; then
    bounded 2 git -C "$repo" update-ref -d "$ref" >/dev/null 2>&1 || true
  fi
  touch "$evidence/.complete"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Keep evidence for live and interrupted executions.
find "$state/.degraded-evidence" -ignore_readdir_race -mindepth 2 -maxdepth 2 -name .complete -type f -mmin +180 -print0 |
  while IFS= read -r -d '' completed; do rm -rf -- "${completed%/.complete}"; done

action=1
if [[ -f $cli ]]; then
  if bounded "$EVIDENCE_SECONDS" bash "$0" --evidence "$evidence" "$ref" "$state/degraded-alert.json"; then
    action=0
  fi
fi

collection=1
if (
  if ! flock -n 9; then
    printf '%s\n' 'SWAGKEYS collection skipped (another run holds the collection lock)' >&2
    exit 3
  fi
  mkdir "$evidence/collect" || exit 2
  for name in swagkeys-state.json keepodd-events.json; do
    if [[ -f $state/$name ]]; then
      cp -- "$state/$name" "$evidence/collect/$name" || exit 2
    fi
  done
  cd "$evidence/collect" || exit 2
  unset SWAGKEYS_DISCORD_WEBHOOK_URL SWG_DISCORD_WEBHOOK_URL
  export SWAGKEYS_SKIP_DISCORD=1
  bounded "$COLLECT_SECONDS" node "$repo/scripts/check-swagkeys.mjs" >"$evidence/collector.log" 2>&1
) 9>"$state/.degraded-collect.lock"; then
  summary=$(awk '/^SWAGKEYS_SUMMARY_JSON=/{line=$0} END{if (length(line)) print substr(line,1,15000)}' "$evidence/collector.log")
  if [[ -n $summary ]]; then
    printf '%s\n' "$summary"
    collection=0
  fi
else
  result=$?
  if [[ $result != 3 || -f $evidence/collector.log ]]; then
    collection=2
    printf 'SWAGKEYS collector did not complete (rc=%s); isolated changes discarded\n' "$result" >&2
  fi
fi
if [[ $action == 0 ]]; then exit 0; fi
exit "$collection"
