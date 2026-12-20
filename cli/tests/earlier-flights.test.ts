import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli, type CliFixture, type CliTarget } from "../../testing/cli-spec.ts";

const tempDirs: string[] = [];
const mkTemp = (tag: string): string => {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `airport-ef-spec-${tag}-`)));
	tempDirs.push(dir);
	return dir;
};

afterEach(async () => {
	await cleanupCliFixtures();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function withTempInstall(target: CliTarget): CliTarget {
	const install = mkTemp("install");
	fs.mkdirSync(path.join(install, "prompts/templates"), { recursive: true });
	fs.writeFileSync(path.join(install, "prompts/templates/CONTROLLER_TEMPLATE.md"), "controller of {{label}}\n{{scope}}\n");
	fs.mkdirSync(path.join(install, "bin"), { recursive: true });
	const bin = path.join(install, "bin/airport");
	fs.copyFileSync(target.cmd[0], bin);
	fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
	return { name: "rust", cmd: [bin] };
}

async function seedEarlierTower(
	f: CliFixture,
	id: string,
	flightId: string,
	flightTerm: string,
) {
	const api = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	f.world.terminals.set(flightTerm, {
		state: "live",
		cwd: f.repo,
		argv: ["omp"],
		labels: { flight: flightId },
		status: { app: "omp", state: "idle" },
		foreground: { name: "omp", cwd: f.repo, argv: ["omp"] },
		parent: null,
		name: flightId,
	});
	await api.agents.createTower({
		id,
		place_key: f.placeKey,
		place_path: f.repo,
		repo_label: "alpha",
		controller_terminal_key: `controller:${id}`,
	});
	await api.agents.updateTower(id, {
		label: "alpha",
		folder: f.repo,
		space_folder: f.repo,
		repo: { key: f.placeKey, label: "alpha", main: f.repo, folder: null },
		controller: { terminal: `t-ctrl-${id}`, tab: `tb-${id}`, since: 1_000, launched: 1_000 },
	});
	await api.agents.upsertFlight(id, flightId, {
		id: flightId,
		title: `Work ${flightId}`,
		charter: "Charter",
		repo: { key: f.placeKey, label: "alpha", main: f.repo, folder: null },
		terminal: flightTerm,
		launched: 1_000,
		copy: { kind: "full", path: f.repo, branch: `b-${flightId}`, base: "main", subfolder: null, custom: null },
	});
	const ctrlTok = await api.http.mintToken({
		role: "controller",
		tower_id: id,
		flight_id: null,
		terminal_key: `controller:${id}`,
	});
	const pilotTok = await api.http.mintToken({
		role: "pilot",
		tower_id: id,
		flight_id: flightId,
		terminal_key: flightTerm,
	});
	const ctrl = createClient({ baseUrl: f.server!.url, tokenFile: ctrlTok.token_file });
	const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotTok.token_file });
	const ticket = await ctrl.tickets.create({
		place_key: f.placeKey,
		place_label: "alpha",
		title: `Ticket for ${flightId}`,
		body: "Body",
	});
	await ctrl.tickets.postUpdate(ticket.id, { state: "ready", text: "" });
	await pilot.tickets.postUpdate(ticket.id, { state: "claimed", text: "" });
	const marker = path.join(path.dirname(f.repo), "state", "spaces", id, "gone-since");
	fs.mkdirSync(path.dirname(marker), { recursive: true });
	fs.writeFileSync(marker, "1000");
	return { ticketId: ticket.id, marker };
}

