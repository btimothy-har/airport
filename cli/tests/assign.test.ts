import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type AirportClient, createClient } from "../../client/index.ts";
import { type CliFixture, type CliTarget, cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

function cmdString(target: CliTarget, argv: string[]): string {
	return [...target.cmd, ...argv].map(s => `'${s.replaceAll("'", "'\\''")}'`).join(" ");
}

async function setupTower(f: CliFixture) {
	const sp = f.world.space("sp1", f.repo);
	const ctrlTerm = sp.tabs[0].terminals[0];
	const tA = f.world.shell(f.repo);
	const tB = f.world.shell(f.repo);
	f.world.terminal(tA).status = { app: "omp", state: "idle" };
	f.world.terminal(tB).status = { app: "omp", state: "idle" };

	const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	for (const [id, terminal] of [
		["owl-1", tA],
		["owl-2", tB],
	] as const) {
		await admin.agents.upsertFlight("sp1", id, {
			id,
			title: `flight ${id}`,
			charter: "work",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal,
			launched: Date.now() - 10_000,
			copy: { path: `${f.repo}-${id}`, branch: `wt/${id}`, base: "main" },
		});
	}
	const pilotA = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "owl-1", terminal_key: tA });
	const pilotB = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "owl-2", terminal_key: tB });
	const clientA = createClient({ baseUrl: f.server!.url, tokenFile: pilotA.token_file });
	const clientB = createClient({ baseUrl: f.server!.url, tokenFile: pilotB.token_file });
	await clientA.agents.registerSession("sp1", { key: `sp1/owl-1@${tA}`, terminal: tA });
	await clientA.agents.updateSession("sp1", `sp1/owl-1@${tA}`, { terminal: tA, worktree: `${f.repo}-owl-1` });
	await clientB.agents.registerSession("sp1", { key: `sp1/owl-2@${tB}`, terminal: tB });
	await clientB.agents.updateSession("sp1", `sp1/owl-2@${tB}`, { terminal: tB, worktree: `${f.repo}-owl-2` });
	return { ctrlTerm, tA, tB, admin, pilotA, clientA, clientB };
}

function startAckStream(client: AirportClient, terminalKey: string) {
	const acked: Array<{ kind: string; payload: unknown }> = [];
	const stream = client.events({
		towerId: "sp1",
		scope: ["delivery_created"],
		onEvent: async () => {
			const list = await client.deliveries.list(terminalKey);
			for (const d of list) {
				if (d.state !== "pending") continue;
				const claimed = await client.deliveries.claim(d.id);
				acked.push({ kind: claimed.kind, payload: claimed.payload });
				await client.deliveries.ack(d.id, "idle_started");
			}
		},
	});
	return { acked, ready: stream.ready, stop: () => stream.close() };
}

