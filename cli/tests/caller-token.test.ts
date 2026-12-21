import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { type CliFixture, type CliTarget, cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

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
	await admin.agents.createTower({ id: "sp1", workspace_id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	await admin.agents.updateTower("sp1", {
		label: "alpha", folder: f.repo, space_folder: f.repo,
		repo: { key: f.placeKey, label: "alpha", main: f.repo },
		controller: { terminal: ctrlTerm, tab: sp.tabs[0].id, since: 1000, launched: 1000 },
	});
	return { sp, ctrlTerm, admin };
}

describeCli("caller-token selection", target => {
	test("controller session runs place show with human-token unreadable and admin token unset", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, admin } = await setupTower(f);
		const customWt = mkTempDir("airport-caller-wt-");
		await admin.places.set({ folder: f.placeKey, worktree_folder: customWt });

		const ctrlMint = await admin.http.mintToken({ role: "controller", tower_id: "sp1", flight_id: null, terminal_key: ctrlTerm });
		const ctrlTokenFile = path.join(mkTempDir("airport-caller-ctrl-"), "controller.token");
		fs.copyFileSync(ctrlMint.token_file, ctrlTokenFile);
		fs.chmodSync(ctrlTokenFile, 0o600);
		const emptyXdg = mkTempDir("airport-caller-xdg-");

		const ctrlEnv = {
			AIRPORT_TOKEN_FILE: ctrlTokenFile, AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1",
			HC_TERMINAL_ID: ctrlTerm, AIRPORT_ADMIN_TOKEN_FILE: "", XDG_CONFIG_HOME: emptyXdg,
		};

		fs.chmodSync(f.server!.humanTokenFile, 0o000);
		try {
			const placeShow = await f.run(target, ["place", "show"], { env: ctrlEnv });
			expect(placeShow.code).toBe(0);
			expect(placeShow.stderr).toBe("");
			expect(placeShow.stdout).toContain(customWt);
		} finally {
			fs.chmodSync(f.server!.humanTokenFile, 0o600);
		}
	}, 45_000);

	test("pilot session cannot mint, revoke, or run human-only commands even with env guards cleared", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, admin } = await setupTower(f);
		const owlTerm = f.world.shell(f.repo);
		f.world.setState(owlTerm, "finished", "idle");
		await admin.agents.upsertFlight("sp1", "owl-1", {
			id: "owl-1", title: "Existing flight", charter: "Work",
			repo: { key: f.placeKey, label: "alpha", main: f.repo }, terminal: owlTerm, launched: 1000,
			copy: { kind: "full", path: f.repo, branch: "wt/owl-1", base: "refs/heads/main" },
		});
		const pilotMint = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "owl-1", terminal_key: owlTerm });

		const customHome = mkTempDir("airport-caller-pilot-home-");
		const spaceDir = path.join(customHome, "spaces", "sp1");
		fs.mkdirSync(spaceDir, { recursive: true });
		fs.writeFileSync(path.join(spaceDir, "flight-owl-1.token-id"), `${pilotMint.token_id}\n`);

		const pilotEnv = {
			AIRPORT_HOME: customHome, AIRPORT_TOKEN_FILE: pilotMint.token_file, AIRPORT_SPACE: "sp1",
			HC_TERMINAL_ID: ctrlTerm, AIRPORT_FLIGHT: "", AIRPORT_ROLE: "", OMPCODE: "",
		};
		const wrapped = withTempInstall(target);

		const placeListRes = await f.run(target, ["place", "list"], { env: pilotEnv });
		expect(placeListRes.code).toBe(1);
		expect(placeListRes.stderr).toContain("only human tokens can list place settings");

		const releaseRes = await f.run(target, ["tower", "release", f.repo], { env: pilotEnv });
		expect(releaseRes.code).toBe(1);
		expect(releaseRes.stderr).toContain("only human tokens can list folder claims");

		f.world.shown = { space: "sp1", tab: f.world.spaces.find(s => s.id === "sp1")!.tabs[0].id };
		const openTowerRes = await f.run(wrapped, ["open", "tower"], { env: pilotEnv });
		expect(openTowerRes.code).toBe(1);
		expect(openTowerRes.stderr).toContain("human token required");

		// Real server refuses pilot token on POST /api/v1/tokens directly (cli `new` hits places/resolve 403 earlier).
		const pilotTok = fs.readFileSync(pilotMint.token_file, "utf8").trim();
		const mintResp = await fetch(`${f.server!.url}/api/v1/tokens`, {
			method: "POST",
			headers: { authorization: `Bearer ${pilotTok}`, "content-type": "application/json" },
			body: JSON.stringify({ role: "pilot", tower_id: "sp1", flight_id: "kestrel-99999", terminal_key: "t9" }),
		});
		expect(mintResp.status).toBe(403);
		expect(await mintResp.text()).toContain("pilots cannot mint tokens");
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
