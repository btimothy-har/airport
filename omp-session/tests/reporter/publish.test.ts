import { describe, expect, test } from "bun:test";
import { type Known, scrub, secretIn } from "../../reporter/publish.ts";
import { LOG_KINDS } from "../../../core/store/tickets/entries.ts";

const PATHS: Known = [
	["<airport>", ["/Users/alice example/.config/herdr-app/airport"]],
	["<state>", ["/Users/alice example/.local/state/airport"]],
	["<path>", ["/Users/alice example", "/r"]],
];
const NAMES: Known = [
	["<session>", ["01JXSESSIONA", "01JXSESSIONB"]],
	["<user>", ["alice", "Alice Example"]],
	["<host>", ["alice-mbp", "git.example.invalid"]],
	["<tower>", ["Example Billing"]],
	["<repository>", ["example-api", "example-billing", "r", "airport"]],
	["<organisation>", ["examplecorp"]],
	["<flight>", ["docs", "invoicing", "status"]],
	["<title>", ["Migrate invoicing to the new ledger"]],
];
const clean = (text: string): string => scrub(text, PATHS, NAMES);
const OTHER_REPO = "examplecorp/example-api";
// Secret shapes are joined at run time, so no file holds one whole.
const parts = (...pieces: string[]): string => pieces.join("");

describe("scrub", () => {
	test("a known path goes whole, with what lies under it, longest first; the airport's install and state folders keep their tails", () => {
		expect(clean("see /Users/alice example/work/example-api/x.ts here")).toBe("see <path> here");
		expect(clean("ran /Users/alice example/.config/herdr-app/airport/herdr/cli.ts")).toBe("ran <airport>/herdr/cli.ts");
		expect(clean("store /Users/alice example/.local/state/airport/spaces/sp1/store.json")).toBe("store <state>/spaces/sp1/store.json");
		// `/r` is a known path, but only whole: `/run/x` is another path, which goes by the generic rule.
		expect(clean("in /r, not /run/x")).toBe("in <path>, not <path>");
	});

	test("any other absolute or home path goes; a relative one goes unless it is under the airport's folders or names the report repository", () => {
		expect(clean("at /opt/example/bin/tool and ~/work/thing and ~/x")).toBe("at <path> and <path> and <path>");
		expect(clean("read program/install/extras.ts, omp-session/shared/extension.ts, core/store/store.ts and airport/AGENTS.md")).toBe("read program/install/extras.ts, omp-session/shared/extension.ts, core/store/store.ts and airport/AGENTS.md");
		expect(clean("also herdr-views/a.ts, prompts/b.md, extras/c, testing/d.ts and ci/e")).toBe("also herdr-views/a.ts, prompts/b.md, extras/c, testing/d.ts and ci/e");
		// The folders the airport had before its layout changed, and any other, are not its own.
		expect(clean("read herdr/ops.ts, omp/extension.ts and src/a/b.ts")).toBe("read <path>, <path> and <path>");
		expect(clean("services/payments/export.py on feat/sso-login, from ../other/x")).toBe("<path> on <path>, from <path>");
		expect(clean("then airport/../../secret/x and omp/../x")).toBe("then <path> and <path>");
		expect(clean("gh issue list --repo btimothy-har/airport")).toBe("gh issue list --repo btimothy-har/airport");
		expect(clean(`gh issue list --repo ${OTHER_REPO}`)).toBe("gh issue list --repo <path>");
		// One segment after a slash stays: omp's `/new` is a command, not a path.
		expect(clean("after /new the count starts again")).toBe("after /new the count starts again");
		// A redirect's target, a path that starts with two slashes and a relative path in any script go too; a URL's own `//` stays with it.
		expect(clean("ran 2>/opt/example/x/err.log")).toBe("ran 2><path>");
		expect(clean("share //fileserver/example/x")).toBe("share <path>");
		expect(clean("remote git.example.invalid:/srv/example/ledger.git failed; error:/opt/example/logs/err.log")).toBe("remote <host>:<path> failed; error:<path>");
		expect(clean("in Clients/Société/plan")).toBe("in <path>");
	});

	test("every URL but the report repository's goes, credentials and all, and every email goes", () => {
		expect(clean("see https://github.com/btimothy-har/airport/issues/12")).toBe("see https://github.com/btimothy-har/airport/issues/12");
		expect(clean(`see https://github.com/${OTHER_REPO}/issues/12`)).toBe("see <url>");
		expect(clean("pr https://github.com/examplecorp/example-api/pull/9 and https://alice:pw@git.example.invalid/x/y")).toBe("pr <url> and <url>");
		expect(clean("mail alice@example.test")).toBe("mail <email>");
	});

	test("a known name goes as a whole word in any case, longest first, also inside an hc terminal name; short names and the airport's words stay", () => {
		expect(clean("Alice Example on ALICE-MBP in Example Billing")).toBe("<user> on <host> in <tower>");
		// `-` is a boundary, so a label inside a terminal name is found; `example-api` is not cut by a shorter name.
		expect(clean("terminal example-billing-invoicing and example-api")).toBe("terminal <repository>-<flight> and <repository>");
		expect(clean("the docs flight; documents stay")).toBe("the <flight> flight; documents stay");
		// `r` is too short, `status` and `airport` are the airport's own words.
		expect(clean("flight status showed r in airport")).toBe("flight status showed r in airport");
		expect(clean("Migrate invoicing to the new ledger")).toBe("<title>");
	});

	test("the words of the ticket tool and the log's entries stay even when a flight or a title is named by one", () => {
		const words = [..."after label labels colour updates message messages".split(" "), ...LOG_KINDS.flatMap(kind => kind.split(" "))];
		const named: Known = [["<flight>", words], ["<title>", words.map(word => word.toUpperCase())]];
		const text = `ticket ${words.join(" ")} done`;
		expect(scrub(text, [], named)).toBe(text);
	});

	test("realistic airport output loses every name the program knows", () => {
		const status = [
			"- invoicing [live] Migrate invoicing to the new ledger",
			"  terminal t5 (working), worktree /Users/alice example/.omp/wt/wt-20260101-1, omp session 01JXSESSIONB",
			"hc: name example-billing-invoicing is taken",
			"fatal: 'feat/ledger' is already checked out at '/Users/alice example/src/example-billing'",
			"remote: git@git.example.invalid:examplecorp/example-api.git, author alice@example.test",
		].join("\n");
		expect(clean(status)).toBe(
			[
				"- <flight> [live] <title>",
				"  terminal t5 (working), worktree <path>, omp session <session>",
				"hc: name <repository>-<flight> is taken",
				"fatal: '<path>' is already checked out at '<path>'",
				"remote: <email>:<path>, author <email>",
			].join("\n"),
		);
	});

	test("a name that holds a path or a slash stays a name: its placeholder replaces it where it was written, and no `<path>` turns into the name", () => {
		const titles: Known = [["<title>", ["login/logout"]]];
		expect(scrub("Fix login/logout in /opt/x/y", [], titles)).toBe("Fix <title> in <path>");
		const whole: Known = [["<title>", ["Fix login/logout flow"]]];
		expect(scrub('The ticket "Fix login/logout flow" is open; see /opt/x/y', [], whole)).toBe('The ticket "<title>" is open; see <path>');
	});
});

