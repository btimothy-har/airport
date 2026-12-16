// Pins program/install/scripts/VERSION (one semver line, the released version) and release.sh: its refusal of a version VERSION does not
// hold, what it builds and uploads for a release, and which releases it makes the latest. make, the container, git and gh are stubs.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "..", "install", "scripts");

const SEMVER = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$/;
const ASSET = "airport-darwin-arm64.gz";
const INSTALL_SH = path.join(SOURCE_DIR, "install.sh");
const LIST = 'release list --limit 1000 --json tagName,isLatest --jq .[] | "\\(.tagName) \\(.isLatest)"';

let dir: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-release-"));
	fs.mkdirSync(path.join(dir, "airport"));
	fs.mkdirSync(path.join(dir, "bin"));
	fs.mkdirSync(path.join(dir, "uploaded"));
	fs.copyFileSync(path.join(SOURCE_DIR, "release.sh"), path.join(dir, "airport", "release.sh"));
	fs.copyFileSync(INSTALL_SH, path.join(dir, "airport", "install.sh"));
	stub("make", "echo image-id");
	stub("git", "echo 0123456789abcdef");
	// The program the container builds, written where the script mounted its folder.
	stub("container", `for arg; do case $arg in *:/dist) out=\${arg%:/dist} ;; esac; done\nprintf program >"$out/airport-darwin-arm64"`);
	// `release list` answers `<tag> <is latest>` for the release marked latest (FIXTURE_LATEST; none when empty, an HTTP error for "error") and a draft of FIXTURE_EXISTING;
	// `release create` keeps the files it is given, and fails as an upload does when FIXTURE_UPLOAD_FAILS is set; `release edit` publishes.
	stub(
		"gh",
		`echo "$*" >>"${dir}/gh.log"\ncase "$1 $2" in\n"release list") case "$FIXTURE_LATEST" in\nerror) echo "HTTP 500" >&2; exit 1 ;;\n"") ;;\n*) echo "$FIXTURE_LATEST true" ;;\nesac; [ -z "$FIXTURE_EXISTING" ] || echo "$FIXTURE_EXISTING false" ;;\n"release create") for arg; do [ -f "$arg" ] && cp "$arg" "${dir}/uploaded/" || true; done; [ -z "$FIXTURE_UPLOAD_FAILS" ] || { echo "HTTP 502" >&2; exit 1; } ;;\n"release edit") ;;\n*) exit 99 ;;\nesac`,
	);
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

function stub(name: string, body: string): void {
	fs.writeFileSync(path.join(dir, "bin", name), `#!/bin/sh\nprintf '%s\\n' "$@" >>"${dir}/${name}.argv"\n${body}\n`, { mode: 0o755 });
}

