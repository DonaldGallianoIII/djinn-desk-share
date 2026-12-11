#!/usr/bin/env bash
# Build the release zip from the committed tree (git archive honours .gitattributes export-ignore),
# then unpack it into a fresh folder and run the privacy scan and the tests on that copy.
# The zip is only reported ready when the scan finds nothing and every test passes.
#
# Usage: tools/make-release.sh [OUT_DIR]      (default: ./release)
# Every test file runs (each tests/*.test.mjs under node --test, each tests/test_*.py under pytest),
# each file's own exit status counts, and a failing file's output is printed. Any failure: NOT READY, exit 1.
#
# @interacts  reads the git HEAD; writes OUT_DIR/djinn-desk-<sha>.zip and OUT_DIR/check-<sha>/ (the unpacked copy)
# @deps       git, unzip, python3 with pytest (coverage.py too, or test_pytest_bay.py skips its cases), node
# @complexity one node process per .test.mjs file and one pytest process per test_*.py file, run one after another
# @alloc      one captured output string per test file, printed on failure then dropped
set -euo pipefail
cd "$(dirname "$0")/.."
out="${1:-release}"
sha="$(git rev-parse --short HEAD)"
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "warning: uncommitted changes are NOT in the zip (it is built from HEAD $sha)" >&2
fi
mkdir -p "$out"
zip="$out/djinn-desk-$sha.zip"
check="$out/check-$sha"
if [ -e "$check" ]; then echo "$check already exists; pick another OUT_DIR" >&2; exit 2; fi
git archive --format=zip --prefix=djinn-desk/ -o "$zip" HEAD
mkdir -p "$check" && unzip -q "$zip" -d "$check"
echo "== privacy scan"
python3 tools/privacy-check.py "$check/djinn-desk"
echo "== tests on the unpacked copy"
if ! python3 -c 'import pytest' 2>/dev/null; then
  echo "NOT READY: python3 has no pytest, so the Python tests cannot run (pip install pytest coverage)" >&2
  exit 1
fi

# Run one test file; print ok or FAIL with the file's whole output. Returns the file's own status.
run_one() {
  local name="$1"; shift
  local log
  if log="$("$@" 2>&1)"; then
    echo "ok    $name"
  else
    echo "FAIL  $name"
    printf '%s\n' "$log"
    return 1
  fi
}

failed=()
pushd "$check/djinn-desk" >/dev/null
shopt -s nullglob
node_tests=(tests/*.test.mjs)
py_tests=(tests/test_*.py)
shopt -u nullglob
if [ "${#node_tests[@]}" -eq 0 ] || [ "${#py_tests[@]}" -eq 0 ]; then
  echo "NOT READY: found ${#node_tests[@]} node and ${#py_tests[@]} Python test files in the copy" >&2
  exit 1
fi
for t in "${node_tests[@]}"; do
  run_one "$t" node --test "$t" || failed+=("$t")
done
for t in "${py_tests[@]}"; do
  run_one "$t" python3 -m pytest -q -p no:cacheprovider "$t" || failed+=("$t")
done
popd >/dev/null

if [ "${#failed[@]}" -ne 0 ]; then
  echo "NOT READY: ${#failed[@]} test file(s) failed: ${failed[*]}" >&2
  echo "The zip is at $zip but must not ship." >&2
  exit 1
fi
echo "READY: $zip"
