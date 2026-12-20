import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

function initGitRepo(dir: string) {
	fs.mkdirSync(dir, { recursive: true });
	for (const args of [
		["init", "-b", "main"],
		["config", "user.email", "test@example.com"],
		["config", "user.name", "Test"],
		["commit", "--allow-empty", "-m", "init"],
	]) {
		const r = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "ignore", stderr: "ignore" });
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
	}
}

describeCli("airport server-mode flight repo and place rules", target => {
	test("new refuses another repository, a plain folder, and a nested folder of the same repository; status keeps immutable place_key", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };

		const immutablePlaceKey = "/work/immutable-place";
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: immutablePlaceKey, place_path: f.repo, repo_label: "alpha" });
		// Prepare another git repo, a plain folder, and a nested subfolder of f.repo.
		const parent = path.dirname(f.repo);
		const otherRepo = path.join(parent, "other-repo");
		initGitRepo(otherRepo);
		const plainDir = path.join(parent, "plain-dir");
		fs.mkdirSync(plainDir, { recursive: true });
		const nestedDir = path.join(f.repo, "packages", "sub");
		fs.mkdirSync(nestedDir, { recursive: true });

		for (const [label, dir] of [
			["another git repo", otherRepo],
			["plain folder", plainDir],
			["nested subfolder of same repo", nestedDir],
		] as const) {
			const res = await f.run(target, ["new"], {
				env: ctrlEnv,
				stdin: JSON.stringify({ title: "Try it", charter: "do work", repo: dir }),
			});
			expect(res.code, label).toBe(1);
			expect(res.stderr, label).toContain("tower");
		}
		expect(await admin.agents.listFlights("sp1")).toEqual([]);

		// Immutable place_key: tower.place_key differs from tower.place_path/folder; status must read
		// tickets for tower.place_key and ignore tickets filed under the folder's own key.
		const tk = await admin.tickets.create({
			place_key: immutablePlaceKey,
			place_label: "alpha",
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
		const st = await f.run(target, ["status"], { env: ctrlEnv });
		expect(st.code).toBe(0);
		expect(st.stdout).toContain(`ready: #${tk.id}`);
		expect(st.stdout).not.toContain(`#${otherTk.id}`);
	}, 30_000);
});
