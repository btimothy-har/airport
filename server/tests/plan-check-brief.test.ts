import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { cleanHostEnv } from "../../testing/server.ts";
import { runGit } from "./machine-start-flight-fixture.ts";
import { api, cleanupWiringTests, type EndRes, type Plan, setupFlight, type StartRes } from "./plan-wiring-fixture.ts";

afterEach(cleanupWiringTests);

const onePlan = (flight_id: string) => ({
	flight_id, base: "main", objectives: ["Ship"], tickets: [],
	steps: [{ id: "a", kind: "build", goal: "A", criteria: ["ok"] }, { id: "b", kind: "build", goal: "B", criteria: ["ok"] }],
});
// A person's own git settings stay out: a file monitor's daemon would hold these pipes open.
const env = cleanHostEnv({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });

describe("what a check is given", () => {
	test("the checker's nested checkout reproduces the pilot's files, committed or not, without touching the pilot's index", async () => {
		const expectedLatin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
		const expectedImage = Buffer.from([0, 1, 2, 255, 0]);
		const expectedRun = "echo hi  \n";
		let brief = "";
		let checkerCwd = "";
		let checkerTree = "";
		let copiedEarlier = "";
		let copiedLatin: Buffer = Buffer.alloc(0);
		let copiedImage: Buffer = Buffer.alloc(0);
		let copiedRun = "";
		let copiedRunMode = 0;

		const ctx = await setupFlight(({ resultFile, cwd, finish }) => {
			brief = fs.readFileSync(path.join(path.dirname(resultFile), "prompt.txt"), "utf8");
			checkerCwd = fs.realpathSync(cwd);
			copiedEarlier = fs.readFileSync(path.join(cwd, "earlier.txt"), "utf8");
			copiedLatin = fs.readFileSync(path.join(cwd, "latin.txt"));
			copiedImage = fs.readFileSync(path.join(cwd, "image.bin"));
			copiedRun = fs.readFileSync(path.join(cwd, "run.sh"), "utf8");
			copiedRunMode = fs.statSync(path.join(cwd, "run.sh")).mode;
			const add = Bun.spawnSync(["git", "-c", "core.fsmonitor=false", "add", "-A"], { cwd, env });
			expect(add.exitCode).toBe(0);
			const tree = Bun.spawnSync(["git", "-c", "core.fsmonitor=false", "write-tree"], { cwd, env });
			expect(tree.exitCode).toBe(0);
			checkerTree = tree.stdout.toString().trim();
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [] }));
			finish(0);
		});

		const file = (name: string) => path.join(ctx.wt, name);
		fs.writeFileSync(file("earlier.txt"), "committed before the step\n");
		runGit(ctx.wt, "add", "-A");
		runGit(ctx.wt, "commit", "-qm", "earlier");
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan(ctx.flightId))).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		fs.writeFileSync(file("latin.txt"), expectedLatin);
		fs.writeFileSync(file("image.bin"), expectedImage);
		fs.writeFileSync(file("run.sh"), expectedRun, { mode: 0o755 });

		const indexPath = runGit(ctx.wt, "rev-parse", "--path-format=absolute", "--git-path", "index");
		const pilotIndexBefore = fs.readFileSync(indexPath);
		const pilotHeadBefore = runGit(ctx.wt, "rev-parse", "HEAD");

		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "a" });

		expect(runGit(ctx.wt, "rev-parse", "HEAD")).toBe(pilotHeadBefore);
		expect(fs.readFileSync(indexPath)).toEqual(pilotIndexBefore);

		const checkRoot = path.join(fs.realpathSync(ctx.wt), ".airport-check");
		const rel = path.relative(checkRoot, checkerCwd);
		expect(rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)).toBe(true);
		expect(copiedEarlier).toBe("committed before the step\n");
		expect(copiedLatin).toEqual(expectedLatin);
		expect(copiedImage).toEqual(expectedImage);
		expect(copiedRun).toBe(expectedRun);
		expect(copiedRunMode & 0o111).not.toBe(0);
		expect(brief).not.toContain("mktemp -d");
		expect(brief).not.toContain("scratch copy of the pilot's files");

		runGit(ctx.wt, "add", "-A");
		expect(checkerTree).toBe(runGit(ctx.wt, "write-tree"));
	});

	test("where the check's files lie is shown to the controller and a person, and never to the pilot", async () => {
		let finishChecker!: () => void;
		const ctx = await setupFlight(({ resultFile, finish }) => {
			finishChecker = () => {
				fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [] }));
				finish(0);
			};
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan(ctx.flightId))).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		const end = api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "a" });
		const planOf = async (token: string) => {
			const plan = await api<Plan>(ctx.srv, token, "GET", `/api/v1/plans/by-flight/${ctx.flightId}`);
			expect(plan.status).toBe(200);
			return plan.body;
		};
		let shown = await planOf(ctx.ctrl);
		while (!shown.steps[0]!.check_state?.result_file) {
			await Bun.sleep(15); // polling the live server until its checker is recorded
			shown = await planOf(ctx.ctrl);
		}
		expect(shown.steps[0]!.patch?.file).toContain("plan-checks");
		expect((await planOf(ctx.srv.humanToken)).steps[0]!.patch?.file).toContain("plan-checks");

		const pilots: Plan[] = [await planOf(ctx.pilot)];
		finishChecker();
		pilots.push((await end).body.plan);
		pilots.push((await api<StartRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b/start`, {})).body.plan);
		pilots.push((await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "add", step: { id: "c", kind: "build", goal: "C", criteria: ["ok"] }, reason: "more" },
		})).body);

		for (const seen of pilots) {
			expect(seen.steps[0]!.id).toBe("a");
			expect(JSON.stringify(seen)).not.toContain("plan-checks");
		}
	});
});