function release(version: string, held: string | undefined, latest = "", extra: { uploadFails?: boolean; existing?: string } = {}) {
	fs.rmSync(path.join(dir, "airport", "VERSION"), { force: true });
	if (held !== undefined) fs.writeFileSync(path.join(dir, "airport", "VERSION"), held);
	const proc = Bun.spawnSync(["sh", path.join(dir, "airport", "release.sh"), version], {
		cwd: dir,
		env: { PATH: `${path.join(dir, "bin")}:${process.env.PATH ?? ""}`, CONTAINER: "container", FIXTURE_LATEST: latest, FIXTURE_UPLOAD_FAILS: extra.uploadFails ? "yes" : "", FIXTURE_EXISTING: extra.existing ?? "", TMPDIR: dir },
	});
	const read = (name: string): string[] => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf8").trimEnd().split("\n") : []);
	// The uploaded files sit in the script's own temp folder: only their names stay.
	const gh = read("gh.log").map(line => line.replaceAll(`${dir}/`, "").replace(/\S+\//g, ""));
	return { code: proc.exitCode, stderr: proc.stderr.toString(), gh, built: read("container.argv").length > 0 };
}

describe("program/install/scripts/release.sh", () => {
	test("refuses a version that program/install/scripts/VERSION does not hold, before it builds anything or calls gh", () => {
		const refusal = (held: string, version: string): string =>
			`release.sh: program/install/scripts/VERSION at this commit holds ${held}, not ${version}: a release is published on the commit of its version pull request\n`;
		for (const [version, held, stderr] of [
			["0.1.1", "0.1.0\n", refusal("0.1.0", "0.1.1")],
			["0.1.1", undefined, refusal("nothing", "0.1.1")],
			["v0.1.1", "0.1.1\n", "release.sh: not a version: v0.1.1\n"],
		] as const) {
			expect(release(version, held)).toEqual({ code: 1, stderr, gh: [], built: false });
		}
	});

	test("uploads the program gzipped, its checksum and install.sh with the release's version, in one release at the tag", () => {
		const ran = release("0.2.0", "0.2.0\n");
		expect(ran.code).toBe(0);
		expect(ran.gh.slice(-2)).toEqual([
			"release create airport-v0.2.0 airport-darwin-arm64.gz airport-darwin-arm64.gz.sha256 install.sh --draft --verify-tag --title Airport 0.2.0 --generate-notes",
			"release edit airport-v0.2.0 --draft=false --latest",
		]);
		expect(fs.readdirSync(path.join(dir, "uploaded")).sort()).toEqual([ASSET, `${ASSET}.sha256`, "install.sh"]);
		const uploaded = (name: string): Buffer => fs.readFileSync(path.join(dir, "uploaded", name));
		expect(Buffer.from(Bun.gunzipSync(new Uint8Array(uploaded(ASSET)))).toString()).toBe("program");
		expect(uploaded(`${ASSET}.sha256`).toString()).toBe(`${new Bun.CryptoHasher("sha256").update(uploaded(ASSET)).digest("hex")}  ${ASSET}\n`);
		expect(uploaded("install.sh").toString()).toBe(fs.readFileSync(INSTALL_SH, "utf8").replace(/^version=.*$/m, "version=0.2.0"));
	});

	test("publishes nothing when an upload fails: the release stays a draft", () => {
		const ran = release("0.2.0", "0.2.0\n", "", { uploadFails: true });
		expect(ran.code).toBe(1);
		expect(ran.gh.filter(line => line.startsWith("release edit"))).toEqual([]);
	});

	test("builds and publishes nothing when it cannot read the releases", () => {
		const ran = release("0.2.0", "0.2.0\n", "error");
		expect(ran).toEqual({ code: 1, stderr: "release.sh: could not read the releases: HTTP 500\n", gh: [LIST], built: false });
	});

	test("builds and publishes nothing when the tag has a release or a leftover draft already", () => {
		const ran = release("0.2.0", "0.2.0\n", "airport-v0.1.0", { existing: "airport-v0.2.0" });
		expect(ran.code).toBe(1);
		expect(ran.stderr).toStartWith("release.sh: airport-v0.2.0 has a release or a draft already");
		expect([ran.gh, ran.built]).toEqual([[LIST], false]);
	});

	test.each([
		["the first release", "0.2.0", "", "--latest"],
		["a newer version than the latest release", "0.2.0", "airport-v0.1.0", "--latest"],
		["a version that is higher as a number, not as text", "0.10.0", "airport-v0.9.0", "--latest"],
		["a late patch for an older line", "0.1.5", "airport-v0.2.0", "--latest=false"],
		["a pre-release", "0.3.0-rc.1", "airport-v0.2.0", "--prerelease"],
	])("%s (%s, the latest being %j) is made with %s", (_case, version, latest, flag) => {
		const ran = release(version, `${version}\n`, latest);
		expect(ran.code).toBe(0);
		expect(ran.gh.at(-1)?.split(" ").at(-1)).toBe(flag);
	});
});

describe("program/install/scripts/VERSION", () => {
	test("is one line holding a version release.sh accepts", () => {
		const text = fs.readFileSync(path.join(SOURCE_DIR, "VERSION"), "utf8");
		expect(text.endsWith("\n") && !text.slice(0, -1).includes("\n")).toBe(true);
		expect(text.trimEnd()).toMatch(SEMVER);
	});
});
