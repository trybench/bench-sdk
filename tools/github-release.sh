#!/usr/bin/env bash
# Create a release tag at the commit being published, with its GitHub release,
# or mark the existing release latest. The release job of
# .github/workflows/publish.yml runs it for each package that its job published
# (for Go, creating the go/vX.Y.Z tag is the publication).
#
#   GH_TOKEN=... GITHUB_SHA=... tools/github-release.sh js/v1.2.3
#
# A tag created here with the workflow's GITHUB_TOKEN does not start another
# workflow run, so publishing on a merge to main never triggers a second publish.
set -euo pipefail
tag="$1"
if gh release view "$tag" >/dev/null 2>&1; then
  gh release edit "$tag" --latest --draft=false
else
  gh release create "$tag" --target "$GITHUB_SHA" --title "$tag" --generate-notes --latest
fi
