#!/bin/sh
# Builds the airport's program and publishes it as a GitHub release airport-v<version>: the program gzipped, its checksum and install.sh,
# the files install.sh and `airport upgrade` read. What .github/workflows/airport-release.yml runs for a pushed tag, on its Linux runner
# (the version order below uses GNU `sort -V`); needs gh logged in and docker or podman (CONTAINER) for the CI image:
#   program/install/scripts/release.sh <version>
# <version> must be what program/install/scripts/VERSION holds at the commit it runs on: a release is tagged on the merge commit of its
# version pull request (docs/refs/releasing.md). GitHub's latest release is the newest full release, so a version lower than the latest
# one (a late patch for an older line) is made with --latest=false, and a pre-release never is the latest. The asset names are the
# ones install.sh builds from uname.
set -eu

version=$1
echo "$version" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$' || {
	echo "release.sh: not a version: $version" >&2
	exit 1
}

here=$(dirname "$0")
held=""
[ ! -f "$here/VERSION" ] || held=$(tr -d '[:space:]' <"$here/VERSION")
[ "$held" = "$version" ] || {
	echo "release.sh: program/install/scripts/VERSION at this commit holds ${held:-nothing}, not $version: a release is published on the commit of its version pull request" >&2
	exit 1
}

# Every release of the repository, drafts included, as `<tag> <whether it is the latest>`.
releases=$(gh release list --limit 1000 --json tagName,isLatest --jq '.[] | "\(.tagName) \(.isLatest)"' 2>&1) || {
	echo "release.sh: could not read the releases: $releases" >&2
	exit 1
}
# A leftover draft counts, so a rerun never makes a second draft of the tag.
printf '%s\n' "$releases" | awk -v tag="airport-v$version" '$1 == tag { found = 1 } END { exit !found }' && {
	echo "release.sh: airport-v$version has a release or a draft already: a published release is never rebuilt, and a leftover draft is deleted with gh release delete airport-v$version --yes" >&2
	exit 1
}

case $version in
*-*) flag=--prerelease ;;
*)
	# The release GitHub marks latest, not the newest by date: a late patch made with --latest=false is the newest by date.
	newest=$(printf '%s\n' "$releases" | awk '$2 == "true" { print $1 }')
	if [ -z "$newest" ] || [ "$(printf '%s\n%s\n' "${newest#airport-v}" "$version" | sort -V | tail -n 1)" = "$version" ]; then
		flag=--latest
	else
		flag=--latest=false
	fi
	;;
esac

commit=$(git rev-parse HEAD)
# `make image` names the image by the hash of its inputs and prints its id, the same image `make check` ran.
image=$(make -s image)
dist=$(mktemp -d)
trap 'rm -rf "$dist"' EXIT
# Built in the CI image: bun signs a macOS program ad hoc, which Apple silicon needs to run it.
${CONTAINER:-podman} run --rm -w /tmp -e AIRPORT_VERSION="$version" -e AIRPORT_COMMIT="$commit" \
	-v "$PWD":/repo:ro -v "$dist":/dist "$image" \
	bun build --compile --target=bun-darwin-arm64 /repo/program/cli/binary.ts --outfile /dist/airport-darwin-arm64
gzip -9n "$dist/airport-darwin-arm64"
(cd "$dist" && shasum -a 256 airport-darwin-arm64.gz >airport-darwin-arm64.gz.sha256)
sed "s/^version=.*/version=$version/" "$here/install.sh" >"$dist/install.sh"

# A draft until every file is up, so a failed upload leaves a hidden draft and never a latest release without install.sh.
gh release create "airport-v$version" "$dist/airport-darwin-arm64.gz" "$dist/airport-darwin-arm64.gz.sha256" "$dist/install.sh" \
	--draft --verify-tag --title "Airport $version" --generate-notes
gh release edit "airport-v$version" --draft=false "$flag"
