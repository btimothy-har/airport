import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { flightOfHolder, type TitledFlight } from "../../../core/format/text.ts";
import { AGENT_TEXT_MARK } from "../../../core/store/tickets/types.ts";
import { ALPHA, CONTROLLER_ENV, LISTING, SERVER_FLIGHT_ENV, boot, closeRigs } from "../../../testing/extension-rig.ts";
import { mintTokenFile } from "../../../testing/server.ts";
import { gitSandbox } from "../../../testing/world.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("ID-based holder lookup and (you) marker", () => {
	test("flightOfHolder matches strictly by holdingFlightId regardless of callsign or terminal", () => {
		const flights: TitledFlight[] = [
			{ id: "falcon-10", flightId: "fl_0000000000000001", title: "Current falcon" },
			{ id: "wren-22", flightId: "fl_0000000000000002", title: "Current wren" },
		];
		expect(flightOfHolder("fl_0000000000000001", flights)?.title).toBe("Current falcon");
		expect(flightOfHolder("fl_0000000000000099", flights)).toBeUndefined();
		expect(flightOfHolder(undefined, flights)).toBeUndefined();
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
