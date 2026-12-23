#!/usr/bin/env bash
# Revert-check harness (mutation-style verification of a claimed fix).
#
# For a commit C that claims to fix a defect, this script:
#   1. creates a throwaway git worktree at the current HEAD (never touches the
#      caller's working tree),
#   2. reverse-applies ONLY the production (non-test) part of C's diff,
#   3. runs the given test files there.
#
# The fix counts as revert-checked when the tests FAIL with C's production
# change reverted. The script exits:
#   0  tests failed on the reverted tree       -> REVERT-CHECK PASSED (fix is load-bearing)
#   1  tests passed on the reverted tree       -> REVERT-CHECK FAILED (tests do not guard the fix)
#   2  reverse patch did not apply cleanly     -> NOT VERIFIED (needs a targeted mutation)
#
# Usage: scripts/revert-check.sh <commit> <test-file> [<test-file> ...]
# Optional: REVERT_CHECK_FILTER='<vitest -t pattern>' to restrict test names.
# Optional: REVERT_CHECK_PATCH=<file> to apply a custom mutation patch instead
#           of reverse-applying the commit (for commits later code has rewritten).
set -u
commit="$1"; shift
repo="$(git rev-parse --show-toplevel)"
outdir="${REVERT_CHECK_OUT:-$repo/results/revert-checks}"
mkdir -p "$outdir"
short="$(git rev-parse --short "$commit")"
log="$outdir/${short}${REVERT_CHECK_TAG:+-$REVERT_CHECK_TAG}.log"
wt="$(mktemp -d /tmp/revert-check-XXXXXX)"
cleanup() { git -C "$repo" worktree remove --force "$wt" >/dev/null 2>&1 || true; rm -rf "$wt"; }
trap cleanup EXIT

git -C "$repo" worktree add --detach "$wt" HEAD >/dev/null 2>&1
ln -s "$repo/node_modules" "$wt/node_modules"

target="HEAD"
if [ -n "${REVERT_CHECK_PATCH:-}" ]; then
  if ! git -C "$wt" apply "$REVERT_CHECK_PATCH" >"$log" 2>&1; then
    echo "RESULT: NOT VERIFIED (custom mutation patch did not apply)" | tee -a "$log"; exit 2
  fi
else
  if ! git -C "$repo" diff "$commit^" "$commit" -- . ':(exclude)*.test.ts' ':(exclude)*.test.tsx' \
      | git -C "$wt" apply -R >"$log" 2>&1; then
    git -C "$wt" checkout --detach "$commit" >/dev/null 2>&1
    target="$commit"
    if ! git -C "$repo" diff "$commit^" "$commit" -- . ':(exclude)*.test.ts' ':(exclude)*.test.tsx' \
        | git -C "$wt" apply -R >"$log" 2>&1; then
      echo "RESULT: NOT VERIFIED (reverse patch did not apply cleanly)" | tee -a "$log"; exit 2
    fi
  fi
fi
{
  echo "# revert-check commit=$(git rev-parse "$commit") head=$(git rev-parse HEAD) target=$target"
  echo "# date=$(date -u +%Y-%m-%dT%H:%M:%SZ) tests=$* filter=${REVERT_CHECK_FILTER:-<none>} patch=${REVERT_CHECK_PATCH:-<reverse of commit production diff>}"
  echo "# mutated files:"
  git -C "$wt" diff --stat
} >>"$log"

args=(run "$@")
[ -n "${REVERT_CHECK_FILTER:-}" ] && args+=(-t "$REVERT_CHECK_FILTER")
( cd "$wt" && npx vitest "${args[@]}" ) >>"$log" 2>&1
rc=$?
if [ $rc -ne 0 ]; then
  echo "RESULT: REVERT-CHECK PASSED (tests fail with fix reverted, vitest rc=$rc)" | tee -a "$log"; exit 0
else
  echo "RESULT: REVERT-CHECK FAILED (tests still pass with fix reverted)" | tee -a "$log"; exit 1
fi