describe("secretIn", () => {
	test("a key block, a token, URL credentials, a secret-named value, a setting of the environment and a long mixed key run count", () => {
		const shapes = [
			parts("-----BEGIN OPENSSH", " PRIVATE KEY-----"),
			`token ${parts("gh", "p_")}${"a1B2".repeat(9)}`,
			`key ${parts("sk", "-ant-")}${"x".repeat(30)}`,
			parts("AKI", "AABCDEFGHIJKLMNOP"),
			// Each prefix on its own, in a shape the long-key rule does not catch.
			`${parts("glp", "at-")}${"a".repeat(20)}`,
			parts("xox", "b-1234567890-0987654321"),
			`${parts("AI", "za")}${"a".repeat(35)}`,
			`${parts("github_", "pat_")}${"a".repeat(22)}`,
			`${parts("gh", "p_")}${"a".repeat(22)}`,
			parts("ey", "JhbGciOiJIUzI1NiJ9.", "ey", "JzdWIiOiIxMjM0NTY3ODkwIn0.sig"),
			"clone https://alice:pw@git.example/x",
			"api_key = abc",
			"Password: hunter2",
			"PATH=/usr/bin:/bin",
			"  export GITHUB_TOKEN=x",
			"export FOO=bar",
			"$ EXAMPLE_TENANT=example airport tick",
			"Authorization: Bearer abcdef123456",
			`blob ${"Ab1".repeat(12)}`,
		];
		for (const text of shapes) expect([text, secretIn(text)]).toEqual([text, true]);
	});

	test("the airport's own settings, flags, a git hash, a ULID, a long path and plain prose do not count", () => {
		const kept = [
			"AIRPORT_ROLE=flight HC_TERMINAL_ID=t7",
			"HC_TERMINAL_ID=t7",
			"HERDR_APP_HOME=/x",
			"gh issue create --title=x --body-file -",
			`commit ${"3f2a9c".repeat(7)}`,
			"session 01JXZ5Q9H8M2N4P6R8T0V2W4Y6",
			"/Users/AliceExample/Projects2024/SomethingLong/AnotherFolder9/x.ts",
			"the token of the session was refused",
		];
		for (const text of kept) expect([text, secretIn(text)]).toEqual([text, false]);
	});
});
