import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../client/index.ts";
import { folderPlaceKey } from "../../core/host/run.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

describeCli("airport CLI behaviour specs", target => {
	test("version prints the build text and unknown commands print usage without calling Herdr", async () => {
		const f = await createCliFixture();
		const ver = await f.run(target, ["version"]);
		expect(ver.code).toBe(0);
		expect(ver.stdout).toBe("none (no version file)\n");
		expect(ver.stderr).toBe("");

		const bad = await f.run(target, ["nope"]);
		expect(bad.code).toBe(1);
		expect(bad.stdout).toBe("");
		expect(bad.stderr).toStartWith("usage: airport ");
		expect(f.world.calls).toEqual([]);
	});

	test("tickets lists open and closed tickets from a scratch server and refuses flight sessions before calling hc", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const terminal = sp.tabs[0].terminals[0];
		const placeKey = folderPlaceKey(f.repo);

		const client = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await client.agents.createTower({ id: "sp1", place_key: placeKey, place_path: f.repo, repo_label: "alpha" });
		const ready = await client.tickets.create({ place_key: placeKey, place_label: "alpha", title: "Ready one", body: "about ready" });
		await client.tickets.postUpdate(ready.id, { state: "ready", text: "ready" });
		await client.tickets.create({ place_key: placeKey, place_label: "alpha", title: "New one", body: "about new" });
		const old = await client.tickets.create({ place_key: placeKey, place_label: "alpha", title: "Old one", body: "about old" });
		await client.tickets.postUpdate(old.id, { state: "closed", closed_as: "merged", text: "merged" });

		const open = await f.run(target, ["tickets"], { env: { HC_TERMINAL_ID: terminal } });
		expect(open.code).toBe(0);
		expect(open.stderr).toBe("");
		expect(open.stdout).toBe(
			`Tickets of alpha\n\nalpha\n  ready, in queue order:\n    #${ready.id} Ready one\n  new:\n    #${ready.id + 1} New one\n`,
		);
		expect(f.world.ran("hc", "get")).toHaveLength(1);
		expect(f.world.ran("hc", "ls")).toEqual([]);

		const withClosed = await f.run(target, ["tickets", "--closed"], { env: { HC_TERMINAL_ID: terminal } });
		expect(withClosed.code).toBe(0);
		expect(withClosed.stderr).toBe("");
		expect(withClosed.stdout).toContain(`  closed:\n    #${old.id} merged Old one\n`);

		f.world.calls.length = 0;
		const refused = await f.run(target, ["tickets"], { env: { HC_TERMINAL_ID: terminal, AIRPORT_ROLE: "flight" } });
		expect(refused.code).toBe(1);
		expect(refused.stdout).toBe("");
		expect(refused.stderr).toBe("airport sessions read tickets with the ticket tool\n");
		expect(f.world.calls).toEqual([]);
	});

	test("open tickets-tab closes a popup board, creates or selects the Tickets tab, and refuses with no workspace shown", async () => {
		const f = await createCliFixture();
		const sp = f.world.space("sp1", f.repo);
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		f.world.overlays.push("airport-tickets");

		const opened = await f.run(target, ["open", "tickets-tab"]);
		expect(opened.code).toBe(0);
		expect(opened.stdout).toBe("");
		expect(opened.stderr).toBe("");
		expect(f.world.overlays).toEqual([]);
		const ticketsTab = sp.tabs.find(tab => tab.name === "Tickets");
		expect(ticketsTab).toBeDefined();
		expect(f.world.treeOf(ticketsTab!.id)).toMatchObject({ kind: "mod", mod: "airport-tickets", props: { space: "sp1" } });
		expect(f.world.shown).toEqual({ space: "sp1", tab: ticketsTab!.id });
		expect(f.world.calls.at(-1)).toEqual(["herdr-app", "do", "airport-tickets.focus"]);

		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		const selected = await f.run(target, ["open", "tickets-tab"]);
		expect(selected.code).toBe(0);
		expect(sp.tabs.filter(tab => tab.name === "Tickets")).toHaveLength(1);
		expect(f.world.shown).toEqual({ space: "sp1", tab: ticketsTab!.id });

		sp.tabs = sp.tabs.filter(tab => tab.name !== "Tickets");
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		const popup = await f.run(target, ["open", "tickets"]);
		expect(popup.code).toBe(0);
		expect(f.world.overlays).toEqual(["airport-tickets"]);

		f.world.shown = { space: null, tab: null };
		const none = await f.run(target, ["open", "tickets-tab"]);
		expect(none.code).toBe(1);
		expect(none.stdout).toBe("");
		expect(none.stderr).toBe("open tickets needs a workspace\n");
	});
});

describe("cli-spec stand-in contract", () => {
	test("an unknown command sent to a Herdr stand-in fails the test hard", async () => {
		const f = await createCliFixture();
		await expect(f.run({ name: "probe", cmd: ["hc"] }, ["bogus-subcommand"])).rejects.toThrow(
			"unexpected stand-in command(s): unexpected command: hc bogus-subcommand",
		);
		expect(f.unexpected).toEqual(["unexpected command: hc bogus-subcommand"]);
	});
});
