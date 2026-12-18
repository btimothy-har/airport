import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
	ApiError, api, createApi,
	type ServerEvent, type Tower, type WorkspaceChannelSummary, type WorkspaceChannelView,
} from "./api";
import { ChannelPane } from "./ChannelPane";
import { type ConnectionStatus, createEventBus } from "./events";
import { Sidebar } from "./Sidebar";
import {
	clearDraft, draftKey, loadCollapsedTowers, loadDraft,
	saveCollapsedTowers, saveDraft, sortChannels, towerCounts,
} from "./state";

export type TabId = "workspace" | "tickets" | "flights" | "board";
export type WorkspaceKeyAction = "next" | "prev" | "open" | "new" | "reply" | "archive" | "escape" | "blur" | "send";

const UNFOCUSED_KEYS: Record<string, WorkspaceKeyAction> = {
	j: "next", ArrowDown: "next", k: "prev", ArrowUp: "prev",
	Enter: "open", n: "new", r: "reply", a: "archive", Escape: "escape",
};

export function resolveWorkspaceKey(e: {
	key: string; metaKey?: boolean; ctrlKey?: boolean; inField: boolean;
}): WorkspaceKeyAction | null {
	if (e.inField) {
		if (e.key === "Escape") return "blur";
		return (e.metaKey || e.ctrlKey) && e.key === "Enter" ? "send" : null;
	}
	return UNFOCUSED_KEYS[e.key] ?? null;
}

export interface AppProps {
	apiClient?: ReturnType<typeof createApi>;
	createBus?: typeof createEventBus;
	initialTab?: TabId;
	initialStatus?: ConnectionStatus;
	initialTowers?: Tower[];
	initialChannels?: Record<string, WorkspaceChannelSummary[]>;
	initialView?: WorkspaceChannelView | null;
	initialNotice?: string | null;
	initialCollapsed?: Set<string>;
}

const TABS: [TabId, string][] = [
	["workspace", "Workspace"], ["tickets", "Tickets"], ["flights", "Flights"], ["board", "Board"],
];
const PLACEHOLDER_TITLE: Record<Exclude<TabId, "workspace">, string> = {
	tickets: "Tickets", flights: "Flights", board: "Message board",
};
const STATUS_META: Record<ConnectionStatus, [string, string]> = {
	connected: ["Connected", "status"],
	reconnecting: ["Reconnecting…", "status warn"],
	connecting: ["Connecting…", "status"],
	unauthorized: ["Sign in with airport web", "status error"],
};
const STAY_NOTICE = "Kept in inbox: unread messages or an unanswered ask remain.";

