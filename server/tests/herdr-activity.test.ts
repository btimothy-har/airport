import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { type HerdrStandIn, startHerdrStandIn } from "../../testing/herdr-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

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
async function addFlight(url: string, human: string, tower: string, flight: string, term: string, pilotTok: string) {
	await fetch(`${url}/api/v1/towers/${tower}/flights/${flight}`, { method: "PUT", headers: hdrs(human), body: JSON.stringify({ id: flight, title: flight, charter: "c", effort: "med", terminal: term, launched: Date.now(), repo: { key: "/p1/.git", label: "p1", main: "/p1", folder: null }, copy: { kind: "full", path: `/wt/${flight}`, branch: `feat/${flight}`, base: "refs/remotes/origin/main", custom: null } }) });
	await post(`${url}/api/v1/towers/${tower}/sessions`, human, { key: `${tower}/${flight}@${term}`, terminal: term, run_id: `r_${flight}` });
	await openSse(url, pilotTok, `?tower_id=${tower}&session_key=${encodeURIComponent(`${tower}/${flight}@${term}`)}&run_id=r_${flight}`);
	await waitUntil(`${flight} live`, async () => (await getJson<TowerStatus>(`${url}/api/v1/towers/${tower}/status`, human)).flights.find(f => f.id === flight)?.presence === "live");
}

describe("Herdr-only status and inbox read behaviour", () => {
	test("reads status/inbox solely from HerdrFeed, ignores SQLite /activity, returns null for ended/unset, fires Done->idle, and suppresses on Disconnected with zero writes", async () => {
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
		await post(`${srv.url}/api/v1/towers`, tok, { id: "t1", place_key: "/p1", place_path: "/p1" });
		const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: "t1", terminal_key: "c1" })).token;
		const mint = (f: string, term: string) => mintTokenFile(srv, { role: "pilot", tower_id: "t1", flight_id: f, terminal_key: term }).then(r => r.token);
		const [pwTok, pdTok, poTok, pxTok] = await Promise.all([mint("fw", "pw"), mint("fd", "pd"), mint("fo", "po"), mint("fx", "px")]);
		for (const [f, term, pt] of [["fw", "pw", pwTok], ["fd", "pd", pdTok], ["fo", "po", poTok], ["fx", "px", pxTok]] as const) await addFlight(srv.url, tok, "t1", f, term, pt);
		await post(`${srv.url}/api/v1/towers/t1/sessions/${encodeURIComponent("t1/fw@pw")}/activity`, pwTok, { activity: "idle", run_id: "r_fw" });
		await post(`${srv.url}/api/v1/towers/t1/sessions/${encodeURIComponent("t1/fx@px")}/ended`, tok, { run_id: "r_fx" });
		const st = await getJson<TowerStatus>(`${srv.url}/api/v1/towers/t1/status`, tok);
		expect(st.flights.find(f => f.id === "fw")).toMatchObject({ activity: "working", activity_changed_at: 1000 });
		expect(st.flights.find(f => f.id === "fd")).toMatchObject({ activity: "idle", activity_changed_at: 2000 });
		expect(st.flights.find(f => f.id === "fo")).toMatchObject({ activity: null, activity_changed_at: null });
		expect(st.flights.find(f => f.id === "fx")).toMatchObject({ presence: "ended", activity: null, activity_changed_at: null });
		for (const pt of [pwTok, pdTok]) {
			const tk = (await (await post(`${srv.url}/api/v1/tickets`, tok, { place_key: "/p1", place_label: "/p1", title: "w", body: "b" })).json()) as { id: number };
			await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, ctrl, { state: "ready", text: "go" });
			await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, pt, { state: "claimed", text: "c" });
		}
		await waitUntil("fd idle from Done", async () => (await getJson<Inbox>(`${srv.url}/api/v1/towers/t1/inbox`, ctrl)).conditions.some(c => c.flight_terminal === "fd@pd" && c.condition === "idle"));
		expect((await getJson<Inbox>(`${srv.url}/api/v1/towers/t1/inbox`, ctrl)).conditions.some(c => c.flight_terminal === "fw@pw")).toBe(false);
		await post(`${srv.url}/api/v1/towers/t1/inbox/read`, ctrl, { conditions: [{ flight_terminal: "fx@px", condition: "ended" }] });
		const ctrlEvents = await openSse(srv.url, ctrl, "?tower_id=t1&scope=inbox_unread_updated");
		await waitUntil("initial SSE frame has conditions 1", async () => ctrlEvents.join("").includes('"conditions":1'));
		const afterInitial = ctrlEvents.length;
		const db = new Database(path.join(home, "airport.db"), { readonly: true });
		const verBefore = db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
		standIn.dropClient();
		await waitUntil("SSE conditions 0 on disconnect", async () => ctrlEvents.slice(afterInitial).join("").includes('"conditions":0'));
		expect(db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version).toBe(verBefore);
		db.close();
		const s2 = await startServer(mkHome());
		await post(`${s2.url}/api/v1/towers`, s2.humanToken, { id: "t2", place_key: "/p2", place_path: "/p2" });
		const p2 = (await mintTokenFile(s2, { role: "pilot", tower_id: "t2", flight_id: "f1", terminal_key: "p1" })).token;
		await addFlight(s2.url, s2.humanToken, "t2", "f1", "p1", p2);
		await post(`${s2.url}/api/v1/towers/t2/sessions/${encodeURIComponent("t2/f1@p1")}/activity`, p2, { activity: "blocked", run_id: "r_f1" });
		expect((await getJson<TowerStatus>(`${s2.url}/api/v1/towers/t2/status`, s2.humanToken)).flights[0]).toMatchObject({ activity: null, activity_changed_at: null, condition: null });
	});
});
