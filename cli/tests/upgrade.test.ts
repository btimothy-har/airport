import { afterEach, expect, test } from "bun:test";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

describeCli("airport upgrade", target => {
	test("refuses controller and flight sessions before printing the paused-releases notice", async () => {
		const f = await createCliFixture();
		for (const role of ["controller", "flight"]) {
			expect(await f.run(target, ["upgrade"], { env: { AIRPORT_ROLE: role } })).toEqual({
				code: 1,
				stdout: "",
				stderr: "airport upgrade runs in a terminal of yours, not in a controller's or flight's session\n",
			});
		}
	});

	test("prints the paused-releases notice, exits 1, and changes nothing (including when AIRPORT_ROLE is blank)", async () => {
		const f = await createCliFixture();
		for (const [args, env] of [
			[["upgrade"], { AIRPORT_ROLE: "" }],
			[["upgrade", "0.2.0", "--force"], {}],
		] as [string[], Record<string, string>][]) {
			expect(await f.run(target, args, { env })).toEqual({
				code: 1,
				stdout: "",
				stderr: "releases are paused: update by pulling the repository and running make airport\n",
			});
		}
		expect(f.world.calls).toEqual([]);
	});
});
