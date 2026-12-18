import type { components } from "../../client/schema.d.ts";

export type ServerEvent = components["schemas"]["ServerEvent"];
export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "unauthorized";
export type BroadcastLike = {
	postMessage(msg: unknown): void;
	addEventListener(type: "message", fn: (e: { data: unknown }) => void): void;
	removeEventListener(type: "message", fn: (e: { data: unknown }) => void): void;
	close(): void;
};

export interface EventBusOptions {
	url?: string;
	channelName?: string;
	tabId?: string;
	electionMs?: number;
	heartbeatMs?: number;
	leaderTimeoutMs?: number;
	baseBackoffMs?: number;
	maxBackoffMs?: number;
	fetchImpl?: typeof fetch;
	createChannel?: (name: string) => BroadcastLike | null;
	onEvent: (e: ServerEvent) => void;
	onStatus: (s: ConnectionStatus) => void;
	onResync: () => void;
}

type BusMsg =
	| { kind: "hello"; from: string }
	| { kind: "heartbeat"; from: string; lastId: number | null; status: ConnectionStatus }
	| { kind: "event"; from: string; event: ServerEvent }
	| { kind: "resync"; from: string }
	| { kind: "resign"; from: string; lastId: number | null };

const DEFAULT_URL = "/api/v1/events?scope=tower_created,workspace_message,workspace_channel_updated,workspace_unread";

