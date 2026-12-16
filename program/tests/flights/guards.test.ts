import { gitSandbox } from "../../../testing/world.ts";
import { describe, expect, test } from "bun:test";
import { refuseAsAgent } from "../../flights/guards.ts";
import { type Context } from "../../../core/host/run.ts";

gitSandbox();

describe("refuseAsAgent", () => {
	const refusal = "a person's command: a controller's or flight's session never runs it";

	test("refuses with the given words where an airport role or an omp agent's shell runs it, and not where neither is set", () => {
		for (const env of [{ AIRPORT_ROLE: "controller" }, { AIRPORT_ROLE: "flight" }, { OMPCODE: "1" }]) {
			expect(() => refuseAsAgent({ env } as unknown as Context, refusal)).toThrow(refusal);
		}
		expect(() => refuseAsAgent({ env: { AIRPORT_ROLE: "", OMPCODE: "" } } as unknown as Context, refusal)).not.toThrow();
	});
});
