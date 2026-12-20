import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

const tempDirs: string[] = [];
const mkTemp = (tag: string): string => {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `airport-open-spec-${tag}-`)));
	tempDirs.push(dir);
	return dir;
};

afterEach(async () => {
	await cleanupCliFixtures();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeExe(dir: string, name: string, body: string): void {
	fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

describeCli("airport open and choose CLI specs", target => {
	test("open tickets and tickets-tab toggle popups, create or select the Tickets tab, focus, and refuse with no workspace", async () => {
		const f = await createCliFixture();
		for (const sub of ["tickets", "tickets-tab"]) {
			expect(await f.run(target, ["open", sub])).toEqual({
				code: 1,
				stdout: "",
				stderr: "open tickets needs a workspace\n",
			});
		}

		const sp = f.world.space("sp1", f.repo);
		sp.tabs.push({ id: "tb-lower", name: "tickets", terminals: [] });
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };

		// Case-sensitive: lowercase "tickets" does not count, so `open tickets` opens the popup.
		expect(await f.run(target, ["open", "tickets"])).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(f.world.overlays).toEqual(["airport-tickets"]);

		// `open tickets-tab` closes the popup, creates the Tickets tab, and focuses the mod.
		expect(await f.run(target, ["open", "tickets-tab"])).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(f.world.overlays).toEqual([]);
		const ticketsTab = sp.tabs.find(t => t.name === "Tickets");
		expect(ticketsTab).toBeDefined();
		expect(f.world.shown).toEqual({ space: "sp1", tab: ticketsTab!.id });
		expect(f.world.calls.at(-1)).toEqual(["herdr-app", "do", "airport-tickets.focus"]);

		// With the Tickets tab present and a popup showing, `open tickets` closes popup, selects tab, and focuses.
		f.world.overlays.push("airport-tickets");
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		expect(await f.run(target, ["open", "tickets"])).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(f.world.overlays).toEqual([]);
		expect(f.world.shown).toEqual({ space: "sp1", tab: ticketsTab!.id });
		expect(f.world.calls.at(-1)).toEqual(["herdr-app", "do", "airport-tickets.focus"]);

		// `open tickets-tab` selects the existing Tickets tab instead of making a second one.
		f.world.shown = { space: "sp1", tab: sp.tabs[0].id };
		expect(await f.run(target, ["open", "tickets-tab"])).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(sp.tabs.filter(t => t.name === "Tickets")).toHaveLength(1);
		expect(f.world.shown).toEqual({ space: "sp1", tab: ticketsTab!.id });
		expect(f.world.calls.at(-1)).toEqual(["herdr-app", "do", "airport-tickets.focus"]);
	});

	test("open yazi|lazygit launches, falls back to HOME, toggles closed, replaces other choosers, and rejects unknown targets", async () => {
		const f = await createCliFixture();
		const dir = mkTemp("herdr");
		const bin = path.join(dir, "bin");
		const logFile = path.join(dir, "calls.jsonl");
		const stateFile = path.join(dir, "state.json");
		fs.mkdirSync(bin);

		const shim = path.join(dir, "shim.mjs");
		fs.writeFileSync(
			shim,
			[
				'import fs from "node:fs";',
				'const [tool, ...args] = process.argv.slice(2);',
				'const state = JSON.parse(fs.readFileSync(process.env.SHIM_STATE, "utf8"));',
				'fs.appendFileSync(process.env.SHIM_LOG, JSON.stringify([tool, ...args]) + "\\n");',
				'if (tool === "herdr-app" && args[0] === "ls") { console.log(JSON.stringify({ spaces: state.spaces })); process.exit(0); }',
				'if (tool === "herdr-app" && args[0] === "status") { console.log(JSON.stringify({ overlays: state.overlays })); process.exit(0); }',
				'if (tool === "hc" && args[0] === "ls") { console.log(JSON.stringify({ terminals: state.terminals })); process.exit(0); }',
				'if (tool === "hc" && args[0] === "kill") { console.log(JSON.stringify({ error: { kind: "not_found", message: "gone" } })); process.exit(1); }',
				'if (tool === "hc" && args[0] === "run") { console.log(JSON.stringify({ address: "t9" })); process.exit(0); }',
				'console.log(JSON.stringify({ ok: true }));',
			].join("\n"),
		);
		for (const tool of ["hc", "herdr-app"]) {
			writeExe(bin, tool, `exec "${process.execPath}" "${shim}" ${tool} "$@"`);
		}
		let runTarget = target;
		let expectedBin: string | undefined;
		if (target.name === "rust") {
			const installDir = path.join(dir, "install");
			const installBin = path.join(installDir, "bin");
			fs.mkdirSync(installBin, { recursive: true });
			const binCopy = path.join(installBin, "airport");
			fs.copyFileSync(target.cmd[0], binCopy);
			fs.writeFileSync(path.join(installDir, "airport"), "#!/bin/sh\n", { mode: 0o755 });
			runTarget = { name: target.name, cmd: [binCopy] };
			expectedBin = path.join(installDir, "airport");
		}
		const runWithShim = async (
			argv: string[],
			state: { spaces: unknown[]; overlays: string[]; terminals: unknown[] },
		) => {
			fs.writeFileSync(stateFile, JSON.stringify(state));
			fs.writeFileSync(logFile, "");
			const res = await f.run(runTarget, argv, {
				env: {
					PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
					SHIM_STATE: stateFile,
					SHIM_LOG: logFile,
				},
			});
			const calls = fs
				.readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map(l => JSON.parse(l) as string[]);
			return { res, calls };
		};

		// Unknown and missing targets refuse with zero Herdr calls.
		for (const bad of [["open"], ["open", "finder"]]) {
			const { res, calls } = await runWithShim(bad, { spaces: [], overlays: [], terminals: [] });
			expect(res).toEqual({
				code: 1,
				stdout: "",
				stderr: "open needs a chooser, a board or the tower: yazi or lazygit or tickets or tickets-tab or tower\n",
			});
			expect(calls).toEqual([]);
		}

		// Fresh yazi launch uses active space folder and peeks without calling herdr-app status.
		const fresh = await runWithShim(["open", "yazi"], {
			spaces: [{ id: "s2", folder: f.repo, active: true, tabs: [] }],
			overlays: [],
			terminals: [],
		});
		expect(fresh.res).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(fresh.calls.map(c => c.slice(0, 2))).toEqual([
			["herdr-app", "ls"],
			["hc", "ls"],
			["hc", "run"],
			["herdr-app", "do"],
		]);
		const runCall = fresh.calls[2];
		const dash = runCall.indexOf("--");
		expect(runCall.slice(0, dash)).toEqual([
			"hc", "run", "--bg", "--json", "--no-parent", "--rm",
			"--name", "enter-picks_shift-q-cancels", "--cwd", f.repo,
		]);
		if (expectedBin) expect(runCall[dash + 1]).toBe(expectedBin);
		else expect(path.basename(runCall[dash + 1])).toBe("airport");
		expect(runCall.slice(dash + 2)).toEqual(["choose", "yazi"]);
		expect(fresh.calls[3]).toEqual(["herdr-app", "do", "terminal.peek", '{"terminal":"t9"}']);

		// Same chooser shown -> toggle-close (kill only, no hc run).
		const toggle = await runWithShim(["open", "yazi"], {
			spaces: [],
			overlays: ["layout"],
			terminals: [{ address: "t4", name: "enter-picks_shift-q-cancels" }],
		});
		expect(toggle.res).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(toggle.calls).toEqual([
			["herdr-app", "ls"],
			["hc", "ls", "--json"],
			["herdr-app", "status"],
			["hc", "kill", "--json", "t4"],
		]);

		// Other chooser running + no active space -> kills old chooser, starts lazygit in HOME.
		const swap = await runWithShim(["open", "lazygit"], {
			spaces: [],
			overlays: ["layout"],
			terminals: [{ address: "t4", name: "enter-picks_shift-q-cancels" }],
		});
		expect(swap.res).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(swap.calls[3]).toEqual(["hc", "kill", "--json", "t4"]);
		expect(swap.calls[4].slice(0, 10)).toEqual([
			"hc", "run", "--bg", "--json", "--no-parent", "--rm",
			"--name", "ctrl-r-picks-repo_q-opens-it", "--cwd", path.join(path.dirname(f.repo), "home"),
		]);
	});
});
