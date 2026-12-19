import * as fs from "node:fs";
import * as path from "node:path";
import { controllerName, sessionName } from "../../core/store/tickets/names.ts";
import { type Context, hcJson, liveTerminals } from "../../core/host/run.ts";
import { FLIGHT_TEMPLATE } from "../../core/host/templates.ts";
import { type Tower, AirportError, type Effort, type Flight, type Paths, tryLock } from "../../core/store/store.ts";
import { type Launch, flightCharter, flightRole } from "../../core/format/text.ts";
import { serverPlaceKey } from "../server-store.ts";
import { ADMIN_TOKEN_FILE_ENV, type ProgramStore, SERVER_URL_ENV, SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../store.ts";
import { endTerminal, isMain, othersInWorktree } from "./flight-state.ts";
import { subfolderOf } from "./copies.ts";

// What a flight's effort starts omp with: its model role when omp's settings name it, else its thinking level; `med` starts omp as it starts on its own.
const EFFORT_ROLES: Partial<Record<Effort, { role: string; thinking: string }>> = { lo: { role: "smol", thinking: "low" }, hi: { role: "slow", thinking: "high" } };
// omp names a fresh session's worktree after the second it makes it, some way into its own start (`wt-<date>-<time>-<hash of the repository>`),
// so launches take turns, the user's every state folder with every other, and each begins this long after the one before settled.
const LAUNCH_GAP_MS = 5_000;
// A holder sleeps at most the gap, then runs one `hc run` (20 s at most): a lock older than this is a dead holder's.
const LAUNCH_LOCK_STALE_MS = 30_000;
const LAUNCH_LOCK_WAIT_MS = 60_000;
const LAUNCH_LOCK_POLL_MS = 50;

/** The subfolder of `worktree` matching a server-mode nested-folder tower (`towerDir` strictly inside `repoMain`), or `worktree` when at the repo root or when that subfolder does not exist in `worktree`. */
export function nestedLaunchCwd(towerDir: string, repoMain: string, worktree: string): string {
	const rel = subfolderOf(repoMain, towerDir);
	if (!rel) return worktree;
	const sub = path.join(worktree, rel);
	return fs.existsSync(sub) && fs.statSync(sub).isDirectory() ? sub : worktree;
}

/**
 * Runs `launch` (one `hc run`) under the launch lock every state folder of the user shares, at least LAUNCH_GAP_MS after the launch before
 * it settled. The time is kept in a file rather than by holding the lock through the gap, so a lone launch waits for nothing. The file is
 * advisory: reading or writing it never fails a launch, which would lose the address of a terminal `hc run` started.
 */
async function spaced<T>(ctx: Context, id: string, launch: () => Promise<T>): Promise<T> {
	// The user's home alone, not XDG_STATE_HOME or AIRPORT_HOME: airports started with other settings must still take turns.
	// The files carry the airport- prefix: the folder is the user's whole state folder, which other programs share.
	const dir = path.join(ctx.userHome, ".local", "state");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const lock = path.join(dir, "airport-launch.lock");
	const deadline = ctx.now() + LAUNCH_LOCK_WAIT_MS;
	let release = tryLock(lock, LAUNCH_LOCK_STALE_MS);
	while (!release) {
		if (ctx.now() >= deadline) throw new AirportError(`flight ${id} did not start: other launches held ${lock} for a minute: try again shortly`);
		await ctx.sleep(LAUNCH_LOCK_POLL_MS);
		release = tryLock(lock, LAUNCH_LOCK_STALE_MS);
	}
	const settledFile = path.join(dir, "airport-launch-settled");
	try {
		let settled = 0;
		try {
			const text = fs.readFileSync(settledFile, "utf8").trim();
			if (/^\d+$/.test(text)) settled = Number(text);
		} catch {
			// Missing or unreadable: there is no gap to keep.
		}
		// Capped, so a time from a clock that has since gone back holds no launch longer than the gap.
		const wait = Math.min(settled + LAUNCH_GAP_MS - ctx.now(), LAUNCH_GAP_MS);
		if (wait > 0) await ctx.sleep(wait);
		return await launch();
	} finally {
		// Once `hc run` has settled, failed or not, so the gap runs from the latest moment its terminal could have started.
		try {
			const temp = `${settledFile}.${process.pid}.new`;
			fs.writeFileSync(temp, `${ctx.now()}\n`, { mode: 0o600 });
			fs.renameSync(temp, settledFile);
		} catch {
			// Advisory: a write that fails costs only the next launch's gap.
		}
		try {
			release();
		} catch {
			// A lock left behind goes stale at LAUNCH_LOCK_STALE_MS; thrown here, it would lose the started terminal.
		}
	}
}

/**
 * Writes the flight's filled system prompt (`flight-<id>.md` in the tower's state folder, again at every launch), then starts the flight's omp in a
 * terminal (in the flight's worktree to continue there, else in the main checkout), waits for the start to hold and records it with `record`. A terminal this call started and could not record is
 * ended again, and what its session claimed meanwhile released, before the error is thrown; a terminal that could not be ended releases
 * nothing: the next `status` puts its tickets back once it is gone.
 */
export async function launchFlight(
	ctx: Context,
	p: Paths,
	tower: Tower,
	flight: Flight,
	launch: Launch,
	store: ProgramStore,
	record: (next: Flight) => Promise<void>,
): Promise<string> {
	const { controller } = tower;
	const nested = controller && (await liveTerminals(ctx.run)).get(controller.terminal)?.state === "live";
	const rolePath = p.flightRole(flight.id);
	const template = fs.readFileSync(path.join(ctx.install, FLIGHT_TEMPLATE), "utf8");
	fs.writeFileSync(rolePath, flightRole(template, flight, launch));
	// hc takes a name of at most 32 characters of a-z0-9-_.: the id whole, then as much of the title's words as fit.
	const slug = flight.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
	const name = (slug ? `${flight.id}-${slug}` : flight.id).slice(0, 32).replace(/-$/, "");
	const pick = flight.effort && EFFORT_ROLES[flight.effort];
	// The role is named only when omp's settings have it, as controller.sh does: omp stops on `--model=@<role>` when nobody set it.
	const choose = pick ? `case "$(omp config get modelRoles --json 2> /dev/null)" in *'"${pick.role}":'*) effort_flag=--model=@${pick.role} ;; *) effort_flag=--thinking=${pick.thinking} ;; esac; ` : "";
	await store.revokeFlightToken(tower.space, flight.id);
	const serverEnv = store.mode === "server" ? store.serverEnvForLaunch(store.flightTokenPath(tower.space, flight.id)) : undefined;
	const urlVar = serverEnv && SERVER_URL_FILE_ENV in serverEnv ? SERVER_URL_FILE_ENV : SERVER_URL_ENV;
	const serverPrefix = serverEnv ? `unset ${ADMIN_TOKEN_FILE_ENV}; ${urlVar}="\${12}" ${TOKEN_FILE_ENV}="\${13}" ` : "";
	const serverArgs = serverEnv ? [serverEnv[urlVar], serverEnv[TOKEN_FILE_ENV]] : [];
	// `$$` is omp's pid only because this shell `exec`s omp: a launch that keeps the shell, or a launcher that spawns the real omp, makes every session of it do nothing (AIRPORT_PID in docs/refs/how-the-halves-meet.md).
	const line = `${choose}${serverPrefix}AIRPORT_ROLE=flight AIRPORT_PID=$$ AIRPORT_HOME="$4" AIRPORT_SPACE="$5" AIRPORT_FLIGHT="$2" AIRPORT_REPO="$7" AIRPORT_REPO_LABEL="$8" AIRPORT_MAIN="$9" AIRPORT_FLIGHT_TITLE="\${11}" exec omp${launch.restart === "continued" ? " --continue" : ""}${pick ? ' "$effort_flag"' : ""} --config "$3" --system-prompt-template "\${10}" --extension "$6" --extension "\${6%/*/*}/flight/index.ts" --plugin-dir "\${6%/*/*/*}/prompts" "$1"`;
	const recordedSub = launch.worktree && flight.copy.subfolder ? path.join(launch.worktree, flight.copy.subfolder) : undefined;
	const cwd = store.mode === "server" && launch.worktree
		? recordedSub
			? fs.existsSync(recordedSub) && fs.statSync(recordedSub).isDirectory()
				? recordedSub
				: launch.worktree
			: flight.copy.kind !== undefined || launch.restart === "continued"
				? launch.worktree
				: nestedLaunchCwd(serverPlaceKey(tower), flight.repo.main, launch.worktree)
		: (launch.worktree ?? launch.main);
	const { address } = await spaced(ctx, flight.id, () =>
		hcJson<{ address: string }>(ctx.run, [
			"run", "--bg", "--json", "--outlive-parent", "--no-notify",
			...(nested ? ["--parent", controller.terminal] : []),
			"--name", name, "--cwd", cwd, "--label", `flight=${flight.id}`,
			"--", ctx.shell, "-lic", line, "flight", flightCharter(flight, launch), flight.id, path.join(ctx.install, "omp-session", "flight", "flight.yml"),
			ctx.home, tower.space, path.join(ctx.install, "omp-session", "shared", "extension.ts"), store.mode === "server" ? serverPlaceKey(tower) : flight.repo.key, store.mode === "server" ? tower.label : flight.repo.label, flight.repo.main, rolePath, flight.title,
			...serverArgs,
		]),
	);
	const session = sessionName(tower.space, flight.id, address);
	let exited = false;
	try {
		await store.mintFlightToken(tower.space, flight.id, address);
		const waited = await hcJson<{ reason?: string; exit_code?: number }>(ctx.run, ["wait", address, "--timeout", "5", "--json"]);
		exited = waited.reason === "exit";
		// The kind is the airport's own (hc's kinds use underscores), so a failing hc call is never taken for omp's early exit.
		if (exited) {
			// hc keeps a finished terminal's text until `endTerminal` removes it and hands over all of it whatever `--lines` says (the scroll trap of a live terminal does not apply: nothing is left to scroll), so the last lines are cut here.
			const printed = await hcJson<{ text?: string }>(ctx.run, ["read", address, "--lines", "20", "--json"]).then(read => read.text?.trim().split("\n").slice(-20).join("\n"), () => undefined);
			throw new AirportError(`flight ${flight.id} did not start (exit ${waited.exit_code})${printed ? `: ${printed}` : ""}`, "did-not-start");
		}
		// A continued session that has reported its worktree by now is checked here, one that reports it later when work is handed to it
		// (`liveFlight`): another start may have gone into the same worktree since the check before the launch. A copy made for a launch is
		// no other flight's.
		const worktree = launch.restart === "continued" ? (await store.sessionRow(tower.space, session))?.worktree : undefined;
		if (worktree && !isMain(flight, worktree)) {
			const others = await othersInWorktree(ctx, store, tower, flight, worktree);
			if (others.length > 0) throw new AirportError(`flight ${flight.id} did not start: it went back into ${worktree}, the worktree of ${others.join(", ")}; bring it to the user`);
		}
		await record({ ...flight, terminal: address, launched: ctx.now() });
	} catch (error) {
		const left = await endTerminal(ctx, address);
		let revokeError: string | undefined;
		try {
			await store.revokeFlightToken(tower.space, flight.id);
		} catch (err) {
			revokeError = err instanceof Error ? err.message : String(err);
		}
		const revokeNote = revokeError ? `; token could not be revoked (${revokeError})` : "";
		// A session that may still run can claim under its name after a release: nothing is released while its terminal could not be ended (the next `status` puts it back once the terminal is gone).
		if (left && !exited) throw new AirportError(`${error instanceof Error ? error.message : String(error)}; terminal ${address} may still run: it could not be ended (${left}); end it in Herdr${revokeNote}`, "still-running");
		await store.releaseAllTickets(tower.space, session, controllerName(tower.space), "the flight did not start", ctx.now());
		if (revokeError) throw new AirportError(`${error instanceof Error ? error.message : String(error)}${revokeNote}`);
		throw error;
	}
	return address;
}
