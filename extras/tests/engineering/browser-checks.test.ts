/**
 * Contract checks for the skill plus a compatibility check against the
 * installed omp: a headless run loading this package via `--plugin-dir` must
 * list the skill. The capture extension exits before the first provider
 * request, so no model runs.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cleanHostEnv } from "../../../testing/server.ts";
const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "engineering");

const SKILL = path.join(SOURCE_DIR, "skills", "browser-checks", "SKILL.md");

function readSkill(): { data: Record<string, unknown>; body: string } {
	const match = fs.readFileSync(SKILL, "utf8").match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
	if (!match) throw new Error(`${SKILL}: missing frontmatter`);
	return { data: Bun.YAML.parse(match[1]) as Record<string, unknown>, body: match[2] };
}

test("skill keeps checks in managed Chromium against non-production targets without real side effects", () => {
	const { data, body } = readSkill();
	expect(data.name).toBe("browser-checks");
	const boundaries = body.match(/## Boundaries\n([\s\S]*?)\n## /)![1];
	expect(boundaries).toContain('app: "chromium"');
	expect(boundaries).toContain("A staging, shared, or production URL needs the user's explicit go-ahead naming it");
	expect(boundaries).toContain("Never complete a real payment, send a real email or message, delete real data, or accept terms.");
});

test("skill plans checkable expectations before running and never derives them from the run", () => {
	const { body } = readSkill();
	expect(body).toContain("One action per step, one checkable expectation per step.");
	expect(body).toContain("Expected results come from the spec, the diff, or the existing UI copy, never from running the step first.");
	expect(body).toContain("run it without waiting for approval, unless the user asked to approve it first");
});

test("skill waits on state, reports flakes as flaky, and keeps evidence in session artifacts", () => {
	const { body } = readSkill();
	expect(body).toContain("Never use a fixed sleep.");
	expect(body).toContain("Passes on rerun → `flaky`");
	expect(body).toContain("`local://browser-checks/<run>/plan.md`");
	expect(body).toContain("A clean scan does not mean the page is accessible");
});

const CAPTURE_EXTENSION = `
import * as fs from "node:fs";
export default function (pi) {
	pi.on("before_provider_request", event => {
		fs.writeFileSync(process.env.CAPTURE_OUT, JSON.stringify(event.payload));
		process.exit(0);
	});
}
`;

test("installed omp discovers the skill", () => {
	const omp = Bun.which("omp");
	if (!omp) throw new Error("`omp` not found on PATH");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-checks-test-"));
	try {
		const capture = path.join(dir, "capture.ts");
		const out = path.join(dir, "payload.json");
		fs.writeFileSync(capture, CAPTURE_EXTENSION);
		const proc = Bun.spawnSync(
			[omp, "-p", "--no-session", "--no-title", "--plugin-dir", SOURCE_DIR, "-e", capture, "hi"],
			{ cwd: dir, env: cleanHostEnv({ HOME: dir, PI_CODING_AGENT_DIR: path.join(dir, "agent"), PI_CONFIG_DIR: path.join(dir, "cfg"), ANTHROPIC_API_KEY: "test-key", CAPTURE_OUT: out }) },
		);
		if (proc.exitCode !== 0) throw new Error(`omp exited ${proc.exitCode}: ${proc.stderr.toString()}`);
		expect(fs.readFileSync(out, "utf8")).toContain("browser-checks: Use when asked to check, test, QA, or verify a web frontend");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);
