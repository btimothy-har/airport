#!/bin/sh
# The airport's first install on a machine: downloads a release's program from its GitHub release, checks its checksum and runs
# that program's own install. Later versions come with `airport upgrade`, which fetches and runs this same file from the release
# it moves to. Each release carries it as its asset install.sh, with the release's version written into the line below by
# release.sh, so the script and the program always come from one release. The one line in README.md pipes it to sh:
#   curl -fsSL https://github.com/btimothy-har/airport/releases/latest/download/install.sh | sh
# A Herdr home other than ~/.config/herdr-app goes after `sh -s --`. It needs curl, shasum
# and gunzip, which macOS has, and no login.
version=

# One function, called on the last line: a download cut short runs nothing.
main() {
	set -eu
	home=${1:-$HOME/.config/herdr-app}
	[ $# -le 1 ] || fail "usage: install.sh [<herdr home>]"
	[ -n "$version" ] || fail "this install.sh is not from a release (it names no version): use the one attached to a release"
	# The asset names are the ones release.sh uploads and the releases address the one upgrade.ts reads: keep them in step.
	asset="airport-$(uname -s | tr '[:upper:]' '[:lower:]')-$(uname -m)"
	url="https://github.com/btimothy-har/airport/releases/download/airport-v$version"
	work=$(mktemp -d)
	trap 'rm -rf "$work"' EXIT
	trap 'exit 1' HUP INT TERM

	echo "Downloading the airport ${version}…"
	for file in "$asset.gz" "$asset.gz.sha256"; do
		curl -fsSL --connect-timeout 30 --speed-limit 1 --speed-time 60 -o "$work/$file" "$url/$file" || fail "could not download $url/$file: is there a release $version with a program for this machine?"
	done
	(cd "$work" && shasum -a 256 -c "$asset.gz.sha256") >/dev/null 2>&1 || fail "the download of $version does not match its checksum"
	gunzip "$work/$asset.gz"
	chmod 755 "$work/$asset"

	"$work/$asset" install "$home"
	# The install's version file is `<version> <commit>`, read by readBuild in core/host/build.ts.
	installed=$(cut -d ' ' -f 1 "$home/airport/version" 2>/dev/null) || installed=
	[ "$installed" = "$version" ] || fail "the release $version installed itself as ${installed:-no version}"
}

fail() {
	echo "airport install: $*" >&2
	exit 1
}

main "$@"
