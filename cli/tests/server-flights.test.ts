import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

function initGitRepo(dir: string) {
	fs.mkdirSync(dir, { recursive: true });
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
	for (const args of [
		["init", "-b", "main"],
		["config", "user.email", "test@example.com"],
		["config", "user.name", "Test"],
		["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "init"],
	]) {
		const r = Bun.spawnSync(["git", "-C", dir, ...args], { env, stdout: "ignore", stderr: "ignore" });
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
	}
}

describeCli("airport server-mode flight repo and place rules", target => {
	test("new refuses another repository, a plain folder, and a nested folder of the same repository; status keeps immutable place_key", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		const tower1 = await admin.agents.createTower({ place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: tower1.id, HC_TERMINAL_ID: ctrlTerm };

		// Prepare another git repo, a plain folder, and a nested subfolder of f.repo.
		const parent = path.dirname(f.repo);
		const otherRepo = path.join(parent, "other-repo");
		initGitRepo(otherRepo);
		const plainDir = path.join(parent, "plain-dir");
		fs.mkdirSync(plainDir, { recursive: true });
		const nestedDir = path.join(f.repo, "packages", "sub");
		fs.mkdirSync(nestedDir, { recursive: true });

		for (const [label, dir, expectedLabel] of [
			["another git repo", otherRepo, "other-repo"],
			["plain folder", plainDir, "plain-dir"],
			["nested subfolder of same repo", nestedDir, "alpha"],
		] as const) {
			const res = await f.run(target, ["new"], {
				env: ctrlEnv,
				stdin: JSON.stringify({ title: "Try it", charter: "do work", repo: dir }),
			});
			expect(res.code, label).toBe(1);
			expect(res.stderr, label).toMatch(
				new RegExp(`^flight [a-z]+-\\d+: a tower works in its own folder \\(alpha\\) only, not ${expectedLabel}\\n$`),
			);
		}
		expect(await admin.agents.listFlights(tower1.id)).toEqual([]);

		// Separate tower sp2 whose immutable place_key differs from its folder/place_path:
		// status must read tickets for tower.place_key and ignore tickets under the folder's own key.
		const sp2 = f.world.space("sp2", f.repo);
		const sp2Term = sp2.tabs[0].terminals[0];
		const immutablePlaceKey = "/work/immutable-place";
		const tower2 = await admin.agents.createTower({ place_key: immutablePlaceKey, place_path: f.repo, repo_label: "beta" });
		const tk = await admin.tickets.create({
			place_key: immutablePlaceKey,
			place_label: "beta",
			title: "tracked work",
			body: "body",
		});
		await admin.tickets.postUpdate(tk.id, { state: "ready", text: "" });
		const otherTk = await admin.tickets.create({
			place_key: f.placeKey,
			place_label: "folder-key",
			title: "wrong key work",
			body: "body",
		});
		await admin.tickets.postUpdate(otherTk.id, { state: "ready", text: "" });
		const st = await f.run(target, ["status"], {
			env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: tower2.id, HC_TERMINAL_ID: sp2Term },
		});
		expect(st.code).toBe(0);
		expect(st.stdout).toContain(`ready: #${tk.id}`);
		expect(st.stdout).not.toContain(`#${otherTk.id}`);
	}, 30_000);
});