export function App(props: AppProps = {}) {
	const client = props.apiClient ?? api;
	const [tab, setTab] = useState<TabId>(props.initialTab ?? "workspace");
	const [status, setStatus] = useState<ConnectionStatus>(props.initialStatus ?? "connecting");
	const [towers, setTowers] = useState<Tower[]>(props.initialTowers ?? []);
	const [channelsByTower, setChannelsByTower] = useState<Record<string, WorkspaceChannelSummary[]>>(props.initialChannels ?? {});
	const [collapsed, setCollapsed] = useState<Set<string>>(() => props.initialCollapsed ?? loadCollapsedTowers());
	const [show, setShow] = useState<"inbox" | "archived">("inbox");
	const [openTarget, setOpenTarget] = useState<{ towerId: string; channelId: number } | null>(() =>
		props.initialView ? { towerId: props.initialView.tower_id, channelId: props.initialView.id } : null,
	);
	const [channelView, setChannelView] = useState<WorkspaceChannelView | null>(props.initialView ?? null);
	const [composingTower, setComposingTower] = useState<string | null>(null);
	const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
	const [draft, setDraft] = useState("");
	const [newSubject, setNewSubject] = useState("");
	const [notice, setNotice] = useState<string | null>(props.initialNotice ?? null);
	const [error, setError] = useState<string | null>(null);
	const [inFlight, setInFlight] = useState<Set<string>>(() => new Set());

	const replyInputRef = useRef<HTMLTextAreaElement | null>(null);
	const seenSentRef = useRef<Set<string>>(new Set());
	const inFlightRef = useRef<Set<string>>(new Set());

	const visibleKeys = useMemo(() => {
		const keys: string[] = [];
		for (const t of towers) {
			if (!collapsed.has(t.id)) {
				for (const ch of sortChannels(channelsByTower[t.id] ?? [])) keys.push(`${t.id}:${ch.id}`);
			}
		}
		return keys;
	}, [towers, collapsed, channelsByTower]);

	const totals = useMemo(() => {
		let waiting = 0, unread = 0;
		for (const list of Object.values(channelsByTower)) {
			const c = towerCounts(list);
			waiting += c.waiting;
			unread += c.unread;
		}
		return { waiting, unread };
	}, [channelsByTower]);

	const live = useRef({ tab, show, openTarget, channelView, composingTower, towers, highlightedKey, draft, newSubject, inFlight, visibleKeys });
	live.current = { tab, show, openTarget, channelView, composingTower, towers, highlightedKey, draft, newSubject, inFlight, visibleKeys };

	const isSameOpen = (t: { towerId: string; channelId: number }) =>
		live.current.openTarget?.towerId === t.towerId && live.current.openTarget?.channelId === t.channelId;

	function handleError(err: unknown, surface: boolean) {
		if (err instanceof ApiError && err.status === 401) setStatus("unauthorized");
		else if (surface) setError(err instanceof Error ? err.message : String(err));
	}

	async function runAction(key: string, fn: () => Promise<void>) {
		if (inFlightRef.current.has(key)) return;
		inFlightRef.current.add(key);
		setInFlight(new Set(inFlightRef.current));
		setError(null);
		try {
			await fn();
		} catch (err) {
			handleError(err, true);
		} finally {
			inFlightRef.current.delete(key);
			setInFlight(new Set(inFlightRef.current));
		}
	}

	async function refreshTowerChannels(towerId: string, filter = live.current.show) {
		try {
			const list = await client.listChannels(towerId, { show: filter });
			setChannelsByTower((prev) => ({ ...prev, [towerId]: list }));
		} catch (err) { handleError(err, false); }
	}

	async function refreshOpenChannel(target = live.current.openTarget) {
		if (!target) return;
		try {
			const view = await client.getChannel(target.towerId, target.channelId);
			if (isSameOpen(target)) setChannelView(view);
		} catch (err) { handleError(err, false); }
	}

	async function refreshAll(filter = live.current.show) {
		try {
			const list = await client.listTowers();
			setTowers(list);
			await Promise.all(list.map((t) => refreshTowerChannels(t.id, filter)));
			await refreshOpenChannel();
		} catch (err) { handleError(err, false); }
	}

	function markVisibleSeen(view: WorkspaceChannelView | null) {
		if (!view || typeof document === "undefined" || document.visibilityState !== "visible") return;
		const ids = view.messages
			.filter((m) => m.author_kind === "controller" && !m.seen && !seenSentRef.current.has(`${view.tower_id}:${m.id}`))
			.map((m) => m.id);
		if (ids.length === 0) return;
		for (const id of ids) seenSentRef.current.add(`${view.tower_id}:${id}`);
		client.markSeen(view.tower_id, ids).catch((err) => {
			for (const id of ids) seenSentRef.current.delete(`${view.tower_id}:${id}`);
			handleError(err, false);
		});
	}

	function openChannel(towerId: string, channelId: number) {
		const target = { towerId, channelId };
		if (!isSameOpen(target)) setChannelView(null);
		setComposingTower(null); setError(null); setNotice(null);
		setOpenTarget(target);
		setHighlightedKey(`${towerId}:${channelId}`);
		setDraft(loadDraft(draftKey({ kind: "channel", towerId, channelId })));
		void refreshOpenChannel(target);
	}

	function startNewChannel(towerId?: string) {
		const target = towerId ?? live.current.openTarget?.towerId ?? live.current.towers[0]?.id ?? null;
		if (!target) return;
		setOpenTarget(null); setChannelView(null); setError(null); setNotice(null);
		setComposingTower(target);
		setDraft(loadDraft(draftKey({ kind: "new", towerId: target })));
		setNewSubject(loadDraft(draftKey({ kind: "new-subject", towerId: target })));
	}

	function closePane() {
		setOpenTarget(null); setChannelView(null); setComposingTower(null); setNotice(null); setError(null);
	}

	function sendReply(sentNow: boolean) {
		const target = live.current.openTarget, text = live.current.draft;
		if (!target || !text.trim()) return;
		const dKey = draftKey({ kind: "channel", ...target });
		void runAction(`send:${target.towerId}:${target.channelId}`, async () => {
			await client.postMessage(target.towerId, target.channelId, { text, sent_now: sentNow });
			if (loadDraft(dKey) === text) clearDraft(dKey);
			if (isSameOpen(target) && live.current.draft === text) setDraft("");
			await Promise.all([refreshTowerChannels(target.towerId), refreshOpenChannel(target)]);
		});
	}

	function createNewChannel(sentNow: boolean) {
		const towerId = live.current.composingTower, rawSubject = live.current.newSubject, subject = rawSubject.trim(), text = live.current.draft;
		if (!towerId || !subject || !text.trim()) return;
		const dKey = draftKey({ kind: "new", towerId }), sKey = draftKey({ kind: "new-subject", towerId });
		void runAction(`create:${towerId}`, async () => {
			const res = await client.createChannel(towerId, { subject, text, sent_now: sentNow });
			if (loadDraft(dKey) === text) clearDraft(dKey);
			if (loadDraft(sKey) === rawSubject) clearDraft(sKey);
			await refreshTowerChannels(towerId);
			openChannel(towerId, res.channel_id);
		});
	}

	function archiveOpenChannel() {
		const target = live.current.openTarget;
		if (!target) return;
		void runAction(`archive:${target.towerId}:${target.channelId}`, async () => {
			const res = await client.archiveChannel(target.towerId, target.channelId);
			if (res.stays) {
				setNotice(STAY_NOTICE);
				await Promise.all([refreshTowerChannels(target.towerId), refreshOpenChannel(target)]);
			} else {
				if (isSameOpen(target)) closePane();
				await refreshTowerChannels(target.towerId);
			}
		});
	}

	function patchOpenChannel(kind: string, body: { archive_through?: number; labels?: string[] }) {
		const target = live.current.openTarget;
		if (!target) return;
		void runAction(`${kind}:${target.towerId}:${target.channelId}`, async () => {
			const view = await client.updateChannel(target.towerId, target.channelId, body);
			if (isSameOpen(target)) {
				setChannelView(view);
				if (body.archive_through === 0) setNotice(null);
			}
			await refreshTowerChannels(target.towerId);
		});
	}

	useEffect(() => {
		void refreshAll();
		const bus = (props.createBus ?? createEventBus)({
			onEvent: (ev: ServerEvent) => {
				if (ev.type === "tower_created") { void refreshAll(); return; }
				const data = ev.data as { tower_id?: string; channel_id?: number };
				const towerId = ev.tower_id ?? data?.tower_id;
				if (!towerId) return;
				if (ev.type === "workspace_message" || ev.type === "workspace_channel_updated" || ev.type === "workspace_unread") {
					void refreshTowerChannels(towerId);
					if (ev.type !== "workspace_unread" && live.current.openTarget?.towerId === towerId && live.current.openTarget?.channelId === data?.channel_id) {
						void refreshOpenChannel(live.current.openTarget);
					}
				}
			},
			onStatus: setStatus,
			onResync: () => void refreshAll(),
		});
		bus.start();
		return () => bus.stop();
	}, []);

	useEffect(() => { markVisibleSeen(channelView); }, [channelView]);

	useEffect(() => {
		if (typeof document === "undefined") return;
		const onVis = () => markVisibleSeen(live.current.channelView);
		const onKey = (e: KeyboardEvent) => {
			if (e.defaultPrevented || live.current.tab !== "workspace") return;
			const active = document.activeElement;
			const inField = active !== null && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.tagName === "SELECT");
			const action = resolveWorkspaceKey({ key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, inField });
			if (!action) return;
			e.preventDefault();
			if (action === "blur") (active as HTMLElement | null)?.blur?.();
			else if (action === "send") live.current.openTarget ? sendReply(false) : live.current.composingTower && createNewChannel(false);
			else if (action === "next" || action === "prev") {
				const keys = live.current.visibleKeys;
				if (!keys.length) return;
				const idx = live.current.highlightedKey ? keys.indexOf(live.current.highlightedKey) : -1;
				setHighlightedKey(keys[action === "next" ? (idx + 1) % keys.length : idx <= 0 ? keys.length - 1 : idx - 1]);
			} else if (action === "open") {
				const key = live.current.highlightedKey;
				const sep = key ? key.lastIndexOf(":") : -1;
				const id = sep > 0 ? Number(key!.slice(sep + 1)) : Number.NaN;
				if (Number.isFinite(id)) openChannel(key!.slice(0, sep), id);
			} else if (action === "new") startNewChannel();
			else if (action === "reply") replyInputRef.current?.focus();
			else if (action === "archive") archiveOpenChannel();
			else if (action === "escape") closePane();
		};
		document.addEventListener("visibilitychange", onVis);
		window.addEventListener("keydown", onKey);
		return () => { document.removeEventListener("visibilitychange", onVis); window.removeEventListener("keydown", onKey); };
	}, []);

	const openKey = openTarget ? `${openTarget.towerId}:${openTarget.channelId}` : null;
	const sendingKey = openTarget ? `send:${openTarget.towerId}:${openTarget.channelId}` : composingTower ? `create:${composingTower}` : "";
	const [statusText, statusClass] = STATUS_META[status];

	return (
		<div class="shell">
			<header class="topbar">
				<nav class="tabs" role="tablist">
					{TABS.map(([id, label]) => (
						<button key={id} type="button" role="tab" aria-selected={tab === id} class={tab === id ? "tab active" : "tab"} onClick={() => setTab(id)}>
							{label}
							{id === "workspace" && totals.waiting > 0 && <span class="pill warn">{totals.waiting} waiting</span>}
							{id === "workspace" && totals.unread > 0 && <span class="pill accent">{totals.unread} unread</span>}
						</button>
					))}
				</nav>
				<span class={statusClass} role="status">{statusText}</span>
			</header>
			{tab !== "workspace" ? (
				<main class="placeholder">{PLACEHOLDER_TITLE[tab]} — coming in a later update.</main>
			) : (
				<main class="workspace" data-pane={openTarget || composingTower ? "detail" : "list"}>
					<Sidebar
						towers={towers} channelsByTower={channelsByTower} collapsed={collapsed} show={show}
						openKey={openKey} highlightedKey={highlightedKey}
						onToggleShow={(next) => { setShow(next); for (const t of live.current.towers) void refreshTowerChannels(t.id, next); }}
						onNewChannel={startNewChannel}
						onToggleTower={(towerId) => setCollapsed((prev) => {
							const next = new Set(prev);
							next.has(towerId) ? next.delete(towerId) : next.add(towerId);
							saveCollapsedTowers(next);
							return next;
						})}
						onOpenChannel={openChannel}
					/>
					<ChannelPane
						towers={towers} composingTower={composingTower} channelView={channelView}
						draft={draft} newSubject={newSubject} notice={notice} error={error}
						sending={inFlight.has(sendingKey)} replyInputRef={replyInputRef}
						onDraftChange={(text) => {
							setDraft(text);
							if (live.current.openTarget) saveDraft(draftKey({ kind: "channel", ...live.current.openTarget }), text);
							else if (live.current.composingTower) saveDraft(draftKey({ kind: "new", towerId: live.current.composingTower }), text);
						}}
						onNewSubjectChange={(text) => {
							setNewSubject(text);
							if (live.current.composingTower) saveDraft(draftKey({ kind: "new-subject", towerId: live.current.composingTower }), text);
						}}
						onComposingTowerChange={(towerId) => {
							setComposingTower(towerId);
							setDraft(loadDraft(draftKey({ kind: "new", towerId })));
							setNewSubject(loadDraft(draftKey({ kind: "new-subject", towerId })));
						}}
						onSendReply={sendReply} onCreateChannel={createNewChannel} onClose={closePane}
						onArchive={archiveOpenChannel}
						onUnarchive={() => patchOpenChannel("unarchive", { archive_through: 0 })}
						onUpdateLabels={(labels) => patchOpenChannel("labels", { labels })}
						onMoveMessage={async (messageId, subject) => {
							const target = live.current.openTarget;
							if (!target) return;
							await runAction(`move:${target.towerId}:${messageId}`, async () => {
								await client.moveMessage(target.towerId, messageId, subject);
								await Promise.all([refreshTowerChannels(target.towerId), refreshOpenChannel(target)]);
							});
						}}
						onJumpChannel={openChannel}
					/>
				</main>
			)}
		</div>
	);
}
