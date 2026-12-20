import { expect } from "bun:test";
import { appJson, type Context } from "../core/host/run.ts";
import { type Args as OpArgs, runOp as runUnchecked } from "../program/flights/ops.ts";
import { ensureController } from "../program/tower/tower-tab.ts";
import type { AppSpace } from "../program/tower/types.ts";
import { type Fixture, fixture } from "./world.ts";

/** The commands of `hc` each flight command may run. */
const NAMED: Record<string, string[]> = {
	new: ["get", "ls", "run", "wait", "read", "kill", "rm"],
	start: ["get", "ls", "run", "wait", "read", "kill", "rm"],
	assign: ["get", "ls"],
	send: ["get", "ls"],
	status: ["get", "ls"],
	close: ["get", "ls", "kill", "wait", "rm"],
	sessions: ["get"],
};

/** Runs a flight command as `runOp` does. Every test of a flight command runs it through here, so each fails when the command ran a program other than git and the `hc` commands listed for it in `NAMED`: no `herdr-app`, no other `hc`, except a controller's `status` which may also run `herdr-app ls` and `hc kill`/`wait`/`rm` via `closeEarlierFlights`. */
export const runOp = async (op: string, args: OpArgs, ctx: Context): Promise<string> => {
	const ran: string[][] = [];
	try {
		return await runUnchecked(op, args, {
			...ctx,
			run: (cmd, options) => {
				ran.push(cmd);
				return ctx.run(cmd, options);
			},
		});
	} finally {
		// The user's own create and clean commands run through the shell.
		const controllerStatus = op === "status" && !ctx.env.AIRPORT_FLIGHT;
		expect(
			ran.filter(
				cmd =>
					cmd[0] !== "git" &&
					cmd[0] !== ctx.shell &&
					!(cmd[0] === "hc" && (NAMED[op]?.includes(cmd[1]) || (controllerStatus && ["kill", "wait", "rm"].includes(cmd[1])))) &&
					!(controllerStatus && cmd[0] === "herdr-app" && cmd[1] === "ls"),
			),
		).toEqual([]);
	}
};

/** Gives every local workspace of `ls` its tower through `ensureController`, for a test that needs workspaces with towers; `restore` is `open tower`'s. */
export async function giveTowers(ctx: Context, restore = false): Promise<string[]> {
	const { spaces } = await appJson<{ spaces: AppSpace[] }>(ctx.run, ["ls"]);
	const listed = new Set(spaces.map(space => space.id));
	const made: string[] = [];
	for (const space of spaces.filter(candidate => candidate.machine === null)) {
		if ((await ensureController(ctx, space, restore, listed)) === "created") made.push(space.id);
	}
	return made;
}

/** One space in the repository with its tower made by `giveTowers`, and no `~` workspace to make. */
export const staffed = async (): Promise<Fixture> => {
	const f = fixture();
	const space = f.world.space("sp1", f.repo);
	f.world.shown = { space: "sp1", tab: space.tabs[0].id };
	await giveTowers(f.ctx, false);
	return f;
};
