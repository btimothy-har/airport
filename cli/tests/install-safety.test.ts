import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { describeCli } from "../../testing/cli-spec.ts";
import { makeInstallCheckout, makeInstallSandbox, runInstallCmd, targetInInstallCheckout } from "./install-helpers.ts";

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describeCli("airport install safety and wrapper execution", target => {
	test("links into XDG_BIN_HOME or HOME/.local/bin, runs the wrapper, and warns when extras cannot be laid", () => {
		const { dir: checkout } = makeInstallCheckout(tempDirs, { gitInit: true });
		const cli = targetInInstallCheckout(target, checkout);
		const sb = makeInstallSandbox(tempDirs);

		// 1. With XDG_BIN_HOME, link the wrapper there.
		const first = runInstallCmd(
			[...cli.cmd, "install", sb.herdrHome, "--server", sb.fakeServer],
			sb.env(),
			checkout,
		);
		expect(first.stderr).toBe("");
		expect(first.code).toBe(0);
		expect(fs.readlinkSync(path.join(sb.xdgBin, "airport"))).toBe(path.join(sb.herdrHome, "airport", "airport"));

		// 2. The installed wrapper runs the installed CLI.
		const wrapper = path.join(sb.herdrHome, "airport", "airport");
		const ver = runInstallCmd(
			[wrapper, "version"],
			{ PATH: sb.env().PATH, HOME: sb.userHome, XDG_STATE_HOME: sb.xdgState },
			sb.root,
		);
		expect(ver.stderr).toBe("");
		expect(ver.code).toBe(0);

		// 3. Without XDG_BIN_HOME, links into $HOME/.local/bin/airport.
		const sbHomeBin = makeInstallSandbox(tempDirs);
		const homeBinEnv = sbHomeBin.env({
			PATH: `${sbHomeBin.stubBin}:${path.dirname(process.execPath)}:${path.join(sbHomeBin.userHome, ".local", "bin")}:/usr/bin:/bin`,
		});
		delete homeBinEnv.XDG_BIN_HOME;
		const second = runInstallCmd(
			[...cli.cmd, "install", sbHomeBin.herdrHome, "--server", sbHomeBin.fakeServer],
			homeBinEnv,
			checkout,
		);
		expect(second.stderr).toBe("");
		expect(second.code).toBe(0);
		expect(fs.readlinkSync(path.join(sbHomeBin.userHome, ".local", "bin", "airport"))).toBe(
			path.join(sbHomeBin.herdrHome, "airport", "airport"),
		);

		// 4. With no PI_CODING_AGENT_DIR and empty HOME (and XDG_STATE_HOME pinned inside sandbox),
		// prints the no-agent-folder note without touching real home or live server state.
		const sbNoAgent = makeInstallSandbox(tempDirs);
		const noAgentEnv = sbNoAgent.env({ HOME: "" });
		delete noAgentEnv.PI_CODING_AGENT_DIR;
		const third = runInstallCmd(
			[...cli.cmd, "install", sbNoAgent.herdrHome, "--server", sbNoAgent.fakeServer],
			noAgentEnv,
			checkout,
		);
		expect(third.stderr).toBe("");
		expect(third.code).toBe(0);
		expect(third.stdout).toContain(
			"extras: no omp agent folder (set PI_CODING_AGENT_DIR or HOME): extras were not laid",
		);
	}, 30_000);
});
