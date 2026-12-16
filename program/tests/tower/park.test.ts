import { describe, expect, test } from "bun:test";
import { park } from "../../tower/park.ts";
import { AirportError } from "../../../core/store/store.ts";
import { World } from "../../../testing/world.ts";

/** A world whose one space has a tab with a terminal, and the context of the session running in that terminal. */
const inTab = (role = "flight") => {
	const world = new World();
	const terminal = world.space("sp1", "/work").tabs[0].terminals[0];
	return { world, terminal, ctx: { run: world.run, env: { AIRPORT_ROLE: role, HC_TERMINAL_ID: terminal } } };
};
const parks = (world: World): string[][] => world.calls.filter(call => call[0] === "herdr-app" && call[2] === "terminal.park");

describe("/park", () => {
	test("a flight in a tab is taken out of it, which says what it did, and a second park finds no tab and parks nothing", async () => {
		const { world, terminal, ctx } = inTab();
		expect(await park(ctx)).toBe(`parked ${terminal}: its tab is gone, the session keeps running, and it shows under its tower in the sidebar again`);
		expect(world.spaces[0].tabs[0].terminals).toEqual([]);
		await expect(park(ctx)).rejects.toThrow(`${terminal} is in no tab: nothing to park`);
		expect(parks(world)).toHaveLength(1);
	});

	test("a controller is refused in a sentence and nothing is asked of Herdr", async () => {
		const { world, ctx } = inTab("controller");
		await expect(park(ctx)).rejects.toThrow(new AirportError("park is a flight's command: a tower's terminal is a tab"));
		expect(world.calls).toEqual([]);
	});

	test("Herdr failing is told with what it said, and the flight stays in its tab", async () => {
		const { world, ctx } = inTab();
		world.fail.set("terminal.park", "no Herdr window");
		await expect(park(ctx)).rejects.toThrow("herdr-app terminal.park failed: no Herdr window");
		expect(world.spaces[0].tabs[0].terminals).toHaveLength(1);
	});
});
