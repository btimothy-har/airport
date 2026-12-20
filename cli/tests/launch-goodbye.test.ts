import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli, type CliTarget } from "../../testing/cli-spec.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	await cleanupCliFixtures();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function withTempInstall(target: CliTarget): { target: CliTarget; install: string } {
	const install = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-goodbye-install-")));
	tempDirs.push(install);
	fs.mkdirSync(path.join(install, "prompts/templates"), { recursive: true });
	fs.writeFileSync(path.join(install, "prompts/templates/FLIGHT_TEMPLATE.md"), "flight {{flight}} of {{tower}} {{where}}\n");
	fs.mkdirSync(path.join(install, "bin"), { recursive: true });
	const bin = path.join(install, "bin/airport");
	fs.copyFileSync(target.cmd[0], bin);
	fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
	return { target: { name: "rust", cmd: [bin] }, install };
}

function makeStubOmp(scriptBody: string): string {
	const bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-stub-omp-")));
	tempDirs.push(bin);
	const ompPath = path.join(bin, "omp");
	fs.writeFileSync(ompPath, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
	return bin;
}

async function launchFlightForTest(target: CliTarget, id: string) {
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
		controller: { terminal: ctrlTerm, tab: sp.tabs[0].id, since: 1000, launched: 1000 },
	});
	const wrapped = withTempInstall(target);
	const created = await f.run(wrapped.target, ["new"], {
		env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm },
		stdin: JSON.stringify({ id, title: "Test goodbye", charter: "Check exit" }),
	});
	expect(created.code).toBe(0);
	const fl = (await admin.agents.listFlights("sp1")).find(x => x.id === id)!;
	const run = f.world.runs()[0];
	const shArgs = run.argv.slice(2); // <line>, "flight", $1..$13
	const tokenText = fs.readFileSync(shArgs[14], "utf8").trim(); // $13 is index 14 (0=line, 1="flight", 2=$1 ... 14=$13)
	return { f, admin, fl, shArgs, tokenText };
}

