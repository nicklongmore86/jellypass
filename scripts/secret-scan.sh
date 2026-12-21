#!/usr/bin/env bash
# Looks for secrets with Gitleaks (MIT licence; no account or key), as .github/workflows/secret-scan.yaml runs it:
#
#   bash scripts/secret-scan.sh                # every file in HEAD
#   bash scripts/secret-scan.sh origin/main    # and every commit since origin/main, so a secret added and then removed
#                                              # is found too; older history is not looked at
#
# Prints where each finding is and which rule it broke, never the text it found. Exits 1 if there is any. The rules, and
# the made-up values the tests are allowed, are in .gitleaks.toml.
set -euo pipefail

# The release and its archives' SHA-256. Update them together, from the release's checksums.txt
# (https://github.com/gitleaks/gitleaks/releases).
version=8.30.1
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target=linux_x64 sha256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;;
  Linux-aarch64) target=linux_arm64 sha256=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 ;;
  Darwin-arm64) target=darwin_arm64 sha256=b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5 ;;
  *) echo "No pinned Gitleaks for $(uname -s) $(uname -m)." >&2; exit 2 ;;
esac

cd "$(dirname "$0")/.."
base="${1:-}"
temp="$(mktemp -d)"
trap 'rm -rf "$temp"' EXIT

curl -fsSL --retry 3 --proto '=https' -o "$temp/gitleaks.tar.gz" \
  "https://github.com/gitleaks/gitleaks/releases/download/v${version}/gitleaks_${version}_${target}.tar.gz"
if command -v sha256sum > /dev/null; then sum=(sha256sum); else sum=(shasum -a 256); fi
echo "${sha256}  ${temp}/gitleaks.tar.gz" | "${sum[@]}" -c - > /dev/null
tar -xzf "$temp/gitleaks.tar.gz" -C "$temp" gitleaks

found=0
# scan <what> <gitleaks arguments>: the report is redacted, stays in the temporary directory, and only the rule and the
# place are read from it. An allowance goes in .gitleaks.toml, where a review sees it, so inline ones don't count.
scan() {
  local what="$1" status=0
  shift
  "$temp/gitleaks" "$@" --config .gitleaks.toml --ignore-gitleaks-allow --redact=100 --no-banner --log-level error \
    --report-format json --report-path "$temp/report.json" --exit-code 10 || status=$?
  case "$status" in
    0) echo "$what: no secrets found." ;;
    10)
      found=1
      echo "$what: possible secrets (rule, file, line, commit):"
      jq -r '.[] | [.RuleID, .File, .StartLine, .Commit[0:12]] | @tsv' "$temp/report.json"
      ;;
    *) echo "Gitleaks failed on $what (exit $status)." >&2; exit 2 ;;
  esac
}

if [ -n "$base" ]; then
  if git rev-parse --verify --quiet --end-of-options "${base}^{commit}" > /dev/null; then
    scan "Commits since $(git rev-parse --short "$base")" git . --log-opts="$(git rev-parse "$base")..HEAD"
  else
    # A push that made the branch, or replaced its history, names no commit to start from.
    echo "No commit ${base} here: only the files are scanned."
  fi
fi

# The files as committed, without what Git ignores.
mkdir "$temp/tree"
git archive HEAD | tar -x -C "$temp/tree"
cp .gitleaks.toml "$temp/tree/"
cd "$temp/tree"
scan 'Files' dir .
exit "$found"