export function createEventBus(opts: EventBusOptions) {
	const url = opts.url ?? DEFAULT_URL;
	const tabId = opts.tabId ?? (crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`);
	const electionMs = opts.electionMs ?? 250;
	const heartbeatMs = opts.heartbeatMs ?? 2000;
	const leaderTimeoutMs = opts.leaderTimeoutMs ?? 5000;
	const baseBackoffMs = opts.baseBackoffMs ?? 500;
	const maxBackoffMs = opts.maxBackoffMs ?? 4000;
	const fetchImpl = opts.fetchImpl ?? fetch;
	const createChannel = opts.createChannel ?? ((n) => (typeof BroadcastChannel === "function" ? new BroadcastChannel(n) : null));

	let running = false, leader = false, unauthorized = false, wasDropped = false;
	let status: ConnectionStatus | null = null;
	let lastId: number | null = null;
	let backoff = baseBackoffMs;
	let ch: BroadcastLike | null = null;
	let abort: AbortController | null = null;
	let electionT: ReturnType<typeof setTimeout> | undefined;
	let leaderT: ReturnType<typeof setTimeout> | undefined;
	let reconnectT: ReturnType<typeof setTimeout> | undefined;
	let heartbeatT: ReturnType<typeof setInterval> | undefined;

	const post = (msg: BusMsg) => ch?.postMessage(msg);
	const setStatus = (s: ConnectionStatus) => { if (status !== s) { status = s; opts.onStatus(s); } };
	const beat = () => post({ kind: "heartbeat", from: tabId, lastId, status: status ?? "connecting" });
	const armElection = (ms: number) => { clearTimeout(electionT); electionT = setTimeout(() => { electionT = undefined; becomeLeader(); }, ms); };
	const armLeader = () => { clearTimeout(leaderT); leaderT = setTimeout(() => { leaderT = undefined; becomeLeader(); }, leaderTimeoutMs); };

	function stepDown() {
		leader = false;
		clearInterval(heartbeatT); heartbeatT = undefined;
		clearTimeout(reconnectT); reconnectT = undefined;
		abort?.abort(); abort = null;
	}

	function handleFrame(raw: string) {
		const data = raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
		if (!data) return;
		let ev: ServerEvent;
		try { ev = JSON.parse(data) as ServerEvent; } catch { return; }
		if (!ev || typeof ev.type !== "string") return;
		if (typeof ev.id === "number") lastId = ev.id;
		if (ev.type === "resync") { opts.onResync(); post({ kind: "resync", from: tabId }); }
		else { opts.onEvent(ev); post({ kind: "event", from: tabId, event: ev }); }
	}

	function scheduleReconnect() {
		if (!running || !leader || unauthorized) return;
		wasDropped = true;
		setStatus("reconnecting");
		beat();
		const delay = backoff;
		backoff = Math.min(backoff * 2, maxBackoffMs);
		clearTimeout(reconnectT);
		reconnectT = setTimeout(() => { reconnectT = undefined; void connect(); }, delay);
	}

	async function connect() {
		if (!running || !leader || unauthorized) return;
		const ac = new AbortController();
		abort = ac;
		const headers: Record<string, string> = lastId != null ? { "Last-Event-ID": String(lastId) } : {};
		try {
			const res = await fetchImpl(url, { credentials: "same-origin", headers, signal: ac.signal });
			if (!running || !leader || ac.signal.aborted) return;
			if (res.status === 401) {
				unauthorized = true;
				clearInterval(heartbeatT); heartbeatT = undefined;
				setStatus("unauthorized");
				beat();
				return;
			}
			if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
			backoff = baseBackoffMs;
			const reconnected = wasDropped;
			wasDropped = false;
			setStatus("connected");
			beat();
			if (reconnected) { opts.onResync(); post({ kind: "resync", from: tabId }); }
			const reader = res.body.getReader();
			const dec = new TextDecoder();
			let buf = "";
			while (running && leader && !ac.signal.aborted) {
				const { done, value } = await reader.read();
				if (done) break;
				buf = (buf + dec.decode(value, { stream: true })).replace(/\r\n/g, "\n");
				for (let sep = buf.indexOf("\n\n"); sep !== -1; sep = buf.indexOf("\n\n")) {
					handleFrame(buf.slice(0, sep));
					buf = buf.slice(sep + 2);
				}
			}
			if (running && leader && !ac.signal.aborted) scheduleReconnect();
		} catch {
			if (running && leader && !ac.signal.aborted && !unauthorized) scheduleReconnect();
		}
	}

	function becomeLeader() {
		if (!running || leader || unauthorized) return;
		clearTimeout(electionT); electionT = undefined;
		clearTimeout(leaderT); leaderT = undefined;
		leader = true;
		beat();
		heartbeatT = setInterval(() => { if (running && leader) beat(); }, heartbeatMs);
		void connect();
	}

	const onMessage = (ev: { data: unknown }) => {
		if (!running || !ev.data || typeof ev.data !== "object") return;
		const msg = ev.data as BusMsg;
		if (!msg.kind || msg.from === tabId) return;
		if (msg.kind === "hello") {
			if (leader) beat();
			else if (!unauthorized && msg.from < tabId && electionT) armElection(electionMs * 2);
		} else if (msg.kind === "heartbeat") {
			if (leader && msg.from >= tabId) return;
			if (leader) stepDown();
			clearTimeout(electionT); electionT = undefined;
			if (msg.lastId != null) lastId = msg.lastId;
			setStatus(msg.status);
			if (msg.status === "unauthorized") { unauthorized = true; clearTimeout(leaderT); leaderT = undefined; }
			else armLeader();
		} else if (msg.kind === "event" && !leader) {
			if (typeof msg.event.id === "number") lastId = msg.event.id;
			armLeader();
			opts.onEvent(msg.event);
		} else if (msg.kind === "resync" && !leader) {
			armLeader();
			opts.onResync();
		} else if (msg.kind === "resign" && !leader && !unauthorized) {
			if (msg.lastId != null) lastId = msg.lastId;
			clearTimeout(leaderT); leaderT = undefined;
			post({ kind: "hello", from: tabId });
			armElection(electionMs);
		}
	};

	const onPageHide = () => stop();

	function start() {
		if (running) return;
		running = true; unauthorized = false; wasDropped = false; backoff = baseBackoffMs;
		setStatus("connecting");
		if (typeof window !== "undefined") window.addEventListener("pagehide", onPageHide);
		ch = createChannel(opts.channelName ?? "airport-sse");
		if (!ch) { becomeLeader(); return; }
		ch.addEventListener("message", onMessage);
		post({ kind: "hello", from: tabId });
		armElection(electionMs);
	}

	function stop() {
		if (!running) return;
		running = false;
		const wasLeader = leader;
		clearTimeout(electionT); electionT = undefined;
		clearTimeout(leaderT); leaderT = undefined;
		stepDown();
		if (typeof window !== "undefined") window.removeEventListener("pagehide", onPageHide);
		if (ch) {
			if (wasLeader) post({ kind: "resign", from: tabId, lastId });
			ch.removeEventListener("message", onMessage);
			ch.close();
			ch = null;
		}
	}

	return { start, stop, isLeader: () => leader };
}