describeCli("airport assign", target => {
	test("refuses guards, bad args, 2000-char limit, tags, control chars, wrong place, new, closed, and live-held tickets", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, tA, tB, admin, pilotA, clientB } = await setupTower(f);
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
		const flightEnv = {
			AIRPORT_ROLE: "flight",
			AIRPORT_FLIGHT: "owl-1",
			AIRPORT_SPACE: "sp1",
			AIRPORT_TOKEN_FILE: pilotA.token_file,
			HC_TERMINAL_ID: tA,
		};

		const fresh = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "fresh", body: "work" });
		const otherPlace = await admin.tickets.create({ place_key: "/other/place", place_label: "other", title: "elsewhere", body: "work" });
		await admin.tickets.postUpdate(otherPlace.id, { state: "ready", text: "" });
		const closed = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "done", body: "work" });
		await admin.tickets.postUpdate(closed.id, { state: "ready", text: "" });
		await admin.tickets.postUpdate(closed.id, { state: "closed", closed_as: "dropped", text: "nope" });
		const held = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "busy", body: "work" });
		await admin.tickets.postUpdate(held.id, { state: "ready", text: "" });
		await clientB.tickets.postUpdate(held.id, { state: "claimed", text: "mine" });

		const cases: Array<[string, string[], Record<string, string>, string]> = [
			["from flight", ["assign", "owl-1", String(fresh.id)], flightEnv, "flights do not change the tower"],
			["outside session", ["assign", "owl-1", String(fresh.id)], { HC_TERMINAL_ID: ctrlTerm }, "assign runs in a controller's session: use the flight tool"],
			["agent shell", ["assign", "owl-1", String(fresh.id)], { ...ctrlEnv, OMPCODE: "1" }, "assign is refused in an agent's shell: use the flight tool"],
			["missing ticket", ["assign", "owl-1"], ctrlEnv, "assign needs flight, ticket"],
			["bad ticket", ["assign", "owl-1", "0"], ctrlEnv, "assign needs flight, ticket"],
			["over 2000 chars", ["assign", "owl-1", String(fresh.id), "a".repeat(2001)], ctrlEnv, "assign needs a text of at most 2000 characters, with no control character or line separator but newline and tab"],
			["control char", ["assign", "owl-1", String(fresh.id), "a\x1bb"], ctrlEnv, "assign needs a text of at most 2000 characters, with no control character or line separator but newline and tab"],
			["hc tag", ["assign", "owl-1", String(fresh.id), "<hc>nope"], ctrlEnv, "assign needs a text with no <hc> or <system-…> tag"],
			["system tag", ["assign", "owl-1", String(fresh.id), "</SYSTEM-reminder>"], ctrlEnv, "assign needs a text with no <hc> or <system-…> tag"],
			["other place", ["assign", "owl-1", String(otherPlace.id)], ctrlEnv, `ticket #${otherPlace.id} is in another place`],
			["new ticket", ["assign", "owl-1", String(fresh.id)], ctrlEnv, `ticket #${fresh.id} is new: promote it with \`ticket ready\` first`],
			["closed ticket", ["assign", "owl-1", String(closed.id)], ctrlEnv, `ticket #${closed.id} is closed`],
			["live held ticket", ["assign", "owl-1", String(held.id)], ctrlEnv, `ticket #${held.id} is held by sp1/owl-2@${tB}: ask its pilot to let it go`],
		];

		for (const [label, argv, env, expected] of cases) {
			const res = await f.run(target, argv, { env });
			expect(res.code, label).toBe(1);
			expect(res.stdout, label).toBe("");
			expect(res.stderr, label).toBe(`${expected}\n`);
		}
	}, 30_000);

	test("assigns, sends back, warns on rival, reassigns from ended holder, withdraws on SIGTERM/SIGINT and 5 s timeout", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, tA, tB, admin, clientA, clientB } = await setupTower(f);
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };

		const t1 = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "first", body: "work" });
		await admin.tickets.postUpdate(t1.id, { state: "ready", text: "" });
		const t2 = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "second", body: "work" });
		await admin.tickets.postUpdate(t2.id, { state: "ready", text: "" });

		const ackA = startAckStream(clientA, tA);
		const ackB = startAckStream(clientB, tB);
		await Promise.all([ackA.ready, ackB.ready]);
		try {
			const assigned = await f.run(target, ["assign", "owl-1", `#${t1.id}`, "x".repeat(2000)], { env: ctrlEnv });
			expect(assigned.stderr).toBe("");
			expect(assigned.code).toBe(0);
			expect(assigned.stdout).toBe(`assigned #${t1.id} to owl-1\n`);

			const rival = await f.run(target, ["assign", "owl-2", String(t1.id)], { env: ctrlEnv });
			expect(rival.code).toBe(0);
			expect(rival.stdout).toBe(
				`assigned #${t1.id} to owl-2; it was assigned to owl-1 too, which has not claimed it: tell its pilot with \`flight send\`\n`,
			);

			await clientB.tickets.postUpdate(t1.id, { state: "claimed", text: "go" });
			await clientB.tickets.postUpdate(t1.id, { state: "done", text: "finished" });
			const back = await f.run(target, ["assign", "owl-2", String(t1.id), "one more fix"], { env: ctrlEnv });
			expect(back.code).toBe(0);
			expect(back.stdout).toBe(`sent #${t1.id} back to owl-2\n`);

			await clientB.tickets.postUpdate(t2.id, { state: "claimed", text: "working" });
			f.world.terminal(tB).state = "finished";
			const takeover = await f.run(target, ["assign", "owl-1", String(t2.id), "take over"], { env: ctrlEnv });
			expect(takeover.stderr).toBe("");
			expect(takeover.code).toBe(0);
			expect(takeover.stdout).toBe(`assigned #${t2.id} to owl-1\n`);
		} finally {
			ackA.stop();
			ackB.stop();
		}

		const t3 = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "third", body: "work" });
		await admin.tickets.postUpdate(t3.id, { state: "ready", text: "" });
		for (const sig of ["SIGTERM", "SIGINT"] as const) {
			const pidFile = path.join(f.repo, `.pid-assign-${sig}`);
			const watcher = clientA.events({
				towerId: "sp1",
				scope: ["delivery_created"],
				onEvent: async () => {
					const pending = (await clientA.deliveries.list(tA)).find(d => d.kind === "assignment" && d.state === "pending");
					if (pending && fs.existsSync(pidFile)) {
						const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
						if (pid > 0) process.kill(pid, sig);
					}
				},
			});
			await watcher.ready;
			try {
				const res = await f.run(
					{ name: `${target.name}-assign-${sig}`, cmd: ["/bin/sh", "-c", `echo $$ > ${cmdString({ name: "", cmd: [pidFile] }, [])}; exec ${cmdString(target, ["assign", "owl-1", String(t3.id), "abort-assign"])}`] },
					[],
					{ env: ctrlEnv },
				);
				expect(res.code, sig).toBe(1);
				expect(res.stderr, sig).toBe("the send was stopped: nothing was delivered\n");
				expect((await admin.tickets.get(t3.id)).ticket.assigned_to, sig).toBeNull();
			} finally {
				watcher.close();
				fs.rmSync(pidFile, { force: true });
			}
		}

		// Claimed-before-stop reports "may have arrived", never "nothing was delivered".
		const claimPidFile = path.join(f.repo, ".pid-assign-claimed");
		const claimWatcher = clientA.events({
			towerId: "sp1",
			scope: ["delivery_created"],
			onEvent: async () => {
				const pending = (await clientA.deliveries.list(tA)).find(d => d.kind === "assignment" && d.state === "pending");
				if (!pending || !fs.existsSync(claimPidFile)) return;
				await clientA.deliveries.claim(pending.id);
				const pid = Number(fs.readFileSync(claimPidFile, "utf8").trim());
				if (pid > 0) process.kill(pid, "SIGTERM");
			},
		});
		await claimWatcher.ready;
		try {
			const res = await f.run(
				{ name: `${target.name}-assign-claimed-stop`, cmd: ["/bin/sh", "-c", `echo $$ > ${cmdString({ name: "", cmd: [claimPidFile] }, [])}; exec ${cmdString(target, ["assign", "owl-1", String(t3.id), "claimed-stop"])}`] },
				[],
				{ env: ctrlEnv },
			);
			expect(res.code).toBe(1);
			expect(res.stderr).toBe(
				"flight owl-1 took the message but did not confirm it: it may have arrived; check its status before you send it again\n",
			);
		} finally {
			claimWatcher.close();
			fs.rmSync(claimPidFile, { force: true });
		}

		const timedOut = await f.run(target, ["assign", "owl-1", String(t3.id), "nobody"], { env: ctrlEnv });
		expect(timedOut.code).toBe(1);
		expect(timedOut.stderr).toBe(
			"flight owl-1 did not take the message within 5 s: it was withdrawn and will not arrive; try again shortly, or bring it to the user\n",
		);
		expect((await admin.tickets.get(t3.id)).ticket.assigned_to).toBeNull();
	}, 30_000);
});
