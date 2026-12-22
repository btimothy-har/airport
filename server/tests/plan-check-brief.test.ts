import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { api, cleanupWiringTests, type EndRes, type Plan, setupFlight, type StartRes } from "./plan-wiring-fixture.ts";

afterEach(cleanupWiringTests);

const onePlan = {
	flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
	steps: [{ id: "a", kind: "build", goal: "A", criteria: ["ok"] }, { id: "b", kind: "build", goal: "B", criteria: ["ok"] }],
};
// A person's own git settings stay out: a file monitor's daemon would hold these pipes open.
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, env }).stdout.toString().trim();

describe("what a check is given", () => {
	test("the brief's scratch copy command reproduces the pilot's files, committed or not", async () => {
		let brief = "";
		const ctx = await setupFlight(({ resultFile, finish }) => {
			brief = fs.readFileSync(path.join(path.dirname(resultFile), "prompt.txt"), "utf8");
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [] }));
			finish(0);
		});
		const file = (name: string) => path.join(ctx.wt, name);
		fs.writeFileSync(file("earlier.txt"), "committed before the step\n");
		git(ctx.wt, "add", "-A");
		git(ctx.wt, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "earlier");
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan)).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		fs.writeFileSync(file("latin.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
		fs.writeFileSync(file("image.bin"), Buffer.from([0, 1, 2, 255, 0]));
		fs.writeFileSync(file("run.sh"), "echo hi  \n", { mode: 0o755 });

		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "a", item_answers: [] });

		const command = /scratch copy of the pilot's files: `(.+)`/.exec(brief)![1]!;
		const made = Bun.spawnSync(["sh", "-c", `${command} && cd "$d" && git add -A && git write-tree && rm -rf "$d"`], { cwd: ctx.wt, env });
		expect(made.stderr.toString()).toBe("");
		git(ctx.wt, "add", "-A");
		expect(made.stdout.toString().trim()).toBe(git(ctx.wt, "write-tree"));
	});

	test("where the check's files lie is shown to the controller and never to the pilot", async () => {
		let finishChecker!: () => void;
		const ctx = await setupFlight(({ resultFile, finish }) => {
			finishChecker = () => {
				fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [] }));
				finish(0);
			};
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan)).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		const end = api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "a", item_answers: [] });
		const planOf = async (token: string) => (await api<Plan>(ctx.srv, token, "GET", "/api/v1/plans/by-flight/owl-1")).body;
		let shown = await planOf(ctx.ctrl);
		while (!shown.steps[0]!.check_state?.result_file) {
			await Bun.sleep(15); // polling the live server until its checker is recorded
			shown = await planOf(ctx.ctrl);
		}
		expect(shown.steps[0]!.patch?.file).toContain("plan-checks");

		const pilots: unknown[] = [await planOf(ctx.pilot)];
		finishChecker();
		pilots.push((await end).body);
		pilots.push((await api<StartRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b/start`, {})).body);
		pilots.push((await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "add", step: { id: "c", kind: "build", goal: "C", criteria: ["ok"] }, reason: "more" },
		})).body);

		for (const seen of pilots) expect(JSON.stringify(seen)).not.toContain("plan-checks");
	});
});
