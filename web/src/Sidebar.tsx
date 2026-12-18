import type { Tower, WorkspaceChannelSummary } from "./api";
import { formatAgo, sortChannels, towerCounts } from "./state";

export interface SidebarProps {
	towers: Tower[];
	channelsByTower: Record<string, WorkspaceChannelSummary[]>;
	collapsed: Set<string>;
	show: "inbox" | "archived";
	openKey: string | null;
	highlightedKey: string | null;
	onToggleShow: (show: "inbox" | "archived") => void;
	onNewChannel: (towerId?: string) => void;
	onToggleTower: (towerId: string) => void;
	onOpenChannel: (towerId: string, channelId: number) => void;
}

export function Sidebar({
	towers,
	channelsByTower,
	collapsed,
	show,
	openKey,
	highlightedKey,
	onToggleShow,
	onNewChannel,
	onToggleTower,
	onOpenChannel,
}: SidebarProps) {
	return (
		<aside class="sidebar">
			<div class="sidebar-controls">
				<div class="filter-group" role="group" aria-label="Channel filter">
					<button
						type="button"
						class={`filter-btn${show === "inbox" ? " active" : ""}`}
						aria-pressed={show === "inbox"}
						onClick={() => onToggleShow("inbox")}
					>
						Inbox
					</button>
					<button
						type="button"
						class={`filter-btn${show === "archived" ? " active" : ""}`}
						aria-pressed={show === "archived"}
						onClick={() => onToggleShow("archived")}
					>
						Archived
					</button>
				</div>
				<button type="button" class="new-btn" onClick={() => onNewChannel()}>
					+ New
				</button>
			</div>

			{towers.length === 0 ? (
				<p class="empty-note">No towers yet.</p>
			) : (
				<div class="tower-list">
					{towers.map((tower) => {
						const channels = sortChannels(channelsByTower[tower.id] ?? []);
						const { waiting, unread } = towerCounts(channels);
						const isCollapsed = collapsed.has(tower.id);
						return (
							<section key={tower.id} class="tower-group">
								<button
									type="button"
									class="tower-header"
									aria-expanded={!isCollapsed}
									onClick={() => onToggleTower(tower.id)}
								>
									<span class="chevron" aria-hidden="true">{isCollapsed ? "▸" : "▾"}</span>
									<span class="tower-name">{tower.repo_label || tower.id}</span>
									<span class="tower-badges">
										{waiting > 0 && <span class="pill warn">{waiting} waiting</span>}
										{unread > 0 && <span class="pill accent">{unread} unread</span>}
									</span>
								</button>
								{!isCollapsed && (
									<div class="channel-list">
										{channels.length === 0 ? (
											<p class="empty-note">No {show} channels.</p>
										) : (
											channels.map((ch) => {
												const key = `${tower.id}:${ch.id}`;
												const isOpen = openKey === key;
												const isHighlighted = highlightedKey === key;
												const author = ch.last_message.author_kind === "human" ? "you" : "controller";
												return (
													<button
														key={ch.id}
														type="button"
														class={`channel-row${isOpen ? " open" : ""}${isHighlighted ? " highlighted" : ""}${ch.waits ? " waiting" : ""}`}
														aria-current={isOpen ? "true" : undefined}
														data-highlighted={isHighlighted ? "true" : undefined}
														onClick={() => onOpenChannel(tower.id, ch.id)}
													>
														<div class="channel-row-body">
															<div class="channel-top">
																<span class="channel-subject">{ch.subject}</span>
																<span class="time">{formatAgo(ch.last_message.at)}</span>
															</div>
															<div class="channel-preview">
																{author}: {ch.last_message.text}
															</div>
															{(ch.waits || ch.unread_for_human > 0 || ch.labels.length > 0) && (
																<div class="channel-tags">
																	{ch.waits && <span class="pill warn">your call</span>}
																	{ch.unread_for_human > 0 && <span class="pill accent">{ch.unread_for_human}</span>}
																	{ch.labels.map((label) => (
																		<span key={label} class="chip">{label}</span>
																	))}
																</div>
															)}
														</div>
													</button>
												);
											})
										)}
									</div>
								)}
							</section>
						);
					})}
				</div>
			)}
		</aside>
	);
}
