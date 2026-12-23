import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

describeCli("airport tower end CLI specs", target => {
	test("refuses agent shells and folders without an active tower", async () => {
		const f = await createCliFixture({ server: true });
		for (const env of [{ AIRPORT_ROLE: "controller" }, { AIRPORT_ROLE: "flight" }, { OMPCODE: "1" }] as Record<string, string>[]) {
			expect(await f.run(target, ["tower", "end", f.repo], { env })).toEqual({
				code: 1,
				stdout: "",
				stderr: "airport tower end runs in a plain terminal, not in a controller's or flight's session\n",
			});
		}
		expect(await f.run(target, ["tower", "end", f.repo])).toEqual({
			code: 1,
			stdout: "",
			stderr: `no active tower for ${f.placeKey}\n`,
		});
	});

	test("refuses while flights exist, then ends the active tower, reports released tickets, and unlinks its controller token", async () => {
		const f = await createCliFixture({ server: true });
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		const created = await admin.agents.createTower({ place_key: f.placeKey, folder: f.repo, label: "alpha" });
		await admin.agents.upsertFlight(created.id, "owl-10", {
			id: "owl-10", callsign: "owl-10", title: "Live", charter: "Work", terminal: "p1", launched: 1,
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			copy: { path: "/tmp/wt", branch: "wt/owl-10", base: "main" },
		});

		const blocked = await f.run(target, ["tower", "end", f.repo]);
		expect(blocked.code).toBe(1);
		expect(blocked.stderr).toContain(`tower '${created.id}' still has 1 flight(s)`);

		await admin.agents.deleteFlight(created.id, "owl-10");
		const tok = await admin.http.mintToken({ role: "controller", tower_id: created.id, terminal_key: `controller:${created.id}` });
		const ctrl = createClient({ baseUrl: f.server!.url, tokenFile: tok.token_file });
		const ticket = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Held ticket", body: "Work" });
		await admin.tickets.postUpdate(ticket.id, { state: "ready", text: "" });
		await ctrl.tickets.postUpdate(ticket.id, { state: "claimed", text: "" });
		const tokenLink = path.join(path.dirname(f.repo), "state", "spaces", created.id, "controller.token");
		fs.mkdirSync(path.dirname(tokenLink), { recursive: true });
		fs.symlinkSync(tok.token_file, tokenLink);

		const ended = await f.run(target, ["tower", "end"]);
		expect(ended.code).toBe(0);
		expect(ended.stdout).toContain(`Ended tower ${created.id} for ${f.placeKey}`);
		expect(ended.stdout).toContain(`(released tickets: #${ticket.id})`);
		expect(fs.lstatSync(tokenLink, { throwIfNoEntry: false })).toBeUndefined();
		expect(await admin.agents.listTowers({ place_key: f.placeKey })).toEqual([]);
	});
});
