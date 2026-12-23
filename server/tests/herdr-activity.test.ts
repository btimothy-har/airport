import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { type HerdrStandIn, startHerdrStandIn } from "../../testing/herdr-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";

type TowerStatus = components["schemas"]["TowerStatusResponse"];
type Inbox = components["schemas"]["ControllerInboxResponse"];
const standIns: HerdrStandIn[] = [], controllers: AbortController[] = [];
afterEach(async () => { while (controllers.length) controllers.pop()!.abort(); await cleanupTestServers(); while (standIns.length) await standIns.pop()!.close(); });
const hdrs = (tok: string) => ({ authorization: `Bearer ${tok}`, "content-type": "application/json" });
const post = (url: string, tok: string, body: unknown) => fetch(url, { method: "POST", headers: hdrs(tok), body: JSON.stringify(body) });
const getJson = async <T>(url: string, tok: string): Promise<T> => (await (await fetch(url, { headers: hdrs(tok) })).json()) as T;
const waitUntil = async (what: string, pred: () => Promise<boolean>, ms = 4000) => {
	for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (await pred()) return;
	throw new Error(`timed out waiting for: ${what}`);
};
async function openSse(url: string, tok: string, qs: string) {
	const ac = new AbortController(); controllers.push(ac);
	const res = await fetch(`${url}/api/v1/events${qs}`, { headers: { authorization: `Bearer ${tok}` }, signal: ac.signal });
	const events: string[] = [], reader = res.body!.getReader(), dec = new TextDecoder();
	(async () => { try { for (let r = await reader.read(); !r.done; r = await reader.read()) events.push(dec.decode(r.value, { stream: true })); } catch { /* Expected on abort. */ } })();
	return events;
}
async function addFlight(srv: RunningServer, tower: string, flight: string, term: string) {
	const url = srv.url;
	const human = srv.humanToken;
	const putRes = await fetch(`${url}/api/v1/towers/${tower}/flights/${flight}`, { method: "PUT", headers: hdrs(human), body: JSON.stringify({ callsign: flight, title: flight, charter: "c", effort: "med", terminal: term, launched: Date.now(), repo: { key: "/p1/.git", label: "p1", main: "/p1", folder: null }, copy: { kind: "full", path: `/wt/${flight}`, branch: `feat/${flight}`, base: "refs/remotes/origin/main" } }) });
	expect(putRes.status).toBe(200);
	const fl = (await putRes.json()) as { id: string };
	const pilotTok = (await mintTokenFile(srv, { role: "pilot", tower_id: tower, flight_id: fl.id })).token;
	await post(`${url}/api/v1/towers/${tower}/sessions`, human, { key: `${tower}/${flight}@${term}`, terminal: term, run_id: `r_${flight}` });
	await openSse(url, pilotTok, `?tower_id=${tower}&session_key=${encodeURIComponent(`${tower}/${flight}@${term}`)}&run_id=r_${flight}`);
	await waitUntil(`${flight} live`, async () => (await getJson<TowerStatus>(`${url}/api/v1/towers/${tower}/status`, human)).flights.find(f => f.callsign === flight)?.presence === "live");
	return { id: fl.id, token: pilotTok };
}

describe("Herdr-only status and inbox read behaviour", () => {
	test("reads status and inbox activity from Herdr, returns null for ended or unset activity, and suppresses idle on disconnect without writes", async () => {
		const home = mkHome();
		const standIn = await startHerdrStandIn(home, [
			{ address: "pw", state: "live", status: { state: "working" }, status_ms: 1000 },
			{ address: "pd", state: "live", status: { state: "done" }, status_ms: 2000 },
			{ address: "po", state: "live", status: { state: "custom" }, status_ms: 3000 },
			{ address: "px", state: "live", status: { state: "working" }, status_ms: 4000 },
		]);
		standIns.push(standIn);
		const srv = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath, AIRPORT_IDLE_MS: "120", AIRPORT_CLOCK_TICK_MS: "40" });
		await standIn.waitConnected(1);
		const tok = srv.humanToken;
		const { id: t1 } = (await (await post(`${srv.url}/api/v1/towers`, tok, { place_key: "/p1", folder: "/p1" })).json()) as { id: string };
		const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: t1 })).token;
		const flights: Record<string, { id: string; token: string }> = {};
		for (const [f, term] of [["fw", "pw"], ["fd", "pd"], ["fo", "po"], ["fx", "px"]] as const) {
			standIn.sendLabels(term, { "airport.tower": t1, "airport.flight": f });
			flights[f] = await addFlight(srv, t1, f, term);
		}
		const pwTok = flights.fw!.token;
		const pdTok = flights.fd!.token;
		standIn.sendFinished("px");
		await waitUntil("fx ended", async () => (await getJson<TowerStatus>(`${srv.url}/api/v1/towers/${t1}/status`, tok)).flights.find(f => f.callsign === "fx")?.presence === "ended");
		const st = await getJson<TowerStatus>(`${srv.url}/api/v1/towers/${t1}/status`, tok);
		expect(st.flights.find(f => f.callsign === "fw")).toMatchObject({ activity: "working", activity_changed_at: 1000 });
		expect(st.flights.find(f => f.callsign === "fd")).toMatchObject({ activity: "idle", activity_changed_at: 2000 });
		expect(st.flights.find(f => f.callsign === "fo")).toMatchObject({ activity: null, activity_changed_at: null });
		expect(st.flights.find(f => f.callsign === "fx")).toMatchObject({ presence: "ended", activity: null, activity_changed_at: null });
		for (const pt of [pwTok, pdTok]) {
			const tk = (await (await post(`${srv.url}/api/v1/tickets`, tok, { place_key: "/p1", place_label: "/p1", title: "w", body: "b" })).json()) as { id: number };
			await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, ctrl, { state: "ready", text: "go" });
			await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, pt, { state: "claimed", text: "c" });
		}
		await waitUntil("fd idle from Done", async () => (await getJson<Inbox>(`${srv.url}/api/v1/towers/${t1}/inbox`, ctrl)).conditions.some(c => c.flight_terminal === "fd@pd" && c.condition === "idle"));
		expect((await getJson<Inbox>(`${srv.url}/api/v1/towers/${t1}/inbox`, ctrl)).conditions.some(c => c.flight_terminal === "fw@pw")).toBe(false);
		await post(`${srv.url}/api/v1/towers/${t1}/inbox/read`, ctrl, { conditions: [{ flight_id: flights.fx!.id, flight_terminal: "fx@px", condition: "ended" }] });
		const ctrlEvents = await openSse(srv.url, ctrl, `?tower_id=${t1}&scope=inbox_unread_updated`);
		await waitUntil("initial SSE frame has conditions 1", async () => ctrlEvents.join("").includes('"conditions":1'));
		const afterInitial = ctrlEvents.length;
		const db = new Database(path.join(home, "airport.db"), { readonly: true });
		const verBefore = db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
		standIn.dropClient();
		await waitUntil("SSE conditions 0 on disconnect", async () => ctrlEvents.slice(afterInitial).join("").includes('"conditions":0'));
		expect(db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version).toBe(verBefore);
		db.close();
		const s2 = await startServer(mkHome());
		const { id: t2 } = (await (await post(`${s2.url}/api/v1/towers`, s2.humanToken, { place_key: "/p2", folder: "/p2" })).json()) as { id: string };
		await addFlight(s2, t2, "f1", "p1");
		expect((await getJson<TowerStatus>(`${s2.url}/api/v1/towers/${t2}/status`, s2.humanToken)).flights[0]).toMatchObject({ activity: null, activity_changed_at: null, condition: null });
	});
});
