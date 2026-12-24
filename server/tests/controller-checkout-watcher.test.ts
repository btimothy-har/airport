import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import {
	cleanupStandIns, makeHerdrAppShim, makeInstallDir, postJson, readJson, startStandIn,
} from "../../testing/open-tower-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

type FlightCreated = { id: string; pilot_agent_id: string };
type CheckoutData = components["schemas"]["ControllerCheckoutUpdatedData"];
type OpenTowerResponse = components["schemas"]["OpenTowerResponse"];
type TowerView = components["schemas"]["TowerView"];
interface RawFrame { id: string | undefined; event: string | undefined; data: string }
interface ParsedEvent { id: number; type: string; tower_id: string | null; data: CheckoutData }

const GIT_ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
const aborters: AbortController[] = [];

const git = (cwd: string, args: string[]) => {
	const r = Bun.spawnSync(["git", ...args], { cwd, env: GIT_ENV, stdin: "ignore" });
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed (${r.exitCode}): ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
};
const commitFile = (repo: string, name: string, body: string) => {
	fs.writeFileSync(path.join(repo, name), body);
	git(repo, ["add", name]);
	git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", name]);
	return git(repo, ["rev-parse", "HEAD"]);
};

async function openSse(url: string, token: string, extraHeaders: Record<string, string> = {}) {
	const ac = new AbortController();
	aborters.push(ac);
	const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, ...extraHeaders }, signal: ac.signal });
	expect(res.status).toBe(200);
	const frames: RawFrame[] = [];
	const waiters: Array<() => void> = [];
	const dec = new TextDecoder();
	let buf = "";
	const reader = res.body!.getReader();
	(async () => {
		try {
			for (let r = await reader.read(); !r.done; r = await reader.read()) {
				buf += dec.decode(r.value, { stream: true });
				for (let idx = buf.indexOf("\n\n"); idx !== -1; idx = buf.indexOf("\n\n")) {
					const block = buf.slice(0, idx);
					buf = buf.slice(idx + 2);
					let id: string | undefined;
					let event: string | undefined;
					const lines: string[] = [];
					for (const line of block.split("\n")) {
						if (line.startsWith("id:")) id = line.slice(3).trim();
						else if (line.startsWith("event:")) event = line.slice(6).trim();
						else if (line.startsWith("data:")) lines.push(line.slice(5).trim());
					}
					if (lines.length) {
						frames.push({ id, event, data: lines.join("\n") });
						for (const wake of waiters.splice(0)) wake();
					}
				}
			}
		} catch { /* aborted */ }
	})();
	const waitFor = (pred: (list: RawFrame[]) => boolean, ms = 4000): Promise<void> => {
		if (pred(frames)) return Promise.resolve();
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const signal = AbortSignal.timeout(ms);
		const onTimeout = () => reject(new Error(`timed out waiting for SSE; got ${JSON.stringify(frames)}`));
		signal.addEventListener("abort", onTimeout, { once: true });
		const check = () => {
			if (pred(frames)) { signal.removeEventListener("abort", onTimeout); resolve(); }
			else if (!signal.aborted) waiters.push(check);
		};
		waiters.push(check);
		return promise;
	};
	return { frames, waitFor };
}

const checkoutFrames = (list: RawFrame[]) => list.filter(f => f.event === "controller_checkout_updated");
const parseCheckout = (f: RawFrame) => JSON.parse(f.data) as ParsedEvent;
afterEach(async () => { while (aborters.length) aborters.pop()!.abort(); await cleanupTestServers(); await cleanupStandIns(); });