describeCli("airport earlier-flights sweep CLI specs", target => {
	test("flight status and unreadable hc ls leave gone earlier tower untouched; controller status and open tower close gone flights and spare listed ones", async () => {
		const f = await createCliFixture({ server: true });
		const runTarget = withTempInstall(target);
		const api = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });

		// Create listed local successor workspace `sp-new` via `open tower`.
		const spNew = f.world.space("sp-new", f.repo);
		f.world.shown = { space: "sp-new", tab: spNew.tabs[0].id };
		expect((await f.run(runTarget, ["open", "tower"])).code).toBe(0);
		const newTower = await api.agents.getTower("sp-new");

		// Seed gone earlier tower `sp-old` + still-listed tower `sp-still`.
		const old = await seedEarlierTower(f, "sp-old", "f-gone", "tf-gone");
		const still = await seedEarlierTower(f, "sp-still", "f-keep", "tf-keep");
		f.world.space("sp-still", f.repo);

		// 1a. `status` run as a flight must stay read-only: sp-old flight, ticket, and marker untouched.
		const mintedFlight = await api.http.mintToken({
			role: "pilot",
			tower_id: "sp-new",
			flight_id: "f-caller",
			terminal_key: "flight:sp-new:f-caller",
		});
		const asFlight = await f.run(runTarget, ["status"], {
			env: {
				AIRPORT_SPACE: "sp-new",
				AIRPORT_FLIGHT: "f-caller",
				AIRPORT_TOKEN_FILE: mintedFlight.token_file,
			},
		});
		expect(asFlight.code).toBe(0);
		expect((await api.agents.listFlights("sp-old")).map(fl => fl.id)).toEqual(["f-gone"]);
		expect((await api.tickets.get(old.ticketId)).ticket.state).toBe("claimed");
		expect(fs.readFileSync(old.marker, "utf8")).toBe("1000");

		// 1b. `status` when `hc ls` fails (while `herdr-app ls` succeeds) exits 0 and leaves sp-old untouched.
		const badHcBin = mkTemp("bad-hc");
		const realBin = path.join(path.dirname(f.repo), "bin");
		fs.writeFileSync(
			path.join(badHcBin, "hc"),
			`#!/bin/sh\nif [ "$1" = "ls" ]; then echo "hc down" >&2; exit 1; fi\nexec "${path.join(realBin, "hc")}" "$@"\n`,
			{ mode: 0o755 },
		);
		const ctrlEnv = {
			AIRPORT_ROLE: "controller",
			AIRPORT_SPACE: "sp-new",
			HC_TERMINAL_ID: newTower.controller!.terminal,
		};
		const hcFail = await f.run(runTarget, ["status"], {
			env: {
				...ctrlEnv,
				PATH: `${badHcBin}:${realBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
			},
		});
		expect({ code: hcFail.code, stderr: hcFail.stderr }).toEqual({ code: 0, stderr: "" });
		expect((await api.agents.listFlights("sp-old")).map(fl => fl.id)).toEqual(["f-gone"]);
		expect((await api.tickets.get(old.ticketId)).ticket.state).toBe("claimed");
		expect(fs.readFileSync(old.marker, "utf8")).toBe("1000");

		// 2a. Plain-terminal `status` closes `sp-old`'s flight (ticket back to ready with workspace-gone text,
		// flight removed, marker cleared) and spares still-listed `sp-still`'s flight (clearing its stale marker).
		const plainStatus = await f.run(runTarget, ["status"], { env: { HC_TERMINAL_ID: newTower.controller!.terminal } });
		expect(plainStatus.code).toBe(0);
		expect(await api.agents.listFlights("sp-old")).toEqual([]);
		const oldTicket = await api.tickets.get(old.ticketId);
		expect(oldTicket.ticket.state).toBe("ready");
		expect(oldTicket.updates.some(e => e.text?.includes("its tower's workspace is gone"))).toBe(true);
		expect(fs.existsSync(old.marker)).toBe(false);
		expect((await api.agents.listFlights("sp-still")).map(fl => fl.id)).toEqual(["f-keep"]);
		expect(fs.existsSync(still.marker)).toBe(false);

		// 2b. `open tower` also runs the sweep outside the lock and closes a gone earlier tower's flight.
		expect(newTower.controller).toBeDefined();
		const old2 = await seedEarlierTower(f, "sp-old2", "f-gone2", "tf-gone2");
		const openRes = await f.run(runTarget, ["open", "tower"]);
		expect(openRes.code).toBe(0);
		expect(await api.agents.listFlights("sp-old2")).toEqual([]);
		const old2Ticket = await api.tickets.get(old2.ticketId);
		expect(old2Ticket.ticket.state).toBe("ready");
		expect(old2Ticket.updates.some(e => e.text?.includes("its tower's workspace is gone"))).toBe(true);
		expect(fs.existsSync(old2.marker)).toBe(false);
	}, 20_000);
});
