import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { type CliFixture, type CliTarget, cleanupCliFixtures, createCliFixture, describeCli, startAckStream } from "../../testing/cli-spec.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	await cleanupCliFixtures();
	while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function mkTempDir(prefix: string): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

function withTempInstall(target: CliTarget): CliTarget {
	const install = mkTempDir("airport-caller-install-");
	fs.mkdirSync(path.join(install, "prompts/templates"), { recursive: true });
	fs.writeFileSync(path.join(install, "prompts/templates/FLIGHT_TEMPLATE.md"), "flight {{flight}} of {{tower}} {{where}}\n");
	fs.mkdirSync(path.join(install, "bin"), { recursive: true });
	const bin = path.join(install, "bin/airport");
	fs.copyFileSync(target.cmd[0], bin);
	fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
	return { name: "rust", cmd: [bin] };
}

async function setupTower(f: CliFixture) {
	const sp = f.world.space("sp1", f.repo);
	const ctrlTerm = sp.tabs[0].terminals[0];
	const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	const tower = await admin.agents.createTower({ workspace_id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	const towerId = tower.id;
	await admin.agents.updateTower(towerId, {
		label: "alpha", folder: f.repo, space_folder: f.repo,
		repo: { key: f.placeKey, label: "alpha", main: f.repo },
		controller: { terminal: ctrlTerm, tab: sp.tabs[0].id, since: 1000, launched: 1000 },
	});
	return { sp, ctrlTerm, admin, towerId };
}

describeCli("caller-token selection", target => {
	test("controller session runs every controller command with human-token unreadable and admin token unset", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, admin, towerId } = await setupTower(f);
		const customWt = mkTempDir("airport-caller-wt-");
		await admin.places.set({ folder: f.placeKey, worktree_folder: customWt });

		// Existing flight with a registered session, ack stream, and held flight plan.
		const owlTerm = f.world.shell(f.repo);
		f.world.setState(owlTerm, "live", "idle");
		f.world.terminal(owlTerm).status = { app: "omp", state: "idle" };
		await admin.agents.upsertFlight(towerId, "owl-1", {
			id: "owl-1",
			title: "Existing flight",
			charter: "Work",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal: owlTerm,
			launched: Date.now() - 10_000,
			copy: { kind: "full", path: `${f.repo}-owl-1`, branch: "wt/owl-1", base: "refs/heads/main" },
		});
		const owlMint = await admin.http.mintToken({
			role: "pilot",
			tower_id: towerId,
			flight_id: "owl-1",
			terminal_key: owlTerm,
		});
		const owlClient = createClient({ baseUrl: f.server!.url, tokenFile: owlMint.token_file });
		await owlClient.agents.registerSession(towerId, { key: `${towerId}/owl-1@${owlTerm}`, terminal: owlTerm });
		await owlClient.agents.updateSession(towerId, `${towerId}/owl-1@${owlTerm}`, {
			terminal: owlTerm,
			worktree: `${f.repo}-owl-1`,
			omp_session_id: "omp-99999",
		});
		const plan = await owlClient.plans.create({
			omp_session_id: "omp-99999",
			base: "main",
			objectives: ["Ship feature"],
			tickets: [99999],
			steps: [
				{ id: "build", kind: "build", goal: "Build it", criteria: ["tests pass"] },
				{ id: "review", kind: "review", goal: "Review diff", criteria: [] },
			],
		});
		await owlClient.plans.act(plan.id, { by: "pilot", act: { op: "start", id: "build" } });
		await owlClient.plans.act(plan.id, {
			by: "pilot",
			act: { op: "criteria", id: "build", criteria: ["tests pass", "fmt clean"], reason: "add fmt" },
		});

		const ticket = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Ready work", body: "Details" });
		await admin.tickets.postUpdate(ticket.id, { state: "ready", text: "ready" });

		const ctrlMint = await admin.http.mintToken({ role: "controller", tower_id: towerId, flight_id: null, terminal_key: ctrlTerm });
		const ctrlTokenFile = path.join(mkTempDir("airport-caller-ctrl-"), "controller.token");
		fs.copyFileSync(ctrlMint.token_file, ctrlTokenFile);
		fs.chmodSync(ctrlTokenFile, 0o600);
		const emptyXdg = mkTempDir("airport-caller-xdg-");

		const ctrlEnv = {
			AIRPORT_TOKEN_FILE: ctrlTokenFile, AIRPORT_ROLE: "controller", AIRPORT_SPACE: towerId,
			HC_TERMINAL_ID: ctrlTerm, AIRPORT_ADMIN_TOKEN_FILE: "", XDG_CONFIG_HOME: emptyXdg,
		};
		const wrapped = withTempInstall(target);
		const ctrlClient = createClient({ baseUrl: f.server!.url, tokenFile: ctrlTokenFile });
		const ack = startAckStream(owlClient, owlTerm, "idle_started", towerId);
		await ack.ready;

		fs.chmodSync(f.server!.humanTokenFile, 0o000);
		try {
			const created = await f.run(wrapped, ["new"], {
				env: ctrlEnv,
				stdin: JSON.stringify({ id: "kestrel-99999", title: "Fix parser", charter: "Ship it" }),
			});
			expect(created.code).toBe(0);
			expect(created.stderr).toBe("");

			const status = await f.run(target, ["status"], { env: ctrlEnv });
			expect(status.code).toBe(0);
			expect(status.stderr).toBe("");
			expect(status.stdout).toContain("kestrel-99999");

			const sessions = await f.run(target, ["sessions"], { env: ctrlEnv });
			expect(sessions.code).toBe(0);
			expect(sessions.stderr).toBe("");

			const placeShow = await f.run(target, ["place", "show"], { env: ctrlEnv });
			expect(placeShow.code).toBe(0);
			expect(placeShow.stderr).toBe("");
			expect(placeShow.stdout).toContain(customWt);

			const assigned = await f.run(target, ["assign", "owl-1", String(ticket.id)], { env: ctrlEnv });
			expect(assigned.code).toBe(0);
			expect(assigned.stderr).toBe("");

			const sent = await f.run(target, ["send", "owl-1", "check status"], { env: ctrlEnv });
			expect(sent.code).toBe(0);
			expect(sent.stderr).toBe("");

			const shownPlan = await f.run(target, ["flightplan", "show", "owl-1"], { env: ctrlEnv });
			expect(shownPlan.code).toBe(0);
			expect(shownPlan.stderr).toBe("");
			expect(shownPlan.stdout).toContain("hold 1:");

			const answeredPlan = await f.run(target, ["flightplan", "approve", "owl-1", "1"], { env: ctrlEnv });
			expect(answeredPlan.stderr).toBe("");
			expect(answeredPlan.code).toBe(0);
			const afterPlan = await f.run(target, ["flightplan", "show", "owl-1"], { env: ctrlEnv });
			expect(afterPlan.code).toBe(0);
			expect(afterPlan.stdout).not.toContain("hold 1:");
			const parked = await f.run(target, ["park"], { env: ctrlEnv });
			expect(parked.code).toBe(1);
			expect(parked.stderr).toBe("park is a flight's command: a tower's terminal is a tab\n");

			const kestrel = (await ctrlClient.agents.listFlights(towerId)).find(fl => fl.id === "kestrel-99999");
			expect(kestrel).toBeDefined();
			f.world.setState(kestrel!.terminal, "finished", "idle");

			const restarted = await f.run(wrapped, ["start", "kestrel-99999"], { env: ctrlEnv });
			expect(restarted.code).toBe(0);
			expect(restarted.stderr).toBe("");

			const closed = await f.run(target, ["close", "kestrel-99999"], { env: ctrlEnv });
			expect(closed.code).toBe(0);
			expect(closed.stderr).toBe("");
			expect((await ctrlClient.agents.listFlights(towerId)).some(fl => fl.id === "kestrel-99999")).toBe(false);
		} finally {
			ack.stop();
			fs.chmodSync(f.server!.humanTokenFile, 0o600);
		}
	}, 45_000);

	test("pilot session cannot mint, revoke, or run human-only commands even with env guards cleared", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, admin, towerId } = await setupTower(f);
		const owlTerm = f.world.shell(f.repo);
		f.world.setState(owlTerm, "finished", "idle");
		await admin.agents.upsertFlight(towerId, "owl-1", {
			id: "owl-1", title: "Existing flight", charter: "Work",
			repo: { key: f.placeKey, label: "alpha", main: f.repo }, terminal: owlTerm, launched: 1000,
			copy: { kind: "full", path: f.repo, branch: "wt/owl-1", base: "refs/heads/main" },
		});
		const pilotMint = await admin.http.mintToken({ role: "pilot", tower_id: towerId, flight_id: "owl-1", terminal_key: owlTerm });

		const customHome = mkTempDir("airport-caller-pilot-home-");
		const spaceDir = path.join(customHome, "spaces", towerId);
		fs.mkdirSync(spaceDir, { recursive: true });
		fs.writeFileSync(path.join(spaceDir, "flight-owl-1.token-id"), `${pilotMint.token_id}\n`);

		const pilotEnv = {
			AIRPORT_HOME: customHome, AIRPORT_TOKEN_FILE: pilotMint.token_file, AIRPORT_SPACE: towerId,
			HC_TERMINAL_ID: ctrlTerm, AIRPORT_FLIGHT: "", AIRPORT_ROLE: "", OMPCODE: "",
		};
		const wrapped = withTempInstall(target);

		const newRes = await f.run(wrapped, ["new"], {
			env: pilotEnv,
			stdin: JSON.stringify({ id: "kestrel-99999", title: "Mint attempt", charter: "Should fail" }),
		});
		expect(newRes.code).toBe(1);
		expect(newRes.stderr).toContain("pilots cannot read place settings");

		const closeRes = await f.run(target, ["close", "owl-1"], { env: pilotEnv });
		expect(closeRes.code).toBe(1);
		expect(closeRes.stderr).toContain("pilots cannot revoke tokens");

		const placeListRes = await f.run(target, ["place", "list"], { env: pilotEnv });
		expect(placeListRes.code).toBe(1);
		expect(placeListRes.stderr).toContain("only human tokens can list place settings");

		const releaseRes = await f.run(target, ["tower", "release", f.repo], { env: pilotEnv });
		expect(releaseRes.code).toBe(1);
		expect(releaseRes.stderr).toContain("only human tokens can list folder claims");

		f.world.shown = { space: "sp1", tab: f.world.spaces.find(s => s.id === "sp1")!.tabs[0].id };
		const openTowerRes = await f.run(wrapped, ["open", "tower"], { env: pilotEnv });
		expect(openTowerRes.code).toBe(1);
		expect(openTowerRes.stderr).toContain("only human tokens can list");

		// Real server refuses pilot token on POST /api/v1/tokens directly (cli `new` hits places/resolve 403 earlier).
		const pilotTok = fs.readFileSync(pilotMint.token_file, "utf8").trim();
		const mintResp = await fetch(`${f.server!.url}/api/v1/tokens`, {
			method: "POST",
			headers: { authorization: `Bearer ${pilotTok}`, "content-type": "application/json" },
			body: JSON.stringify({ role: "pilot", tower_id: towerId, flight_id: "kestrel-99999", terminal_key: "t9" }),
		});
		expect(mintResp.status).toBe(403);
		expect(await mintResp.text()).toContain("pilots cannot mint tokens");
	}, 30_000);

	test("controller mint maps older-server 403 human role required to upgrade hint", async () => {
		const f = await createCliFixture({ server: false });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const tokenDir = mkTempDir("airport-caller-old-srv-");
		const ctrlTokenFile = path.join(tokenDir, "controller.token");
		const pilotTokenFile = path.join(tokenDir, "pilot.token");
		fs.writeFileSync(ctrlTokenFile, "ctrl-test-token\n", { mode: 0o600 });
		fs.writeFileSync(pilotTokenFile, "pilot-test-token\n", { mode: 0o600 });
		const mock = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				const pathname = new URL(req.url).pathname;
				const tower = {
					id: "sp1", workspace_id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha",
					label: "alpha", folder: f.repo, space_folder: f.repo, reports_enabled: false,
					repo: { key: f.placeKey, label: "alpha", main: f.repo },
					controller: { terminal: ctrlTerm, tab: sp.tabs[0].id, since: 1000, launched: 1000 },
					created_at: 1000, updated_at: 1000,
				};
				if (req.method === "GET" && pathname === "/api/v1/towers") return Response.json({ towers: [tower] });
				if (req.method === "GET" && pathname === "/api/v1/towers/sp1") return Response.json(tower);
				if (req.method === "GET" && pathname === "/api/v1/towers/sp1/flights") return Response.json({ flights: [] });
				if (req.method === "GET" && pathname === "/api/v1/tickets") return Response.json({ tickets: [] });
				if (req.method === "GET" && pathname === "/api/v1/places/resolve") return Response.json({ place: null });
				if (req.method === "DELETE" && pathname === "/api/v1/towers/sp1/sessions") return new Response(null, { status: 204 });
				if (req.method === "POST" && pathname === "/api/v1/tickets/release-all") return Response.json({ tickets: [] });
				if (req.method === "POST" && pathname === "/api/v1/tokens") {
					const msg = req.headers.get("authorization") === "Bearer pilot-test-token"
						? "pilots cannot mint tokens"
						: "human role required";
					return Response.json({ error: "forbidden", message: msg }, { status: 403 });
				}
				return Response.json({ error: "not_found", message: `unexpected ${req.method} ${pathname}` }, { status: 404 });
			},
		});

		try {
			const wrapped = withTempInstall(target);
			const baseEnv = {
				AIRPORT_SERVER_URL: `http://127.0.0.1:${mock.port}`,
				AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm, AIRPORT_ADMIN_TOKEN_FILE: "",
			};
			const ctrlRes = await f.run(wrapped, ["new"], {
				env: { ...baseEnv, AIRPORT_TOKEN_FILE: ctrlTokenFile, AIRPORT_ROLE: "controller" },
				stdin: JSON.stringify({ id: "kestrel-99999", title: "Fix parser", charter: "Ship it" }),
			});
			expect(ctrlRes.code).toBe(1);
			expect(ctrlRes.stderr).toContain("server refused token operation (human role required): upgrade and restart airport-server");

			const pilotRes = await f.run(wrapped, ["new"], {
				env: { ...baseEnv, AIRPORT_TOKEN_FILE: pilotTokenFile, AIRPORT_ROLE: "", AIRPORT_FLIGHT: "", OMPCODE: "" },
				stdin: JSON.stringify({ id: "falcon-99999", title: "Mint attempt", charter: "Should fail" }),
			});
			expect(pilotRes.code).toBe(1);
			expect(pilotRes.stderr).toContain("pilots cannot mint tokens");
		} finally {
			mock.stop(true);
		}
	}, 30_000);

	test("plain-terminal person path reads canonical XDG_CONFIG_HOME/airport/human-token", async () => {
		const f = await createCliFixture({ server: true });
		const xdgDir = mkTempDir("airport-caller-canonical-xdg-");
		const cfgDir = path.join(xdgDir, "airport");
		fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
		const canonicalToken = path.join(cfgDir, "human-token");
		fs.copyFileSync(f.server!.humanTokenFile, canonicalToken);
		fs.chmodSync(canonicalToken, 0o600);

		fs.chmodSync(f.server!.humanTokenFile, 0o000);
		try {
			const res = await f.run(target, ["place", "list"], {
				env: { AIRPORT_ADMIN_TOKEN_FILE: "", AIRPORT_TOKEN_FILE: "", XDG_CONFIG_HOME: xdgDir },
			});
			expect(res.code).toBe(0);
			expect(res.stderr).toBe("");
		} finally {
			fs.chmodSync(f.server!.humanTokenFile, 0o600);
		}
	}, 30_000);
});