describe("controller checkout fetch watcher SSE", () => {
	test("emits live-only notice with validated fields, enforces visibility, sends initial snapshot, and skips replay", async () => {
		const home = mkHome();
		const root = fs.realpathSync(home);
		const [bare, peer, main] = [path.join(root, "app.git"), path.join(root, "app-peer"), path.join(root, "app")];
		git(root, ["init", "--bare", "-q", "-b", "main", bare]);
		git(root, ["clone", "-q", bare, peer]);
		const headA = commitFile(peer, "a.txt", "init\n");
		git(peer, ["push", "-q", "origin", "main"]);
		git(root, ["clone", "-q", bare, main]);

		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp-1", folder: main, machine: null, active: true, tabs: [] }], { newTabTerminal: "t10" });
		const srv = await startServer(home, {
			AIRPORT_FETCH_INTERVAL_MS: "100", AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(root, "ap"), AIRPORT_INSTALL_DIR: makeInstallDir(home),
			HOME: root, PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const openRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(openRes.status, await openRes.clone().text()).toBe(200);
		const t1Id = (await readJson<OpenTowerResponse>(openRes)).tower_id!;
		const t1Checkout = (await readJson<TowerView>(await fetch(`${srv.url}/api/v1/towers/${t1Id}`, { headers: { authorization: `Bearer ${srv.humanToken}` } }))).controller_checkout_path!;
		const t2Res = await postJson(`${srv.url}/api/v1/towers`, srv.humanToken, { place_key: path.join(root, "other") });
		expect(t2Res.status).toBe(201);
		const t2Id = (await readJson<TowerView>(t2Res)).id;

		const ctrl1 = (await mintTokenFile(srv, { role: "controller", tower_id: t1Id, flight_id: null })).token;
		const ctrl2 = (await mintTokenFile(srv, { role: "controller", tower_id: t2Id, flight_id: null })).token;
		const f1 = await readJson<FlightCreated>(await postJson(`${srv.url}/api/v1/towers/${t1Id}/flights`, srv.humanToken, { callsign: "f1", title: "f1", charter: "c", repo: { key: main, label: "app", main, folder: null }, effort: "med", terminal: "p1", launched: Date.now(), copy: { kind: "full", path: "/work/wt/f1", branch: "feat/x", base: "refs/remotes/origin/main" } }));
		const pilot1 = (await mintTokenFile(srv, { role: "pilot", tower_id: t1Id, flight_id: f1.id })).token;

		const sCtrl1 = await openSse(`${srv.url}/api/v1/events?tower_id=${t1Id}&scope=controller_checkout_updated`, ctrl1);
		const sHuman = await openSse(`${srv.url}/api/v1/events?scope=controller_checkout_updated`, srv.humanToken);
		const sCtrl2 = await openSse(`${srv.url}/api/v1/events?tower_id=${t2Id}`, ctrl2);
		const sPilot1 = await openSse(`${srv.url}/api/v1/events?tower_id=${t1Id}`, pilot1);

		commitFile(peer, "b.txt", "1\n");
		const headB = commitFile(peer, "c.txt", "2\n");
		git(peer, ["push", "-q", "origin", "main"]);

		await sCtrl1.waitFor(list => checkoutFrames(list).length >= 1);
		await sHuman.waitFor(list => checkoutFrames(list).length >= 1);
		const frame = checkoutFrames(sCtrl1.frames)[0]!;
		expect(frame.id).toBeUndefined();
		const parsed = parseCheckout(frame);
		expect(parsed).toMatchObject({
			id: 0, type: "controller_checkout_updated", tower_id: t1Id,
			data: { tower_id: t1Id, checkout_path: t1Checkout, branch: "main", head: headA, target: headB, ahead: 0, behind: 2, error_kind: null },
		});
		expect(parsed.data.seq).toBeGreaterThanOrEqual(1);

		const sSnap = await openSse(`${srv.url}/api/v1/events?tower_id=${t1Id}&scope=controller_checkout_updated`, ctrl1);
		await sSnap.waitFor(list => checkoutFrames(list).length === 1);
		expect(sSnap.frames[0]!.id).toBeUndefined();
		expect(parseCheckout(sSnap.frames[0]!).data).toMatchObject({ behind: 2, seq: parsed.data.seq });

		await postJson(`${srv.url}/api/v1/towers/${t2Id}/flights`, srv.humanToken, { callsign: "f2", title: "f2", charter: "c", repo: { key: main, label: "app", main, folder: null }, effort: "med", terminal: "p2", launched: Date.now(), copy: { kind: "full", path: "/work/wt/f2", branch: "feat/y", base: "refs/remotes/origin/main" } });
		await sCtrl2.waitFor(list => list.some(f => f.event === "flight_updated"));
		expect(checkoutFrames(sCtrl2.frames)).toHaveLength(0);
		const me = await readJson<{ agent_id: string }>(await fetch(`${srv.url}/api/v1/auth/me`, { headers: { authorization: `Bearer ${ctrl1}` } }));
		expect((await postJson(`${srv.url}/api/v1/deliveries`, ctrl1, { tower_id: t1Id, recipient_agent_id: f1.pilot_agent_id, kind: "direct", sender_kind: "controller", sender_agent_id: me.agent_id, payload: "ping" })).status).toBe(201);
		await sPilot1.waitFor(list => list.some(f => f.event === "delivery_created"));
		expect(checkoutFrames(sPilot1.frames)).toHaveLength(0);
		const sReplay = await openSse(`${srv.url}/api/v1/events`, srv.humanToken, { "Last-Event-ID": "0" });
		await sReplay.waitFor(list => list.some(f => f.event === "flight_updated"));
		expect(checkoutFrames(sReplay.frames)).toHaveLength(0);
	});
});
