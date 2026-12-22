/**
 * The controller's start script, a flight's effort and the controller's commands, in an omp of the pinned release.
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { gitSandbox } from "../../../testing/world.ts";
import { partsOf, standInProvider } from "../../../testing/provider.ts";
import { cleanHostEnv } from "../../../testing/server.ts";
import { SPACE, CAPTURE_EXTENSION, type Payload, scratch, ompBinary, removeScratch, controllerArgv } from "../../../testing/extension-rig.ts";
const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "shared");

gitSandbox();
afterAll(removeScratch);

function ompScratch(): { dir: string; agent: string; env: (extra?: Record<string, string>) => Record<string, string> } {
	const dir = scratch();
	const agent = path.join(dir, "agent");
	const cfg = path.join(dir, "cfg");
	fs.mkdirSync(agent);
	fs.mkdirSync(cfg);
	return {
		dir,
		agent,
		env: (extra = {}) => cleanHostEnv({ HOME: dir, PI_CODING_AGENT_DIR: agent, PI_CONFIG_DIR: cfg, ANTHROPIC_API_KEY: "test-key", ...extra }),
	};
}

describe("the controller's start script", () => {
	test("it puts omp on the tower model role when omp's settings name one, and starts omp plainly when they do not", () => {
		// An agent folder of its own: the role is set here, not in the settings of the omp this runs on.
		const { dir, agent, env } = ompScratch();
		const capture = path.join(dir, "capture.ts");
		const out = path.join(dir, "payload.json");
		fs.writeFileSync(capture, CAPTURE_EXTENSION);
		const start = (): { model: string; trace: string } => {
			fs.rmSync(out, { force: true });
			// `sh -x` traces each command the script runs on stderr: that shows whether it named the role.
			const proc = Bun.spawnSync(["sh", "-x", path.join(SOURCE_DIR, "..", "controller", "controller.sh"), "-p", "--no-session", "--no-title", "-e", capture, "hi"], { cwd: dir, env: env({ CAPTURE_OUT: out }) });
			if (proc.exitCode !== 0) throw new Error(`controller.sh exited ${proc.exitCode}: ${proc.stderr.toString()}`);
			const payload: Payload = JSON.parse(fs.readFileSync(out, "utf8"));
			return { model: payload.model, trace: proc.stderr.toString() };
		};

		const plain = start();
		expect(plain.trace).toContain("exec omp -p");
		expect(plain.trace).not.toContain("--model");

		// The test image's one credential is Anthropic's, so the plain start's model is one of that provider's.
		fs.writeFileSync(path.join(agent, "config.yml"), `modelRoles:\n  tower: anthropic/${plain.model}\n`);
		const onRole = start();
		expect(onRole.trace).toContain("exec omp --model=@tower -p");
		expect(onRole.model).toBe(plain.model);
	}, 120_000);

	test("it marks the omp it starts with that omp's own pid, in AIRPORT_PID", () => {
		const { dir, env } = ompScratch();
		const dump = path.join(dir, "dump.ts");
		const out = path.join(dir, "mark.json");
		fs.writeFileSync(dump, `import * as fs from "node:fs";\nexport default (pi) => pi.on("session_start", () => fs.writeFileSync(process.env.DUMP_OUT, JSON.stringify({ pid: process.pid, mark: process.env.AIRPORT_PID })));\n`);
		Bun.spawnSync(["sh", path.join(SOURCE_DIR, "..", "controller", "controller.sh"), "-p", "--no-session", "--no-title", "-e", dump, "hi"], { cwd: dir, env: env({ DUMP_OUT: out }) });
		const started: { pid: number; mark: string } = JSON.parse(fs.readFileSync(out, "utf8"));
		expect(started.mark).toBe(String(started.pid));
	}, 120_000);
});

describe("a flight's effort on the pinned omp", () => {
	test("omp takes --thinking=low and --thinking=high, which a lo or hi flight starts with when no role is set, and sends each as the request's effort", () => {
		// An agent folder of its own, with no roles set, as for a user who has none.
		const { dir, env } = ompScratch();
		const capture = path.join(dir, "capture.ts");
		const out = path.join(dir, "payload.json");
		fs.writeFileSync(capture, CAPTURE_EXTENSION);
		const effort = (level: string): unknown => {
			fs.rmSync(out, { force: true });
			const proc = Bun.spawnSync([ompBinary(), `--thinking=${level}`, "-p", "--no-session", "--no-title", "-e", capture, "hi"], { cwd: dir, env: env({ CAPTURE_OUT: out }) });
			if (proc.exitCode !== 0) throw new Error(`omp --thinking=${level} exited ${proc.exitCode}: ${proc.stderr.toString()}`);
			// The test image's one credential is Anthropic's, whose request carries the thinking level as its effort.
			return JSON.parse(fs.readFileSync(out, "utf8")).output_config?.effort;
		};
		expect([effort("low"), effort("high")]).toEqual(["low", "high"]);
	}, 120_000);
});

describe("the controller's commands in an omp of the pinned release", () => {
	const NAMES = ["away", "offline", "back", "briefing", "reset"];
	/** A command file's text as omp expands it: without its frontmatter, the typed words in place of `$ARGUMENTS`. */
	const expanded = (name: string, words: string): string =>
		fs
			.readFileSync(path.join(SOURCE_DIR, "..", "..", "prompts", "commands", "commands", `${name}.md`), "utf8")
			.replace(/^---\n[\s\S]*?\n---\n/, "")
			.replace("$ARGUMENTS", words)
			.trim();
	/** The text of the first user message omp sent its provider after `line` was typed in a session started with `flags`. */
	const typed = async (flags: string[], line: string): Promise<string> => {
		const { dir, env } = ompScratch();
		const provider = standInProvider(["text"]);
		try {
			const proc = Bun.spawn([ompBinary(), "-p", "--no-session", "--no-title", ...flags, line], { cwd: dir, env: env({ ANTHROPIC_BASE_URL: provider.url }), stdout: "pipe", stderr: "pipe" });
			const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
			if (code !== 0) throw new Error(`omp exited ${code}: ${stderr}`);
			const asked = provider.requests.find(request => request.tools?.length);
			return partsOf(asked?.messages[0]).flatMap(part => (part.type === "text" && part.text ? [part.text] : [])).join("\n").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
		} finally {
			provider.stop();
		}
	};
	const controllerFlags = (): string[] => {
		const home = path.join(scratch(), "home");
		fs.mkdirSync(home);
		return controllerArgv(path.join(SOURCE_DIR, "..", ".."), home, SPACE, false).filter(word => word.startsWith("--plugin-dir="));
	};

	test.each(NAMES.flatMap(name => [[name, "only docs pull requests"], [name, ""]]))("a controller started with its plugin folders takes /tower:%s with the words %j as the user's own message: the command's text with the words in place", async (name, words) => {
		const got = await typed(controllerFlags(), `/tower:${name}${words && ` ${words}`}`);
		// omp drops the blank lines and the trailing space an empty `$ARGUMENTS` leaves, so only the lines are compared.
		const lines = (text: string): string => text.replace(/[ \t]+\n/g, "\n").replace(/\n+/g, "\n");
		expect(lines(got)).toBe(lines(expanded(name, words)));
		expect(got).toContain(words);
		expect(got).not.toContain("$ARGUMENTS");
	}, 120_000);

	test("a flight, which loads the airport's plugin root alone, has none of them: the typed line reaches the model as typed", async () => {
		expect(await typed([`--plugin-dir=${path.join(SOURCE_DIR, "..", "..", "prompts")}`], "/tower:away only docs pull requests")).toBe("/tower:away only docs pull requests");
	}, 120_000);
});
