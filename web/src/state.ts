import type { components } from "../../client/schema.d.ts";

type WorkspaceChannelSummary = components["schemas"]["WorkspaceChannelSummary"];
type WorkspaceMessage = components["schemas"]["WorkspaceMessage"];
type WorkspaceMovedOut = components["schemas"]["WorkspaceMovedOut"];

export function sortChannels(channels: WorkspaceChannelSummary[]): WorkspaceChannelSummary[] {
	const channelPriority = (channel: WorkspaceChannelSummary) => channel.waits ? 2 : channel.unread_for_human > 0 ? 1 : 0;
	return [...channels].sort((a, b) => channelPriority(b) - channelPriority(a) || b.last_message.at - a.last_message.at || b.id - a.id);
}

export function towerCounts(channels: WorkspaceChannelSummary[]): { waiting: number; unread: number } {
	let waiting = 0, unread = 0;
	for (const channel of channels) {
		if (channel.waits === true) waiting++;
		unread += channel.unread_for_human;
	}
	return { waiting, unread };
}

export type TimelineItem = { kind: "message"; id: number; message: WorkspaceMessage }
	| { kind: "moved"; id: number; moved: WorkspaceMovedOut };

export function interleaveTimeline(messages: WorkspaceMessage[], moved: WorkspaceMovedOut[]): TimelineItem[] {
	const items = messages.map<TimelineItem>((message) => ({ kind: "message", id: message.id, message }));
	for (const notice of moved) items.push({ kind: "moved", id: notice.message_id, moved: notice });
	// Stable sort keeps messages before moved notices on ties.
	return items.sort((a, b) => a.id - b.id);
}

export function parseLabels(input: string): string[] {
	const labels = new Set<string>();
	for (const label of input.trim().toLowerCase().split(/[,\s]+/)) {
		if (/^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/.test(label) && !label.includes("--")) labels.add(label);
	}
	return [...labels].sort().slice(0, 8);
}

export type DraftTarget = { kind: "channel"; towerId: string; channelId: number }
	| { kind: "new" | "new-subject"; towerId: string };

export function draftKey(target: DraftTarget): string {
	return target.kind === "channel" ? `channel:${target.towerId}:${target.channelId}` : `${target.kind}:${target.towerId}`;
}

function readStored(key: string, storage?: Storage): string | null {
	try { return (storage ?? globalThis.localStorage)?.getItem(key) ?? null; }
	catch { return null; } // Persistence is best-effort when storage access is blocked.
}

function writeStored(key: string, value: string | null, storage?: Storage): void {
	try {
		const target = storage ?? globalThis.localStorage;
		if (value === null) target?.removeItem(key);
		else target?.setItem(key, value);
	} catch { /* Storage access or writes may be blocked. */ }
}

export function loadDraft(key: string, storage?: Storage): string {
	return readStored(`airport:draft:${key}`, storage) ?? "";
}

export function saveDraft(key: string, text: string, storage?: Storage): void {
	writeStored(`airport:draft:${key}`, text || null, storage);
}

export function clearDraft(key: string, storage?: Storage): void {
	saveDraft(key, "", storage);
}

const collapsedKey = "airport:collapsed";

export function loadCollapsedTowers(storage?: Storage): Set<string> {
	let ids: unknown;
	try {
		ids = JSON.parse(readStored(collapsedKey, storage) ?? "[]");
	} catch { return new Set(); } // Ignore malformed persisted JSON.
	return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
}

export function saveCollapsedTowers(ids: Set<string>, storage?: Storage): void {
	writeStored(collapsedKey, JSON.stringify([...ids]), storage);
}

export function formatAgo(epochSec: number, nowSec = Math.floor(Date.now() / 1000)): string {
	const age = nowSec - epochSec;
	if (age < 60) return "now";
	if (age < 3600) return `${Math.floor(age / 60)}m`;
	if (age < 86400) return `${Math.floor(age / 3600)}h`;
	return `${Math.floor(age / 86400)}d`;
}
