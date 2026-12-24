import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../../client/schema.d.ts";
import {
	CONTROLLER_ENV,
	CREATED,
	REPORT,
	boot,
	closeRigs,
	removeScratch,
	scriptReporter,
	summaryFile,
} from "../../../testing/extension-rig.ts";
import {
	cleanupStandIns,
	initGitRepo,
	makeHerdrAppShim,
	makeInstallDir,
	postJson,
	readJson,
	startStandIn,
} from "../../../testing/open-tower-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../../testing/server.ts";

afterEach(async () => {
	await closeRigs();
	await cleanupTestServers();
	await cleanupStandIns();
});
afterAll(removeScratch);

describe("report scrub of controller checkout paths", () => {
	test("scrubs tower controller_checkout_path and AIRPORT_CONTROLLER_CHECKOUT outside HOME as <path>", async () => {
		const home = fs.realpathSync(mkHome());
		const repo = initGitRepo(path.join(home, "app"));
		const wtRoot = path.join(home, "work trees");
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }]);
		const srv = await startServer(home, {
			AIRPORT_HOME: path.join(home, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			HOME: home,
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();
		expect((await fetch(`${srv.url}/api/v1/places`, {
			method: "PUT",
			headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
			body: JSON.stringify({ folder: repo, worktree_folder: wtRoot }),
		})).status).toBe(200);
		const opened = await readJson<components["schemas"]["OpenTowerResponse"]>(
			await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken),
		);
		expect((await fetch(`${srv.url}/api/v1/towers/${opened.tower_id}`, {
			method: "PATCH",
			headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
			body: JSON.stringify({ reports_enabled: true }),
		})).status).toBe(200);
		const tower = await readJson<components["schemas"]["Tower"]>(
			await fetch(`${srv.url}/api/v1/towers/${opened.tower_id}`, { headers: { authorization: `Bearer ${srv.humanToken}` } }),
		);
		const checkout = tower.controller_checkout_path!;
		const envCheckout = "/ctrl";
		const { tokenFile } = await mintTokenFile(srv, { role: "controller", tower_id: opened.tower_id!, flight_id: null });

		const rig = await boot(
			{
				...CONTROLLER_ENV,
				AIRPORT_SPACE: opened.tower_id!,
				AIRPORT_SERVER_URL: srv.url,
				AIRPORT_TOKEN_FILE: tokenFile,
				AIRPORT_CONTROLLER_CHECKOUT: envCheckout,
			},
			{ server: false },
		);
		scriptReporter(rig, summaryFile({
			happened: `Opened in ${checkout} and read ${checkout}/web/index.ts; env pointed at ${envCheckout} and ${envCheckout}/app here.`,
		}));
		expect(await rig.run("report", REPORT)).toEqual({ text: `Reported: ${CREATED}` });
		expect(rig.ghBody()).toContain("Opened in <path> and read <path>; env pointed at <path> and <path> here.");
	});
});
