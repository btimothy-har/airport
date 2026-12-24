import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import {
	cleanupStandIns,
	makeHerdrAppShim,
	makeInstallDir,
	postJson,
	readJson,
	startStandIn,
} from "../../testing/open-tower-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

type CheckoutData = components["schemas"]["ControllerCheckoutUpdatedData"];
interface RawFrame {
	id: string | undefined;
	event: string | undefined;
	data: string;
}
interface ParsedEvent {
	id: number;
	type: string;
	tower_id: string | null;
	data: CheckoutData;
}

const GIT_ENV = {
	PATH: process.env.PATH ?? "/usr/bin:/bin",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_TERMINAL_PROMPT: "0",
};
const aborters: AbortController[] = [];

function git(cwd: string, args: string[]): string {
	const r = Bun.spawnSync(["git", ...args], { cwd, env: GIT_ENV, stdin: "ignore" });
	if (r.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed (${r.exitCode}): ${r.stderr.toString()}`);
	}
	return r.stdout.toString().trim();
}

function commitFile(repo: string, name: string, body: string): string {
	fs.writeFileSync(path.join(repo, name), body);
	git(repo, ["add", name]);
	git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", name]);
	return git(repo, ["rev-parse", "HEAD"]);
}

async function openSse(url: string, token: string, extraHeaders: Record<string, string> = {}) {
	const ac = new AbortController();
	aborters.push(ac);
	const res = await fetch(url, {
		headers: { Authorization: `Bearer ${token}`, ...extraHeaders },
		signal: ac.signal,
	});
	expect(res.status).toBe(200);
	const frames: RawFrame[] = [];
	const waiters: Array<() => void> = [];
	(async () => {
		const dec = new TextDecoder();
		const reader = res.body!.getReader();
		let buf = "";
		try {
			for (let r = await reader.read(); !r.done; r = await reader.read()) {
				buf += dec.decode(r.value, { stream: true });
				for (let idx = buf.indexOf("\n\n"); idx !== -1; idx = buf.indexOf("\n\n")) {
					const lines = buf.slice(0, idx).split("\n");
					buf = buf.slice(idx + 2);
					const id = lines.find(l => l.startsWith("id:"))?.slice(3).trim();
					const event = lines.find(l => l.startsWith("event:"))?.slice(6).trim();
					const data = lines.filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()).join("\n");
					if (data) {
						frames.push({ id, event, data });
						for (const wake of waiters.splice(0)) wake();
					}
				}
			}
		} catch {
			// Aborted on teardown.
		}
	})();
	const waitFor = (pred: (list: RawFrame[]) => boolean, ms = 4000): Promise<void> => {
		if (pred(frames)) return Promise.resolve();
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		// Bound real-server SSE waits so a missing event fails promptly.
		const t = setTimeout(() => reject(new Error(`SSE timeout; got ${JSON.stringify(frames)}`)), ms);
		const check = () => {
			if (!pred(frames)) return void waiters.push(check);
			clearTimeout(t);
			resolve();
		};
		waiters.push(check);
		return promise;
	};
	return { frames, waitFor };
}

const checkoutFrames = (list: RawFrame[]) => list.filter(f => f.event === "controller_checkout_updated");
const parseCheckout = (f: RawFrame) => JSON.parse(f.data) as ParsedEvent;

afterEach(async () => {
	while (aborters.length) aborters.pop()!.abort();
	await cleanupTestServers();
	await cleanupStandIns();
});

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
			AIRPORT_FETCH_INTERVAL_MS: "100",
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(root, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			HOME: root,
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const openRes = await postJson(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(openRes.status, await openRes.clone().text()).toBe(200);
		const t1Id = (await readJson<{ tower_id: string }>(openRes)).tower_id;
		const t1 = await readJson<{ controller_checkout_path: string }>(
			await fetch(`${srv.url}/api/v1/towers/${t1Id}`, { headers: { authorization: `Bearer ${srv.humanToken}` } }),
		);
		const t2 = await readJson<{ id: string }>(
			await postJson(`${srv.url}/api/v1/towers`, srv.humanToken, { place_key: path.join(root, "other") }),
		);

		const ctrl1 = (await mintTokenFile(srv, { role: "controller", tower_id: t1Id, flight_id: null })).token;
		const ctrl2 = (await mintTokenFile(srv, { role: "controller", tower_id: t2.id, flight_id: null })).token;
		const makeFlight = (towerId: string, callsign: string, terminal: string, branch: string) =>
			postJson(`${srv.url}/api/v1/towers/${towerId}/flights`, srv.humanToken, {
				callsign, title: callsign, charter: "c", effort: "med", terminal, launched: Date.now(),
				repo: { key: main, label: "app", main, folder: null },
				copy: { kind: "full", path: `/work/wt/${callsign}`, branch, base: "refs/remotes/origin/main" },
			});
		const f1 = await readJson<{ id: string; pilot_agent_id: string }>(await makeFlight(t1Id, "f1", "p1", "feat/x"));
		const pilot1 = (await mintTokenFile(srv, { role: "pilot", tower_id: t1Id, flight_id: f1.id })).token;

		const sCtrl1 = await openSse(`${srv.url}/api/v1/events?tower_id=${t1Id}&scope=controller_checkout_updated`, ctrl1);
		const sHuman = await openSse(`${srv.url}/api/v1/events`, srv.humanToken);
		const sCtrl2 = await openSse(`${srv.url}/api/v1/events?tower_id=${t2.id}`, ctrl2);
		const sPilot1 = await openSse(`${srv.url}/api/v1/events?tower_id=${t1Id}`, pilot1);

		// First observation emits the initial up-to-date state to the tower's own controller.
		await sCtrl1.waitFor(list => checkoutFrames(list).length >= 1);
		const initialFrame = checkoutFrames(sCtrl1.frames)[0]!;
		expect(initialFrame.id).toBeUndefined();
		expect(parseCheckout(initialFrame)).toMatchObject({
			id: 0, type: "controller_checkout_updated", tower_id: t1Id,
			data: {
				tower_id: t1Id, checkout_path: t1.controller_checkout_path,
				branch: "main", head: headA, target: headA, ahead: 0, behind: 0, error_kind: null,
			},
		});

		commitFile(peer, "b.txt", "1\n");
		const headB = commitFile(peer, "c.txt", "2\n");
		git(peer, ["push", "-q", "origin", "main"]);

		await sCtrl1.waitFor(list => checkoutFrames(list).some(f => parseCheckout(f).data.behind === 2));
		const frame = checkoutFrames(sCtrl1.frames).find(f => parseCheckout(f).data.behind === 2)!;
		expect(frame.id).toBeUndefined();
		const parsed = parseCheckout(frame);
		expect(parsed).toMatchObject({
			id: 0, type: "controller_checkout_updated", tower_id: t1Id,
			data: {
				tower_id: t1Id, checkout_path: t1.controller_checkout_path,
				branch: "main", head: headA, target: headB, ahead: 0, behind: 2, error_kind: null,
			},
		});
		expect(parsed.data.seq).toBeGreaterThan(parseCheckout(initialFrame).data.seq);

		const sSnap = await openSse(`${srv.url}/api/v1/events?tower_id=${t1Id}&scope=controller_checkout_updated`, ctrl1);
		await sSnap.waitFor(list => checkoutFrames(list).length === 1);
		expect(sSnap.frames[0]!.id).toBeUndefined();
		expect(parseCheckout(sSnap.frames[0]!).data).toMatchObject({ behind: 2, seq: parsed.data.seq });
		await makeFlight(t2.id, "f2", "p2", "feat/y");
		await sCtrl2.waitFor(list => list.some(f => f.event === "flight_updated"));
		await sHuman.waitFor(list => list.some(f => f.event === "flight_updated"));
		expect(checkoutFrames(sCtrl2.frames)).toHaveLength(0);
		expect(checkoutFrames(sHuman.frames)).toHaveLength(0);
		const me = await readJson<{ agent_id: string }>(
			await fetch(`${srv.url}/api/v1/auth/me`, { headers: { authorization: `Bearer ${ctrl1}` } }),
		);
		const deliv = await postJson(`${srv.url}/api/v1/deliveries`, ctrl1, {
			tower_id: t1Id, recipient_agent_id: f1.pilot_agent_id, kind: "direct",
			sender_kind: "controller", sender_agent_id: me.agent_id, payload: "ping",
		});
		expect(deliv.status).toBe(201);
		await sPilot1.waitFor(list => list.some(f => f.event === "delivery_created"));
		expect(checkoutFrames(sPilot1.frames)).toHaveLength(0);

		const sReplay = await openSse(`${srv.url}/api/v1/events`, srv.humanToken, { "Last-Event-ID": "0" });
		await sReplay.waitFor(list => list.some(f => f.event === "flight_updated"));
		expect(checkoutFrames(sReplay.frames)).toHaveLength(0);
	});
});
