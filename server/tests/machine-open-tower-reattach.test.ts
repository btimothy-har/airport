import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import {
	cleanupStandIns,
	initGitRepo,
	makeHerdrAppShim,
	makeInstallDir,
	postJson,
	readJson,
	startStandIn,
} from "../../testing/open-tower-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

type OpenTowerResponse = components["schemas"]["OpenTowerResponse"];

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
});

describe("POST /api/v1/machine/towers/open — refusal, reattach, and choose mode", () => {
	test("refuses a second workspace leaving claim/tokens/tower byte-equal, and reattaches preserving flights, markers, and claim", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], { newTabTerminal: "t10" });
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(home, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();
		const auth = { authorization: `Bearer ${srv.humanToken}` };

		const first = await readJson<OpenTowerResponse>(await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const twId = first.tower_id!;
		standIn.setTerminal({ address: "t10", state: "live" });

		// Create a flight and set an inbox read marker before refusal/reattach.
		const putFlight = await fetch(`${srv.url}/api/v1/towers/${twId}/flights/falcon-1`, {
			method: "PUT",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({
				id: "falcon-1",
				callsign: "falcon-1",
				title: "keep me",
				charter: "work",
				repo: { key: repo, label: "repo", main: repo },
				copy: { base: "main", branch: "feat/keep", path: repo },
				terminal: "t-fl-1",
				launched: Date.now(),
				effort: "med",
			}),
		});
		expect(putFlight.status).toBe(200);
		const filed = await postJson(`${srv.url}/api/v1/tickets`, srv.humanToken, {
			place_key: repo,
			place_label: "repo",
			title: "keep marker",
			body: "body",
		});
		expect(filed.status).toBe(201);
		const inboxBefore = await readJson<{ cursor: number; counts: { updates: number } }>(
			await fetch(`${srv.url}/api/v1/towers/${twId}/inbox`, { headers: auth }),
		);
		expect(inboxBefore.cursor).toBeGreaterThan(0);
		const markRead = await postJson(`${srv.url}/api/v1/towers/${twId}/inbox/read`, srv.humanToken, { cursor: inboxBefore.cursor });
		expect(markRead.status).toBe(200);

		const snapClaims = async () => await (await fetch(`${srv.url}/api/v1/folder-claims`, { headers: auth })).text();
		const snapCtrlTokens = async () =>
			(await readJson<{ tokens: Array<{ role: string; tower_id?: string | null; token_id: string }> }>(
				await fetch(`${srv.url}/api/v1/tokens`, { headers: auth }),
			)).tokens.filter(t => t.role === "controller" && t.tower_id === twId);
		const snapTower = async () => await (await fetch(`${srv.url}/api/v1/towers/${twId}`, { headers: auth })).text();

		const claimsBefore = await snapClaims();
		const tokensBefore = await snapCtrlTokens();
		const towerBefore = await snapTower();

		// Second workspace sp2 while sp1/t10 is live -> 409 folder_claimed and state byte-equal.
		shim.setSpaces([
			{ id: "sp1", folder: repo, machine: null, active: false, tabs: [{ id: "tb-tower", name: "tower", terminals: [{ terminal: "t10", pane: "p-t10" }] }] },
			{ id: "sp2", folder: repo, machine: null, active: true, tabs: [] },
		]);
		shim.clearLog();
		const refused = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(refused.status).toBe(409);
		const refBody = await readJson<{ error: string; message: string }>(refused);
		expect(refBody.error).toBe("folder_claimed");
		expect(refBody.message).toBe(
			`this folder's tower is already open in workspace sp1 (if its session ended, close that workspace or its tower terminal in Herdr and open a new tower, or run \`airport tower release ${repo}\` in a plain terminal)`,
		);
		expect(shim.readLog().some(l => l.startsWith("do tab.new"))).toBe(false);
		expect(await snapClaims()).toBe(claimsBefore);
		expect(await snapCtrlTokens()).toEqual(tokensBefore);
		expect(await snapTower()).toBe(towerBefore);

		// Terminal finishes and sp1 is unlisted -> wait for feed to apply finished event, then ONE POST reattaches.
		standIn.setTerminal({ address: "t10", state: "finished" });
		shim.setSpaces([{ id: "sp2", folder: repo, machine: null, active: true, tabs: [] }]);
		shim.setNextTerm("t20");
		await Bun.sleep(100);
		const reopened = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(reopened.status).toBe(200);
		const reBody = await readJson<OpenTowerResponse>(reopened);
		expect(reBody.tower_id).toBe(twId);
		expect(reBody.workspace_id).toBe("sp2");
		expect(reBody.terminal).toBe("t20");
		expect(reBody.created).toBe(true);

		const storedTower = await readJson<{ workspace_id?: string | null }>(await fetch(`${srv.url}/api/v1/towers/${twId}`, { headers: auth }));
		expect(storedTower.workspace_id).toBe("sp2");
		const flights = await readJson<{ flights: Array<{ id: string; callsign: string }> }>(
			await fetch(`${srv.url}/api/v1/towers/${twId}/flights`, { headers: auth }),
		);
		expect(flights.flights.map(f => f.callsign)).toEqual(["falcon-1"]);
		const inbox = await readJson<{ cursor: number; counts: { updates: number } }>(
			await fetch(`${srv.url}/api/v1/towers/${twId}/inbox`, { headers: auth }),
		);
		expect(inbox.cursor).toBe(inboxBefore.cursor);
		expect(inbox.counts.updates).toBe(0);
		const claimsAfter = (await readJson<{ claims: Array<{ tower_id: string }> }>(
			await fetch(`${srv.url}/api/v1/folder-claims`, { headers: auth }),
		)).claims;
		expect(claimsAfter.some(c => c.tower_id === twId)).toBe(true);

		// In-flight claim without recorded controller: refused within 30s, released once >= 30s old.
		const repoInFlight = initGitRepo(path.join(home, "repo-inflight"));
		const inflightRes = await postJson(`${srv.url}/api/v1/towers`, srv.humanToken, { place_key: repoInFlight, folder: repoInFlight });
		expect(inflightRes.status).toBe(201);
		const inflightId = (await readJson<{ id: string }>(inflightRes)).id;
		const inflightTok = (await mintTokenFile(srv, { role: "controller", tower_id: inflightId, flight_id: null, terminal_key: `controller:${inflightId}` })).token;
		expect((await postJson(`${srv.url}/api/v1/towers/${inflightId}/claim`, inflightTok, {})).status).toBe(200);
		shim.setSpaces([{ id: "sp3", folder: repoInFlight, machine: null, active: true, tabs: [] }]);
		shim.setNextTerm("t30");
		const heldInFlight = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(heldInFlight.status).toBe(409);
		expect((await readJson<{ message: string }>(heldInFlight)).message).toBe(
			`this folder's tower is already held by tower ${inflightId} (if its session ended, close its tower terminal in Herdr and open a new tower, or run \`airport tower release ${repoInFlight}\` in a plain terminal)`,
		);
		const db = new Database(path.join(home, "airport.db"));
		db.run("UPDATE folder_claims SET claimed_at = ? WHERE tower_id = ?", [Date.now() - 31_000, inflightId]);
		db.close();
		const afterWindow = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(afterWindow.status).toBe(200);
		expect((await readJson<OpenTowerResponse>(afterWindow)).tower_id).toBe(inflightId);
	});

	test("choose mode pre-checks folder availability, wraps failures, and repairs layout on retry without a second tab", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const repo2 = initGitRepo(path.join(home, "repo2"));
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], {
			newTabTerminal: "t10",
			newSpaceId: "sp-chosen",
		});
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(home, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		standIn.setTerminal({ address: "t10", state: "live" });

		// Folder already claimed -> 409 without calling space.new.
		shim.clearLog();
		const blocked = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { folder: repo, restore: false });
		expect(blocked.status).toBe(409);
		expect(shim.readLog().some(l => l.startsWith("do space.new"))).toBe(false);

		// Unclaimed folder succeeds via space.new + 200.
		const repoOk = initGitRepo(path.join(home, "repo-ok"));
		shim.setNextSpace("sp-ok");
		shim.setNextTerm("t11");
		const okChoose = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { folder: repoOk, restore: false });
		expect(okChoose.status).toBe(200);
		const okBody = await readJson<OpenTowerResponse>(okChoose);
		expect(okBody.workspace_id).toBe("sp-ok");
		expect(okBody.created).toBe(true);

		// Unclaimed folder where tab.new fails after space.new -> "made without its tower".
		shim.setNextSpace("sp-chosen");
		shim.setFailTabNew(true);
		const failed = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { folder: repo2, restore: false });
		expect(failed.status).toBe(502);
		expect((await readJson<{ message: string }>(failed)).message).toContain(
			"; the workspace sp-chosen was made without its tower: run airport open tower in it",
		);

		// Unclaimed folder where tab.move fails after save_controller -> "made with an incomplete tower layout".
		const repoIncomplete = initGitRepo(path.join(home, "repo-incomplete"));
		shim.setNextSpace("sp-incomplete");
		shim.setNextTerm("t12");
		shim.setFailTabNew(false);
		shim.setFailTabMove(true);
		const incomplete = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { folder: repoIncomplete, restore: false });
		expect(incomplete.status).toBe(502);
		expect((await readJson<{ message: string }>(incomplete)).message).toContain(
			"; the workspace sp-incomplete was made with an incomplete tower layout: run airport open tower in it",
		);
		const towersAfter = await readJson<{ towers: Array<{ workspace_id?: string | null; label?: string | null; controller?: { terminal: string } | null }> }>(
			await fetch(`${srv.url}/api/v1/towers?workspace_id=sp-incomplete`, { headers: { authorization: `Bearer ${srv.humanToken}` } }),
		);
		expect(towersAfter.towers[0]?.controller?.terminal).toBe("t12");
		expect(towersAfter.towers[0]?.label).toBe("repo-incomplete");

		// Retry on sp-incomplete with restore=true: repairs layout (tab.move + pane.split) without a second tab.new.
		standIn.setTerminal({ address: "t12", state: "live", status: { app: "omp", state: "idle" } });
		const state = JSON.parse(await Bun.file(shim.statePath).text()) as { spaces: Array<{ id: string; tabs: Array<{ id: string; name: string; terminals: Array<{ terminal: string; pane: string }> }> }> };
		const incSpace = state.spaces.find(s => s.id === "sp-incomplete")!;
		incSpace.tabs.unshift({ id: "tb-other", name: "shell", terminals: [{ terminal: "t-other", pane: "p-other" }] });
		shim.setSpaces(state.spaces as never);
		shim.setFailTabMove(false);
		shim.clearLog();

		const retry = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(retry.status).toBe(200);
		const retryBody = await readJson<OpenTowerResponse>(retry);
		expect(retryBody.terminal).toBe("t12");
		expect(retryBody.created).toBe(false);
		const retryLog = shim.readLog();
		expect(retryLog.some(l => l.startsWith("do tab.new"))).toBe(false);
		expect(retryLog.some(l => l.startsWith("do tab.move"))).toBe(true);
		expect(retryLog.some(l => l.startsWith("do pane.split"))).toBe(true);
	});
});
