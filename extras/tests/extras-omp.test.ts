/**
 * What the installed omp does with the files the Rust install lays into its agent folder: a plain session, not a controller or a flight.
 * The capture extension exits before the first provider request, so no model runs. Runs under `make server-check` / CI `rust` with the built Rust `airport` binary and pinned `omp`.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RUST_CLI_BIN_ENV } from "../../testing/cli-spec.ts";

const ROOT = path.resolve(import.meta.dir, "..", "..");
const RUST_BIN = path.resolve(process.env[RUST_CLI_BIN_ENV]?.trim() || path.join(ROOT, "target", "debug", "airport"));
const ENV_ALLOWLIST: Record<string, true> = { PATH: true, TERM: true, LANG: true, LC_ALL: true, TMPDIR: true, SHELL: true };
const CAPTURE_EXTENSION = `
import * as fs from "node:fs";
export default function (pi) {
	pi.on("before_provider_request", event => {
		fs.writeFileSync(process.env.CAPTURE_OUT, JSON.stringify(event.payload));
		process.exit(0);
	});
}
`;

let scratch: string;
let agent: string;
let cfgDir: string;

function cleanHostEnv(): Record<string, string> {
	return Object.fromEntries(
		Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && (ENV_ALLOWLIST[entry[0]] === true || entry[0].startsWith("GIT_"))),
	);
}

beforeAll(() => {
	scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "extras-omp-")));
	agent = path.join(scratch, "agent");
	cfgDir = path.join(scratch, "cfg");
	const herdr = path.join(scratch, "herdr");
	const state = path.join(scratch, "state");
	const srvHome = path.join(scratch, "srv");
	const stubBin = path.join(scratch, "stub-bin");
	const checkout = path.join(scratch, "checkout");
	const fakeServer = path.join(scratch, "fake-server");
	for (const d of [agent, cfgDir, path.join(herdr, "layouts"), stubBin, path.join(checkout, "target", "debug")]) fs.mkdirSync(d, { recursive: true });
	for (const folder of ["herdr-views", "client", "core", "omp-session", "prompts", "extras"]) {
		fs.cpSync(path.join(ROOT, folder), path.join(checkout, folder), {
			recursive: true,
			filter: p => {
				const base = path.basename(p);
				return base !== "tests" && base !== "node_modules" && !base.endsWith(".test.ts");
			},
		});
	}
	fs.mkdirSync(path.join(checkout, "prompts", "templates"), { recursive: true });
	fs.writeFileSync(path.join(checkout, "prompts", "templates", "FLIGHT_TEMPLATE.md"), "# Flight template fixture\n");
	const checkoutBin = path.join(checkout, "target", "debug", "airport");
	fs.copyFileSync(RUST_BIN, checkoutBin);
	fs.chmodSync(checkoutBin, 0o755);
	fs.writeFileSync(fakeServer, "#!/bin/sh\necho fake-server\n", { mode: 0o755 });
	fs.writeFileSync(path.join(herdr, "layouts", "main.json"), JSON.stringify({ id: "root", type: "row", children: [{ id: "work", type: "column", children: [] }] }));
	fs.writeFileSync(
		path.join(stubBin, "herdr-app"),
		[
			"#!/bin/sh",
			'case "$1:$2" in',
			'  status:) echo \'{"layout":"main","space":null,"tab":null}\' ;;',
			'  do:layout.clone) cp "$HERDR_APP_HOME/layouts/main.json" "$HERDR_APP_HOME/layouts/airport.json"; echo \'{"ok":true}\' ;;',
			'  do:layout.switch) echo \'{"ok":true}\' ;;',
			'  *) echo "unexpected herdr-app $*" >&2; exit 2 ;;',
			"esac",
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	fs.writeFileSync(path.join(stubBin, "hc"), '#!/bin/sh\necho \'{"terminals":[]}\'\n', { mode: 0o755 });
	const installed = Bun.spawnSync([checkoutBin, "install", herdr, "--server", fakeServer], {
		cwd: scratch,
		env: { ...cleanHostEnv(), PATH: `${stubBin}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: scratch, XDG_CONFIG_HOME: cfgDir, AIRPORT_HOME: state, AIRPORT_SERVER_HOME: srvHome, PI_CODING_AGENT_DIR: agent, PI_CONFIG_DIR: cfgDir },
	});
	if (installed.exitCode !== 0) throw new Error(`airport install failed (${installed.exitCode}): ${installed.stderr.toString()}`);
	fs.writeFileSync(path.join(scratch, "capture.ts"), CAPTURE_EXTENSION);
});
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** The first provider request of a plain omp session started in an empty folder with `agent` as its agent folder. */
function firstRequest(prompt: string): string {
	const omp = Bun.which("omp");
	if (!omp) throw new Error("`omp` not found on PATH");
	const out = path.join(scratch, "payload.json");
	fs.rmSync(out, { force: true });
	const proc = Bun.spawnSync([omp, "-p", "--no-session", "--no-title", "-e", path.join(scratch, "capture.ts"), prompt], { cwd: scratch, env: { ...cleanHostEnv(), HOME: scratch, PI_CODING_AGENT_DIR: agent, PI_CONFIG_DIR: cfgDir, ANTHROPIC_API_KEY: "test-key", CAPTURE_OUT: out } });
	if (proc.exitCode !== 0) throw new Error(`omp exited ${proc.exitCode}: ${proc.stderr.toString()}`);
	return fs.readFileSync(out, "utf8");
}
test("/pr runs the laid command with the words after it where $ARGUMENTS stands", () => {
	const command = fs.readFileSync(path.join(ROOT, "extras", "engineering", "commands", "pr.md"), "utf8").replace(/^---\n[\s\S]*?\n---\n/, "");
	const expected = command.trim().replace("$ARGUMENTS", "some words");
	const request = firstRequest("/pr some words");
	expect(request).toContain(JSON.stringify(expected).slice(1, -1));
	expect(request).not.toContain("$ARGUMENTS");
	expect(request).not.toContain("{{ARGS}}");
}, 60_000);

