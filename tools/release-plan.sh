#!/usr/bin/env bash
# Decide which SDK packages a run of .github/workflows/publish.yml releases.
# Read-only: it reads the manifests, asks the public registries and the
# repository's tags whether each version exists, and never publishes anything.
#
#   tools/release-plan.sh             # push to main: every package whose version is not released
#   tools/release-plan.sh js/v1.2.3   # release tag: only that package, if the tag matches its manifest
#
# Prints key=value lines for $GITHUB_OUTPUT: npm, pypi, crates and go (true or
# false) and npm_version, pypi_version, crates_version and go_version. Any answer
# other than "found" or "not found" stops the run, so a registry outage can
# neither skip a release silently nor publish twice.
set -euo pipefail
cd "$(dirname "$0")/.."

npm_version=$(node -p "require('./package.json').version")
pypi_version=$(python3 -c 'import tomllib; print(tomllib.load(open("python/pyproject.toml", "rb"))["project"]["version"])')
crates_version=$(sed -n 's/^version = "\(.*\)"$/\1/p' rust/Cargo.toml | head -n 1)
go_version=$(sed -n 's/^const Version = "\(.*\)"$/\1/p' go/version.go)
for version in "$npm_version" "$pypi_version" "$crates_version" "$go_version"; do
  if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.+-]*$ ]]; then
    echo "::error::Cannot read a version from the manifests (got '$version')" >&2
    exit 1
  fi
done

# released URL: true for HTTP 200, false for 404, anything else stops the run.
released() {
  local code
  if ! code=$(curl -sS -o /dev/null -w '%{http_code}' --retry 4 --retry-delay 5 --max-time 30 \
    -A 'trybench/bench-sdk release check (https://github.com/trybench/bench-sdk)' "$1"); then
    echo "::error::Cannot reach $1" >&2
    return 1
  fi
  case "$code" in
    200) echo true ;;
    404) echo false ;;
    *) echo "::error::$1 answered HTTP $code" >&2; return 1 ;;
  esac
}

# The Go module has no registry upload: the go/vX.Y.Z tag is the release.
go_tagged() {
  local status=0
  git ls-remote --exit-code --tags origin "refs/tags/go/v$go_version" >/dev/null || status=$?
  case "$status" in
    0) echo true ;;
    2) echo false ;;
    *) echo "::error::Cannot list the repository's tags" >&2; return 1 ;;
  esac
}

npm_released=$(released "https://registry.npmjs.org/@benchai%2Fsdk/$npm_version")
pypi_released=$(released "https://pypi.org/pypi/trybench-sdk/$pypi_version/json")
crates_released=$(released "https://crates.io/api/v1/crates/trybench-sdk/$crates_version")
go_released=$(go_tagged)

publish() { [ "$1" = true ] && echo false || echo true; }
npm=$(publish "$npm_released")
pypi=$(publish "$pypi_released")
crates=$(publish "$crates_released")
go=$(publish "$go_released")

if [ $# -gt 0 ]; then
  # A release tag releases only its own package, and only its manifest version.
  tag="$1"
  case "$tag" in
    js/v*) expected="$npm_version" pypi=false crates=false go=false ;;
    python/v*) expected="$pypi_version" npm=false crates=false go=false ;;
    rust/v*) expected="$crates_version" npm=false pypi=false go=false ;;
    # The pushed tag is itself the Go release, so it always counts as new here.
    go/v*) expected="$go_version" npm=false pypi=false crates=false go=true ;;
    *) echo "::error::$tag is not a release tag" >&2; exit 1 ;;
  esac
  if [ "${tag#*/v}" != "$expected" ]; then
    echo "::error::Tag $tag does not match the manifest version $expected" >&2
    exit 1
  fi
fi

printf '%s\n' "npm=$npm" "npm_version=$npm_version" "pypi=$pypi" "pypi_version=$pypi_version" \
  "crates=$crates" "crates_version=$crates_version" "go=$go" "go_version=$go_version"
printf '%s\n' >&2 \
  "@benchai/sdk $npm_version on npm: released=$npm_released, publish=$npm" \
  "trybench-sdk $pypi_version on PyPI: released=$pypi_released, publish=$pypi" \
  "trybench-sdk $crates_version on crates.io: released=$crates_released, publish=$crates" \
  "Go module v$go_version (tag go/v$go_version): tagged=$go_released, publish=$go"
