/**
 * The controller's `flightplan` tool.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { gitSandbox } from "../../../testing/world.ts";
import { CONTROLLER_ENV, boot, refused, closeRigs } from "../../../testing/extension-rig.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("flightplan: the controller's tool", () => {
	test("each operation runs the program once with the flight, the hold count and the words as one argument, and answers what it printed or refuses with its text", async () => {
		const controller = await boot(CONTROLLER_ENV);
		controller.program({ out: "answered\n" });
		const asked: [object, string[]][] = [
			[{ op: "show", flight: "a", holds: 3, words: "ignored" }, ["flightplan", "show", "a"]],
			[{ op: "continue", flight: "a", holds: 2, words: "  cover $(tabs) \"too\"\n" }, ["flightplan", "continue", "a", "2", "  cover $(tabs) \"too\"\n"]],
			[{ op: "approve", flight: "a", holds: 1 }, ["flightplan", "approve", "a", "1"]],
			[{ op: "approve", flight: "a", holds: 1, words: "fine" }, ["flightplan", "approve", "a", "1", "fine"]],
			[{ op: "refuse", flight: "a", holds: 1, words: "out of scope" }, ["flightplan", "refuse", "a", "1", "out of scope"]],
		];
		for (const [params] of asked) expect(await controller.run("flightplan", params)).toEqual({ text: "answered" });
		expect(controller.calls().map(call => call.args)).toEqual(asked.map(([, args]) => args));
		for (const call of controller.calls()) expect(call.env).toMatchObject({ OMPCODE: "unset", AIRPORT_ROLE: "controller" });
		controller.program({ err: "refused: the hold changed", exit: 1 });
		expect(await controller.run("flightplan", { op: "continue", flight: "a", holds: 1, words: "go" })).toEqual(refused("refused: the hold changed"));
	});

	test("an answer without what it needs is refused before the program runs, and so is a call in a subagent", async () => {
		const controller = await boot(CONTROLLER_ENV);
		for (const [params, text] of [
			[{ op: "show" }, "show needs flight"],
			[{ op: "continue", flight: "a", words: "go" }, "continue needs flight, holds, words"],
			[{ op: "continue", flight: "a", holds: 1 }, "continue needs flight, holds, words"],
			[{ op: "continue", flight: "a", holds: 1, words: "" }, "continue needs flight, holds, words"],
			[{ op: "approve", flight: "a" }, "approve needs flight, holds"],
			[{ op: "refuse", flight: "a", holds: 1 }, "refuse needs flight, holds, words"],
		] as [object, string][]) expect(await controller.run("flightplan", params)).toEqual(refused(text));
		expect(await controller.run("flightplan", { op: "show", flight: "a" }, controller.ctx({ agent: { kind: "sub" } }))).toEqual(refused("Only the controller answers flight plans."));
		expect(controller.calls()).toEqual([]);
	});

	test("the tool's description lists its four operations and pushes against continuing a step again and again", async () => {
		const description = (await boot(CONTROLLER_ENV)).tools.find(tool => tool.name === "flightplan")!.description;
		expect(["show", "continue", "approve", "refuse"].filter(op => description.includes(`\n- \`${op}\``))).toEqual(["show", "continue", "approve", "refuse"]);
		expect(description).toContain("Do not let a step try again and again.");
		expect(description).toContain("A step that fails again after a continue goes to the user");
	});
});
