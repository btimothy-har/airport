import { useEffect, useState } from "preact/hooks";
import type { Tower, WorkspaceChannelView } from "./api";
import { Markdown } from "./markdown";
import { formatAgo, interleaveTimeline, parseLabels } from "./state";

export interface ChannelPaneProps {
	towers: Tower[];
	composingTower: string | null;
	channelView: WorkspaceChannelView | null;
	draft: string;
	newSubject: string;
	notice: string | null;
	error: string | null;
	sending: boolean;
	replyInputRef?: { current: HTMLTextAreaElement | null };
	onDraftChange: (text: string) => void;
	onNewSubjectChange: (text: string) => void;
	onComposingTowerChange: (towerId: string) => void;
	onSendReply: (sentNow: boolean) => void;
	onCreateChannel: (sentNow: boolean) => void;
	onClose: () => void;
	onArchive: () => void;
	onUnarchive: () => void;
	onUpdateLabels: (labels: string[]) => void;
	onMoveMessage: (messageId: number, subject: string) => Promise<void>;
	onJumpChannel: (towerId: string, channelId: number) => void;
}

export function ChannelPane({
	towers,
	composingTower,
	channelView,
	draft,
	newSubject,
	notice,
	error,
	sending,
	replyInputRef,
	onDraftChange,
	onNewSubjectChange,
	onComposingTowerChange,
	onSendReply,
	onCreateChannel,
	onClose,
	onArchive,
	onUnarchive,
	onUpdateLabels,
	onMoveMessage,
	onJumpChannel,
}: ChannelPaneProps) {
	const channelKey = channelView ? `${channelView.tower_id}:${channelView.id}` : "";
	const labelsJoined = channelView ? channelView.labels.join(", ") : "";
	const [labelsText, setLabelsText] = useState(labelsJoined);
	const [movingId, setMovingId] = useState<number | null>(null);
	const [moveSubject, setMoveSubject] = useState("");
	const [movingBusy, setMovingBusy] = useState(false);

	useEffect(() => {
		setLabelsText(labelsJoined);
	}, [channelKey, labelsJoined]);

	useEffect(() => {
		setMovingId(null);
		setMoveSubject("");
	}, [channelKey]);

	if (composingTower !== null) {
		const createDisabled = !newSubject.trim() || !draft.trim() || sending;
		return (
			<section class="pane composing">
				<header class="pane-header">
					<button type="button" class="back-btn" onClick={onClose}>Back</button>
					<h2>New channel</h2>
					{towers.length > 0 && (
						<select
							aria-label="Tower"
							value={composingTower}
							onChange={(e) => onComposingTowerChange(e.currentTarget.value)}
						>
							{towers.map((tower) => (
								<option key={tower.id} value={tower.id}>{tower.repo_label || tower.id}</option>
							))}
						</select>
					)}
					<button type="button" onClick={onClose}>Close</button>
				</header>
				<div class="new-channel-form">
					<input
						type="text"
						class="subject-input"
						placeholder="Subject"
						value={newSubject}
						onInput={(e) => onNewSubjectChange(e.currentTarget.value)}
					/>
					{error && <div class="banner error" role="alert">{error}</div>}
					<div class="composer">
						<textarea
							ref={replyInputRef}
							placeholder="Write the opening message…"
							value={draft}
							onInput={(e) => onDraftChange(e.currentTarget.value)}
							onKeyDown={(e) => {
								if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !createDisabled) {
									e.preventDefault();
									onCreateChannel(false);
								}
							}}
						/>
						<div class="composer-actions">
							<span class="hint">⌘↵ send</span>
							<button type="button" disabled={createDisabled} onClick={() => onCreateChannel(true)}>Send now</button>
							<button type="button" class="primary" disabled={createDisabled} onClick={() => onCreateChannel(false)}>Send</button>
						</div>
					</div>
				</div>
			</section>
		);
	}

	if (channelView === null) {
		return (
			<section class="pane empty">
				<p>Pick a channel to read.</p>
			</section>
		);
	}

	const commitLabels = () => {
		const next = parseLabels(labelsText);
		const same = next.length === channelView.labels.length && next.every((label, i) => label === channelView.labels[i]);
		setLabelsText(next.join(", "));
		if (!same) onUpdateLabels(next);
	};

	const submitMove = async (messageId: number) => {
		const subject = moveSubject.trim();
		if (!subject || movingBusy) return;
		setMovingBusy(true);
		try {
			await onMoveMessage(messageId, subject);
			setMovingId(null);
			setMoveSubject("");
		} finally {
			setMovingBusy(false);
		}
	};

	const items = interleaveTimeline(channelView.messages, channelView.moved);
	const replyDisabled = !draft.trim() || sending;

	return (
		<section class="pane">
			<header class="pane-header">
				<button type="button" class="back-btn" onClick={onClose}>Back</button>
				<h2>{channelView.subject}</h2>
				{channelView.waits && <span class="pill warn">your call</span>}
				<input
					type="text"
					class="labels-input"
					aria-label="Labels"
					placeholder="labels (comma-separated)"
					value={labelsText}
					onInput={(e) => setLabelsText(e.currentTarget.value)}
					onBlur={commitLabels}
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							commitLabels();
						}
					}}
				/>
				<button type="button" onClick={channelView.archived ? onUnarchive : onArchive}>
					{channelView.archived ? "Back to inbox" : "Archive"}
				</button>
			</header>

			{notice && <div class="banner notice" role="status">{notice}</div>}
			{error && <div class="banner error" role="alert">{error}</div>}

			<div class="timeline">
				{items.map((item) => {
					if (item.kind === "moved") {
						return (
							<button
								key={`moved-${item.moved.message_id}`}
								type="button"
								class="moved-link"
								onClick={() => onJumpChannel(channelView.tower_id, item.moved.to_channel_id)}
							>
								→ message {item.moved.message_id} moved to “{item.moved.to_subject}”
							</button>
						);
					}
					const m = item.message;
					return (
						<article key={`msg-${m.id}`} class={`message ${m.author_kind === "human" ? "mine" : "controller"}${m.ask === "waits" ? " waiting" : ""}`}>
							<div class="message-meta">
								<strong class="author">{m.author_kind === "human" ? "You" : "Controller"}</strong>
								<span class="time">{formatAgo(m.at)}</span>
								{m.ask === "waits" && <span class="pill warn">your call</span>}
								{m.sent_now && <span class="chip">sent now</span>}
								{m.author_kind === "human" && !m.seen && <span class="chip">not read yet</span>}
								<button
									type="button"
									class="link-btn"
									onClick={() => {
										setMovingId(movingId === m.id ? null : m.id);
										setMoveSubject("");
									}}
								>
									Move out
								</button>
							</div>
							{m.moved_from && (
								<button
									type="button"
									class="moved-link"
									onClick={() => onJumpChannel(channelView.tower_id, m.moved_from!.channel_id)}
								>
									↩ moved from “{m.moved_from.subject}”
								</button>
							)}
							{movingId === m.id && (
								<form
									class="move-form"
									onSubmit={(e) => {
										e.preventDefault();
										void submitMove(m.id);
									}}
								>
									<input
										type="text"
										aria-label="New channel subject"
										placeholder="New channel subject"
										value={moveSubject}
										onInput={(e) => setMoveSubject(e.currentTarget.value)}
									/>
									<button type="submit" disabled={!moveSubject.trim() || movingBusy}>Move</button>
									<button type="button" onClick={() => { setMovingId(null); setMoveSubject(""); }}>Cancel</button>
								</form>
							)}
							<div class="message-body">
								<Markdown text={m.text} />
							</div>
						</article>
					);
				})}
			</div>

			<div class="composer">
				<textarea
					ref={replyInputRef}
					placeholder="Write a reply…"
					value={draft}
					onInput={(e) => onDraftChange(e.currentTarget.value)}
					onKeyDown={(e) => {
						if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !replyDisabled) {
							e.preventDefault();
							onSendReply(false);
						}
					}}
				/>
				<div class="composer-actions">
					<span class="hint">⌘↵ send</span>
					<button type="button" disabled={replyDisabled} onClick={() => onSendReply(true)}>Send now</button>
					<button type="button" class="primary" disabled={replyDisabled} onClick={() => onSendReply(false)}>Send</button>
				</div>
			</div>
		</section>
	);
}
