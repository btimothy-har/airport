/**
 * Compatibility check against the installed omp: a headless run loading this
 * package via `--plugin-dir` must list every agent in the task tool as
 * read-only. omp skips an agent file whose frontmatter fails to parse with only
 * a warning, so this is where an omp upgrade breaking an agent shows up. The
 * capture extension exits before the first provider request, so no model runs.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "subagents");

const AGENTS_DIR = path.join(SOURCE_DIR, "agents");

const CAPTURE_EXTENSION = `
import * as fs from "node:fs";
export default function (pi) {
	pi.on("before_provider_request", event => {
		fs.writeFileSync(process.env.CAPTURE_OUT, JSON.stringify(event.payload));
		process.exit(0);
	});
}
`;

function captureFirstRequest(): string {
	const omp = Bun.which("omp");
	if (!omp) throw new Error("`omp` not found on PATH");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-test-"));
	try {
		const capture = path.join(dir, "capture.ts");
		const out = path.join(dir, "payload.json");
		fs.writeFileSync(capture, CAPTURE_EXTENSION);
		const proc = Bun.spawnSync(
			[omp, "-p", "--no-session", "--no-title", "--plugin-dir", SOURCE_DIR, "-e", capture, "hi"],
			{ cwd: dir, env: { ...process.env, CAPTURE_OUT: out } },
		);
		if (proc.exitCode !== 0) throw new Error(`omp exited ${proc.exitCode}: ${proc.stderr.toString()}`);
		return fs.readFileSync(out, "utf8");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

test("installed omp discovers every agent as read-only", () => {
	const payload = JSON.parse(captureFirstRequest()) as { tools?: { name: string; description?: string }[] };
	const taskDescription = payload.tools?.find(tool => tool.name.replace(/^_/, "") === "task")?.description ?? "";
	const agents = fs.readdirSync(AGENTS_DIR).filter(f => f.endsWith(".md")).map(f => f.slice(0, -3));
	expect(agents.length).toBeGreaterThan(0);
	for (const agent of agents) {
		expect(taskDescription).toMatch(new RegExp(`^- \`${agent}\`(?: \\(configured models: [^)\\n]*\\))? \\(read-only, no edits\\)`, "m"));
	}
}, 60_000);
