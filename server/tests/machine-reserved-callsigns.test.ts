import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

const dirs: string[] = [];

afterEach(async () => {
	await cleanupTestServers();
	while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function initRepo(dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, env, stdio: "pipe" });
	fs.writeFileSync(path.join(dir, "README"), "hi\n");
	execFileSync("git", ["add", "README"], { cwd: dir, env, stdio: "pipe" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env, stdio: "pipe" });
	return fs.realpathSync(dir);
}

describe("relational callsign reservation on machine new flight", () => {
	test("reserves latest-done closed flight callsign in its own tower only, and releases it when superseded by a newer done", async () => {
		const home = mkHome();
		dirs.push(home);
		const repo1 = initRepo(path.join(home, "repo1"));
		const repo2 = initRepo(path.join(home, "repo2"));
		const srv = await startServer(home);
		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });

		const t1 = await admin.agents.createTower({
			place_key: repo1,
			label: "r1",
			repo: { key: path.join(repo1, ".git"), label: "r1", main: repo1 },
		});
		const t2 = await admin.agents.createTower({
			place_key: repo2,
			label: "r2",
			repo: { key: path.join(repo2, ".git"), label: "r2", main: repo2 },
		});

		const fHeron = await admin.agents.createFlight(t1.id, {
			callsign: "heron-13",
			title: "First",
			charter: "Work",
			repo: { key: path.join(repo1, ".git"), label: "r1", main: repo1 },
			terminal: "t-h1",
			launched: Date.now(),
			copy: { kind: "full", path: path.join(home, "wt-h1"), branch: "wt/h1", base: "main" },
		});
		const fWren = await admin.agents.createFlight(t1.id, {
			callsign: "wren-22",
			title: "Second",
			charter: "Work",
			repo: { key: path.join(repo1, ".git"), label: "r1", main: repo1 },
			terminal: "t-w1",
			launched: Date.now(),
			copy: { kind: "full", path: path.join(home, "wt-w1"), branch: "wt/w1", base: "main" },
		});

		const pilotHeron = createClient({ baseUrl: srv.url, token: (await mintTokenFile(srv, { role: "pilot", tower_id: t1.id, flight_id: fHeron.id })).token });
		const pilotWren = createClient({ baseUrl: srv.url, token: (await mintTokenFile(srv, { role: "pilot", tower_id: t1.id, flight_id: fWren.id })).token });

		const tk = await admin.tickets.create({ place_key: repo1, title: "Task", body: "Do it" });
		await admin.tickets.postUpdate(tk.id, { state: "ready", text: "" });
		await pilotHeron.tickets.postUpdate(tk.id, { state: "claimed", text: "" });
		await pilotHeron.tickets.postUpdate(tk.id, { state: "done", text: "first done" });
		await admin.agents.deleteFlight(t1.id, fHeron.id);

		const tryNew = (towerId: string, callsign: string) =>
			fetch(`${srv.url}/api/v1/machine/towers/${towerId}/flights`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${srv.humanToken}` },
				body: JSON.stringify({ callsign, title: "Reuse", charter: "Go" }),
			});

		// Reserved in tower 1 (409 before Herdr is needed).
		const inT1 = await tryNew(t1.id, "heron-13");
		expect(inT1.status).toBe(409);
		const inT1Body: unknown = await inT1.json();
		expect(inT1Body).toMatchObject({ message: expect.stringContaining("still holds open tickets") });

		// Not reserved in tower 2 (passes reservation check, hits Herdr unavailable 503).
		const inT2 = await tryNew(t2.id, "heron-13");
		expect(inT2.status).toBe(503);

		// Reopening the done ticket to ready immediately frees heron-13 (not reserved on a non-done ticket).
		await admin.tickets.postUpdate(tk.id, { state: "ready", text: "reopen" });
		expect((await tryNew(t1.id, "heron-13")).status).toBe(503);

		// Finishing with wren-22 and closing wren-22 reserves wren-22 while heron-13 stays free.
		await pilotWren.tickets.postUpdate(tk.id, { state: "claimed", text: "" });
		await pilotWren.tickets.postUpdate(tk.id, { state: "done", text: "second done" });
		await admin.agents.deleteFlight(t1.id, fWren.id);

		expect((await tryNew(t1.id, "heron-13")).status).toBe(503);
		expect((await tryNew(t1.id, "wren-22")).status).toBe(409);
	});
});
