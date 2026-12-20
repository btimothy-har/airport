import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli, type CliTarget } from "../../testing/cli-spec.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

afterEach(async () => {
	await cleanupCliFixtures();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function withTempInstall(target: CliTarget): CliTarget {
	const install = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-newgap-install-")));
	tempDirs.push(install);
	fs.mkdirSync(path.join(install, "prompts/templates"), { recursive: true });
	fs.writeFileSync(path.join(install, "prompts/templates/FLIGHT_TEMPLATE.md"), "flight {{flight}} of {{tower}} {{where}}\n");
	if (target.name === "rust") {
		fs.mkdirSync(path.join(install, "bin"), { recursive: true });
		const bin = path.join(install, "bin/airport");
		fs.copyFileSync(target.cmd[0], bin);
		fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
		return { name: "rust", cmd: [bin] };
	}
	const cliPath = path.resolve(REPO_ROOT, "program/cli/cli.ts");
	const code = `import { main, processIo } from ${JSON.stringify(cliPath)}; process.exitCode = await main(process.argv.slice(1), processIo(${JSON.stringify(install)}));`;
	return { name: "ts", cmd: [process.execPath, "-e", code, "--"] };
}

describeCli("airport new and ops gaps", target => {
	test("accepts max UTF-16 lengths, 24-char id, verbatim charter whitespace, skips hc ls without controller, and surfaces unreadable hc ls", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("Sp2", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "Sp2", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.agents.updateTower("Sp2", {
			label: "alpha",
			folder: f.repo,
			space_folder: f.repo,
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			controller: null,
		});

		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "Sp2", HC_TERMINAL_ID: ctrlTerm };
		const wrapped = withTempInstall(target);

		// 1. No controller on tower -> new calls no hc ls, accepts 24-char id, 40 astral title, verbatim charter.
		f.world.failHc("ls", "internal", "ls broken");
		const id24 = "a".repeat(24);
		const title40 = "😀".repeat(40);
		const charterWs = "\n  Keep this whitespace\n";
		const ok1 = await f.run(wrapped, ["new"], {
			env,
			stdin: JSON.stringify({ id: id24, title: `  ${title40}  `, charter: charterWs }),
		});
		expect(ok1.code).toBe(0);
		expect(f.world.ran("hc", "ls")).toEqual([]);
		const flights = await admin.agents.listFlights("Sp2");
		expect(flights[0]).toMatchObject({ id: id24, title: title40, charter: charterWs });

		// 2. Prefix id "a" is not a match for existing "aaaa..." and 4000-astral charter is stored whole.
		const charter4000 = "😀".repeat(4000);
		const ok2 = await f.run(wrapped, ["new"], {
			env,
			stdin: JSON.stringify({ id: "a", title: "a\u007fb\u0085c", charter: charter4000 }),
		});
		expect(ok2.code).toBe(0);
		const flA = (await admin.agents.listFlights("Sp2")).find(x => x.id === "a")!;
		expect(flA.title).toBe("a b c");
		expect(flA.charter).toBe(charter4000);

		// 3. Blank-around ids are refused with "no flight <id>" on both start and close.
		for (const badId of [" a", "a ", "a\n"]) {
			for (const op of ["start", "close"] as const) {
				const res = await f.run(wrapped, [op, badId], { env });
				expect(res.code).toBe(1);
				expect(res.stderr).toBe(`no flight ${badId}\n`);
			}
		}

		// 4. With a controller set, unreadable hc ls refuses new.
		await admin.agents.updateTower("Sp2", {
			label: "alpha",
			folder: f.repo,
			space_folder: f.repo,
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			controller: { terminal: ctrlTerm, tab: sp.tabs[0].id, since: 1_000, launched: 1_000 },
		});
		const lsFail = await f.run(wrapped, ["new"], {
			env,
			stdin: JSON.stringify({ id: "b", title: "T", charter: "C" }),
		});
		expect(lsFail.code).toBe(1);
		expect(lsFail.stderr).toContain("hc ls failed: ls broken");
	}, 45_000);

	test("reuses a closed flight's name once its held ticket is closed", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.agents.updateTower("sp1", {
			label: "alpha",
			folder: f.repo,
			space_folder: f.repo,
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			controller: null,
		});
		const ticket = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Work", body: "b" });
		await admin.tickets.postUpdate(ticket.id, { state: "ready", text: "ready" });
		const pilotTok = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "wren-10", terminal_key: "t8" });
		const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotTok.token_file });
		await pilot.tickets.postUpdate(ticket.id, { state: "claimed", text: "taking" });
		await admin.tickets.postUpdate(ticket.id, { state: "closed", closed_as: "completed", text: "done" });

		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
		const res = await f.run(withTempInstall(target), ["new"], {
			env,
			stdin: JSON.stringify({ id: "wren-10", title: "Reuse", charter: "Back again" }),
		});
		expect(res.code).toBe(0);
		expect(res.stdout).toMatch(/^started wren-10 · Reuse as t\d+\n$/);
	}, 30_000);
});
