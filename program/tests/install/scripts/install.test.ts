// Pins install.sh: it downloads a release's program and checksum with curl, checks them, runs the program's install and checks the
// version it installed. curl is a stub that serves the fixture files; the program it serves is a shell script that stands in for the
// install.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "..", "install", "scripts");

const SCRIPT = path.join(SOURCE_DIR, "install.sh");
const uname = (flag: string): string => Bun.spawnSync(["uname", flag]).stdout.toString().trim().toLowerCase();
const ASSET = `airport-${uname("-s")}-${uname("-m")}`;
const BASE = "https://github.com/btimothy-har/airport/releases/download/airport-v1.2.3";

let dir: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-install-test-"));
	for (const folder of ["bin", "tmp", "home"]) fs.mkdirSync(path.join(dir, folder));
	// What release.sh does to the file it uploads.
	fs.writeFileSync(path.join(dir, "install.sh"), fs.readFileSync(SCRIPT, "utf8").replace(/^version=.*$/m, "version=1.2.3"));
	// A curl that answers each file from the fixtures, or as `curl -f` does for a file that is not there.
	stub(
		"curl",
		`for last; do :; done
while [ $# -gt 0 ]; do case $1 in -o) out=$2 ;; esac; shift; done
src="${dir}/release/\${last##*/}"
[ -f "$src" ] || exit 22
cp "$src" "$out"`,
	);
	// gh and anything else of a user's must never run: a call to either shows in the log.
	stub("gh", "exit 99");
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

function stub(name: string, body: string): void {
	fs.writeFileSync(path.join(dir, "bin", name), `#!/bin/sh\nprintf '%s\\n' "$@" >>"${dir}/${name}.argv"\n${body}\n`, { mode: 0o755 });
}

/** The release's files: the program (a script that writes `stamp` as the installed version) and its checksum, of that program unless `sum` says otherwise. */
function release(options: { stamp?: string; code?: number; sum?: string } = {}): void {
	const program = `#!/bin/sh\nprintf '%s\\n' "$@" >"${dir}/install.argv"\nprintf '%s abc1234\\n' ${options.stamp ?? "1.2.3"} >"$2/airport/version"\nexit ${options.code ?? 0}\n`;
	const gz = Bun.gzipSync(program);
	const sum = options.sum ?? new Bun.CryptoHasher("sha256").update(gz).digest("hex");
	fs.mkdirSync(path.join(dir, "release"), { recursive: true });
	fs.writeFileSync(path.join(dir, "release", `${ASSET}.gz`), gz);
	fs.writeFileSync(path.join(dir, "release", `${ASSET}.gz.sha256`), `${sum}  ${ASSET}.gz\n`);
	fs.mkdirSync(path.join(dir, "home", "airport"), { recursive: true });
}

/** Runs the script from a file, or, with `stdin`, as `curl … | sh -s -- <args>` does: the script comes in on standard input. */
function run(args: string[] = [path.join(dir, "home")], script = "install.sh", stdin?: string) {
	const proc = Bun.spawnSync(stdin === undefined ? ["sh", path.join(dir, script), ...args] : ["sh", "-s", "--", ...args], {
		cwd: dir,
		stdin: stdin === undefined ? undefined : Buffer.from(stdin),
		env: { PATH: `${path.join(dir, "bin")}:${process.env.PATH ?? ""}`, HOME: path.join(dir, "home"), TMPDIR: path.join(dir, "tmp") },
	});
	const read = (name: string): string[] => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf8").trimEnd().split("\n") : []);
	return { code: proc.exitCode, stderr: proc.stderr.toString(), curl: read("curl.argv").filter(arg => arg.startsWith("https:")), install: read("install.argv"), gh: read("gh.argv"), left: fs.readdirSync(path.join(dir, "tmp")) };
}

describe("install.sh", () => {
	test("downloads the stamped release's program and checksum, runs its install with the home, and leaves no temp folder", () => {
		release();
		const ran = run([path.join(dir, "home")]);
		expect(ran).toEqual({
			code: 0,
			stderr: "",
			curl: [`${BASE}/${ASSET}.gz`, `${BASE}/${ASSET}.gz.sha256`],
			install: ["install", path.join(dir, "home")],
			gh: [],
			left: [],
		});
	});

	test("refuses an argument after the home, before it downloads anything", () => {
		release();
		const ran = run([path.join(dir, "home"), "--force"]);
		expect(ran).toEqual({ code: 1, stderr: "airport install: usage: install.sh [<herdr home>]\n", curl: [], install: [], gh: [], left: [] });
	});

	test.each([
		["a download that does not match its checksum", { sum: "0".repeat(64) }, 1, "the download of 1.2.3 does not match its checksum", false],
		["an install that leaves another version than the one asked for", { stamp: "1.2.2" }, 1, "the release 1.2.3 installed itself as 1.2.2", true],
		["an install that fails", { code: 3 }, 3, undefined, true],
	])("%s ends with its exit code and no temp folder", (_case, fixture, code, message, installs) => {
		release(fixture);
		const ran = run();
		expect(ran.code).toBe(code);
		if (message) expect(ran.stderr).toBe(`airport install: ${message}\n`);
		expect(ran.install.length > 0).toBe(installs);
		expect(ran.left).toEqual([]);
	});

	test("piped to sh with no home, as the README's line does, installs into ~/.config/herdr-app", () => {
		release();
		const home = path.join(dir, "home", ".config", "herdr-app");
		fs.mkdirSync(path.join(home, "airport"), { recursive: true });
		const ran = run([], "install.sh", fs.readFileSync(path.join(dir, "install.sh"), "utf8"));
		expect([ran.code, ran.install]).toEqual([0, ["install", home]]);
	});

	test("piped to sh and cut short, runs nothing", () => {
		release();
		const cut = fs.readFileSync(path.join(dir, "install.sh"), "utf8").replace(/^main "\$@"\n$/m, "");
		const ran = run([], "install.sh", cut);
		expect([ran.code, ran.curl, ran.install]).toEqual([0, [], []]);
	});

	test("a release with no program for this machine is refused with the file it looked for, and no temp folder is left", () => {
		const ran = run();
		expect(ran.code).toBe(1);
		expect(ran.stderr).toBe(`airport install: could not download ${BASE}/${ASSET}.gz: is there a release 1.2.3 with a program for this machine?\n`);
		expect(ran.install).toEqual([]);
		expect(ran.left).toEqual([]);
	});

	test("a copy that names no version (the file in a checkout) downloads nothing", () => {
		const ran = run([path.join(dir, "home")], path.relative(dir, SCRIPT));
		expect(ran.code).toBe(1);
		expect(ran.stderr).toBe("airport install: this install.sh is not from a release (it names no version): use the one attached to a release\n");
		expect(ran.curl).toEqual([]);
	});
});
