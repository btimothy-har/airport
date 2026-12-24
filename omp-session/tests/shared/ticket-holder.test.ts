import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { AGENT_TEXT_MARK } from "../../../core/store/tickets/types.ts";
import { ALPHA, CONTROLLER_ENV, LISTING, SERVER_FLIGHT_ENV, boot, closeRigs, makeRepo } from "../../../testing/extension-rig.ts";
import { mintTokenFile } from "../../../testing/server.ts";
import { git, gitSandbox } from "../../../testing/world.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("ID-based holder lookup, (you) marker, and note branch recording", () => {
	test("a flight restarted in a new terminal still records its branch on its first note after a claim", async () => {
		const first = await boot({ ...SERVER_FLIGHT_ENV, HC_TERMINAL_ID: "t1" });
		await first.fire("session_start");
		const work = makeRepo(first.dir, "work");
		git(work.main, "checkout", "-q", "-b", "feature/restarted");
		const srv = first.server!;
		const admin = srv.admin;
		const created = await admin.tickets.create({ place_key: ALPHA.main, title: "Restarted note", body: "Do it" });
		await admin.tickets.postUpdate(created.id, { state: "ready", text: "" });
		await admin.tickets.postUpdate(created.id, { state: "claimed", text: "prior", branch: "feature/old" });
		await admin.tickets.postUpdate(created.id, { state: "ready", text: "back" });
		expect(await first.run("ticket", { op: "claim", ticket: created.id })).toEqual({ text: `claimed #${created.id}` });
		const f1Id = (await admin.agents.listFlights(first.space))[0]!.id;
		const restarted = await boot(
			{
				...SERVER_FLIGHT_ENV,
				AIRPORT_SPACE: first.space,
				AIRPORT_FLIGHT_ID: f1Id,
				HC_TERMINAL_ID: "t2",
			},
			{ server: { running: srv.running } },
		);
		expect(
			await restarted.run("ticket", { op: "note", ticket: created.id, text: "first note after restart" }, restarted.ctx({ cwd: work.main })),
		).toEqual({ text: `noted on #${created.id}` });
		expect((await admin.tickets.get(created.id)).ticket.branch).toBe("feature/restarted");
	});

	test("controller self-claim marks (you) by holdingAgentId in list and read, and not for a pilot", async () => {
		const ctrlRig = await boot(CONTROLLER_ENV);
		await ctrlRig.fire("session_start");
		const srv = ctrlRig.server!;
		const ctrlMinted = await mintTokenFile(srv.running, { role: "controller", tower_id: ctrlRig.space });
		const ctrlClient = createClient({ baseUrl: srv.running.url, token: ctrlMinted.token });

		const created = await ctrlClient.tickets.create({ place_key: ALPHA.main, title: "Self task", body: "Handle it" });
		await ctrlClient.tickets.postUpdate(created.id, { state: "ready", text: "" });
		await ctrlClient.tickets.postUpdate(created.id, { state: "claimed", text: "" });

		const ctrlList = (await ctrlRig.run("ticket", { op: "list" })).text;
		expect(ctrlList).toBe(
			[LISTING, "alpha:", `#${created.id} [claimed] Self task · held by controller:${ctrlRig.space} (you) · last: claimed`].join("\n"),
		);
		const ctrlRead = (await ctrlRig.run("ticket", { op: "read", ticket: created.id })).text.split("\n");
		expect(ctrlRead.slice(0, 3)).toEqual([
			`Ticket #${created.id} [claimed] in alpha, filed by controller:${ctrlRig.space} · held by controller:${ctrlRig.space} (you)`,
			AGENT_TEXT_MARK,
			"Title: Self task",
		]);

		// A pilot in the same tower sees no (you) on the controller's claim.
		const pilotRig = await boot(
			{ ...SERVER_FLIGHT_ENV, AIRPORT_SPACE: ctrlRig.space },
			{ server: { running: srv.running } },
		);
		await pilotRig.fire("session_start");
		const pilotList = (await pilotRig.run("ticket", { op: "list" })).text;
		expect(pilotList).toContain(`held by controller:${ctrlRig.space} · last: claimed`);
		expect(pilotList).not.toContain("(you)");
	});
});