test("a plain session lists the laid skills and the laid agent, and omp's rule engine lists every laid rule", () => {
	const request = firstRequest("hi");
	for (const skill of ["pull-request", "browser-checks"]) expect(request).toContain(`${skill}: `);
	expect(request).toMatch(/`data-model-specialist`(?: \(configured models: [^)\n]*\))? \(read-only, no edits\)/);
	const listed = Bun.spawnSync([Bun.which("omp")!, "ttsr", "list", "--json"], { cwd: scratch, env: { ...process.env, PI_CODING_AGENT_DIR: agent } });
	const names = (JSON.parse(listed.stdout.toString()) as { name: string }[]).map(rule => rule.name).sort();
	const laid = fs.readdirSync(path.join(ROOT, "extras", "code-standards", "rules")).map(file => file.replace(/\.md$/, "")).sort();
	// omp's own rules are listed beside them.
	expect(names).toEqual(expect.arrayContaining(laid));
}, 60_000);

test("the roster names only roles omp resolves with no config.yml", async () => {
	const pkg = path.dirname(path.dirname(fs.realpathSync(Bun.which("omp")!)));
	const { resolveConfiguredModelPatterns } = (await import(path.join(pkg, "src/config/model-resolver.ts"))) as {
		resolveConfiguredModelPatterns: (pattern: string, settings: { getModelRole: (role: string) => string | undefined }) => string[];
	};
	const roster = Bun.YAML.parse(fs.readFileSync(path.join(ROOT, "extras", "watchdog", "WATCHDOG.yml"), "utf8")) as { advisors: { model: string }[] };
	// An unassigned custom role comes back as itself, which omp then reads as a literal model id.
	const unresolved = roster.advisors.map(advisor => advisor.model).filter(model => resolveConfiguredModelPatterns(model, { getModelRole: () => undefined }).includes(model));
	expect(unresolved).toEqual([]);
});