describeCli("flight launch post-exit goodbye", target => {
	test("SIGKILL of stand-in omp marks the session ended immediately, keeps exact AIRPORT_PID, and never embeds token text", async () => {
		const { f, admin, fl, shArgs, tokenText } = await launchFlightForTest(target, "kill-10001");
		const line = shArgs[0];
		expect(line).not.toContain(tokenText);
		expect(line).toContain("curl -sS --max-time 2 -K -");

		const infoFile = path.join(path.dirname(shArgs[14]), "omp-info.txt");
		const stubBin = makeStubOmp([
			`printf '%s|%s|%s\\n' "$$" "$AIRPORT_PID" "$AIRPORT_RUN_ID" > "${infoFile}"`,
			`_url=$(cat "$AIRPORT_SERVER_URL_FILE")`,
			`_tok=$(cat "$AIRPORT_TOKEN_FILE")`,
			`printf 'header = "Authorization: Bearer %s"\\n' "$_tok" | curl -sS -K - -X POST -H 'Content-Type: application/json' -d "{\\"key\\":\\"sp1/${fl.id}@${fl.terminal}\\",\\"terminal\\":\\"${fl.terminal}\\",\\"run_id\\":\\"$AIRPORT_RUN_ID\\"}" "\${_url%/}/api/v1/towers/sp1/sessions" >/dev/null`,
			`touch "${infoFile}.ready"`,
			`exec sleep 60`,
		].join("\n"));

		const proc = Bun.spawn(["/bin/sh", "-c", ...shArgs], {
			env: { PATH: `${stubBin}:/usr/bin:/bin`, HC_TERMINAL_ID: fl.terminal },
			stdout: "pipe",
			stderr: "pipe",
		});
		const deadline = Date.now() + 5000;
		while (!fs.existsSync(`${infoFile}.ready`) && Date.now() < deadline) await Bun.sleep(20);
		expect(fs.existsSync(`${infoFile}.ready`)).toBe(true);

		const [ompPidStr, airportPidStr, runId] = fs.readFileSync(infoFile, "utf8").trim().split("|");
		expect(ompPidStr).toBe(airportPidStr);
		expect(runId).toMatch(/^run_[0-9a-f]{16}$/);

		const sessKey = `sp1/${fl.id}@${fl.terminal}`;
		const before = (await admin.agents.listSessions("sp1", sessKey)).find(s => s.key === sessKey);
		expect(before?.run_id).toBe(runId);
		expect(before?.presence).not.toBe("ended");

		// SIGKILL the stand-in omp directly; outer shell must run post-exit goodbye and exit with 137.
		const killAt = Date.now();
		process.kill(Number(ompPidStr), "SIGKILL");
		const code = await proc.exited;
		const elapsed = Date.now() - killAt;
		const stderr = await new Response(proc.stderr).text();
		expect(code).toBe(137);
		expect(stderr).not.toContain("curl");
		expect(stderr).not.toContain(tokenText);
		expect(elapsed).toBeLessThan(2000);

		const after = (await admin.agents.listSessions("sp1", sessKey)).find(s => s.key === sessKey);
		expect(after).toMatchObject({ key: sessKey, run_id: runId, presence: "ended", ended_reason: "goodbye" });
	}, 30_000);

	test("clean exit after session's own goodbye is a silent no-op and returns 0", async () => {
		const { f, admin, fl, shArgs } = await launchFlightForTest(target, "clean-10002");
		const sessKey = `sp1/${fl.id}@${fl.terminal}`;
		const stubBin = makeStubOmp([
			`_url=$(cat "$AIRPORT_SERVER_URL_FILE")`,
			`_tok=$(cat "$AIRPORT_TOKEN_FILE")`,
			`printf 'header = "Authorization: Bearer %s"\\n' "$_tok" | curl -sS -K - -X POST -H 'Content-Type: application/json' -d "{\\"key\\":\\"${sessKey}\\",\\"terminal\\":\\"${fl.terminal}\\",\\"run_id\\":\\"$AIRPORT_RUN_ID\\"}" "\${_url%/}/api/v1/towers/sp1/sessions" >/dev/null`,
			`printf 'header = "Authorization: Bearer %s"\\n' "$_tok" | curl -sS -K - -X POST -H 'Content-Type: application/json' -d "{\\"run_id\\":\\"$AIRPORT_RUN_ID\\"}" "\${_url%/}/api/v1/towers/sp1/sessions/sp1%2F${fl.id}%40${fl.terminal}/goodbye" >/dev/null`,
			`exit 0`,
		].join("\n"));

		const proc = Bun.spawn(["/bin/sh", "-c", ...shArgs], {
			env: { PATH: `${stubBin}:/usr/bin:/bin`, HC_TERMINAL_ID: fl.terminal },
			stdout: "pipe",
			stderr: "pipe",
		});
		const code = await proc.exited;
		const stdout = await new Response(proc.stdout).text();
		const stderr = await new Response(proc.stderr).text();
		expect(code).toBe(0);
		expect(stdout).toBe("");
		expect(stderr).toBe("");
		const after = (await admin.agents.listSessions("sp1", sessKey)).find(s => s.key === sessKey);
		expect(after).toMatchObject({ key: sessKey, presence: "ended", ended_reason: "goodbye" });
	}, 30_000);

	test("stale post-exit goodbye after run rotation / restart in place is a no-op and leaves the newer run intact", async () => {
		const { f, admin, fl, shArgs } = await launchFlightForTest(target, "rot-10003");
		const sessKey = `sp1/${fl.id}@${fl.terminal}`;
		const infoFile = path.join(path.dirname(shArgs[14]), "rot-info.txt");
		const stubBin = makeStubOmp([
			`printf '%s|%s\\n' "$$" "$AIRPORT_RUN_ID" > "${infoFile}"`,
			`_url=$(cat "$AIRPORT_SERVER_URL_FILE")`,
			`_tok=$(cat "$AIRPORT_TOKEN_FILE")`,
			`printf 'header = "Authorization: Bearer %s"\\n' "$_tok" | curl -sS -K - -X POST -H 'Content-Type: application/json' -d "{\\"key\\":\\"${sessKey}\\",\\"terminal\\":\\"${fl.terminal}\\",\\"run_id\\":\\"$AIRPORT_RUN_ID\\"}" "\${_url%/}/api/v1/towers/sp1/sessions" >/dev/null`,
			`touch "${infoFile}.ready"`,
			`exec sleep 60`,
		].join("\n"));

		const proc = Bun.spawn(["/bin/sh", "-c", ...shArgs], {
			env: { PATH: `${stubBin}:/usr/bin:/bin`, HC_TERMINAL_ID: fl.terminal },
			stdout: "pipe",
			stderr: "pipe",
		});
		const deadline = Date.now() + 5000;
		while (!fs.existsSync(`${infoFile}.ready`) && Date.now() < deadline) await Bun.sleep(20);
		const [ompPidStr, oldRunId] = fs.readFileSync(infoFile, "utf8").trim().split("|");

		// Simulate a newer run registered on the same session key (restart in place or rotation).
		const newerRunId = "run_ffffffffffffffff";
		await admin.agents.registerSession("sp1", { key: sessKey, terminal: fl.terminal, run_id: newerRunId });

		process.kill(Number(ompPidStr), "SIGKILL");
		expect(await proc.exited).toBe(137);
		const after = (await admin.agents.listSessions("sp1", sessKey)).find(s => s.key === sessKey);
		expect(after?.run_id).toBe(newerRunId);
		expect(after?.run_id).not.toBe(oldRunId);
		expect(after?.presence).not.toBe("ended");
	}, 30_000);

	test("server down on exit still returns omp's own exit code within 2 s with no error output", async () => {
		const { f, fl, shArgs } = await launchFlightForTest(target, "down-10004");
		await f.server!.stop();
		const stubBin = makeStubOmp("exit 42");

		const start = Date.now();
		const proc = Bun.spawn(["/bin/sh", "-c", ...shArgs], {
			env: { PATH: `${stubBin}:/usr/bin:/bin`, HC_TERMINAL_ID: fl.terminal },
			stdout: "pipe",
			stderr: "pipe",
		});
		const code = await proc.exited;
		const elapsed = Date.now() - start;
		const stdout = await new Response(proc.stdout).text();
		const stderr = await new Response(proc.stderr).text();
		expect(code).toBe(42);
		expect(stdout).toBe("");
		expect(stderr).toBe("");
		expect(elapsed).toBeLessThan(2000);
	}, 30_000);
});
