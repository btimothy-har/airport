import { afterEach, expect, test } from "bun:test";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

describeCli("airport tower flights CLI specs", target => {
	test("lists open flights of a tower as callsign and flight id, and reports empty or missing tower", async () => {
		const f = await createCliFixture({ server: true });
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });

		const missing = await f.run(target, ["tower", "flights", f.repo]);
		expect(missing.code).toBe(1);
		expect(missing.stderr).toContain(`no active tower for ${f.placeKey}`);

		const tower = await admin.agents.createTower({ place_key: f.placeKey, label: "alpha" });

		const empty = await f.run(target, ["tower", "flights", f.repo]);
		expect(empty).toEqual({ code: 0, stdout: "No flights.\n", stderr: "" });

		const mk = (callsign: string, terminal: string) =>
			admin.agents.createFlight(tower.id, {
				callsign,
				title: `Work ${callsign}`,
				charter: "Charter",
				repo: { key: f.placeKey, label: "alpha", main: f.repo, folder: null },
				effort: "med",
				terminal,
				launched: Date.now(),
				copy: { kind: "full", path: `${f.repo}-wt-${callsign}`, branch: `wt/${callsign}`, base: "main" },
			});
		const wren = await mk("wren-22", "t2");
		const kestrel = await mk("kestrel-11", "t1");

		const listed = await f.run(target, ["tower", "flights", f.repo]);
		expect(listed).toEqual({
			code: 0,
			stdout: `kestrel-11\t${kestrel.id}\nwren-22\t${wren.id}\n`,
			stderr: "",
		});

		const fromCwd = await f.run(target, ["tower", "flights"]);
		expect(fromCwd).toEqual(listed);
	});
});
