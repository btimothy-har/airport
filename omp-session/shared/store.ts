/** The session-side store interface: operations the extension performs through the airport server. */
import type {
	AckMode,
	AnswerPlanRequest,
	AssignFlightRequest,
	CompactionCheckpoint,
	CompactionCheckpointListQuery,
	CompactionCheckpointListResponse,
	CreateCompactionCheckpointRequest,
	CreateMessageBoardTopicRequest,
	Delivery,
	EventStream,
	EventStreamOptions,
	EventType,
	InboxConditionEntry,
	InboxUnreadCounts,
	MarkInboxReadRequest,
	MessageBoardPost,
	MessageBoardTopicSummary,
	MessageBoardTopicView,
	NewFlightRequest,
	PostMessageBoardMessageRequest,
	SendMessageRequest,
	TowerStatusResponse,
} from "../../client/index.ts";
import { serverConfigOf } from "../../core/host/server-env.ts";
import { type Act, type EndStepResult, type FileInput, type ItemAnswer, type Plan, PlanError, type StartStepResult, type Step, type Who } from "../../core/store/plans.ts";
import type { Entry as PadEntry, Found } from "../../core/store/scratchpad.ts";
import { AirportError, type Tower } from "../../core/store/store.ts";
import type { CloseReason, FileTicketInput, Label, LabelColour, LabelInUse, ListedTicket, LogEntry, LogKind, Message, Note, SessionRow, Ticket, TicketDetail, TicketState, WaitRef } from "../../core/store/tickets/types.ts";
import { serverSessionStore } from "./server/index.ts";

export const NO_TOWER = "this workspace has no tower yet";

export interface SessionInbox {
	counts: InboxUnreadCounts;
	entries: (LogEntry<LogKind> & { id: number })[];
	/** Unread pilot messages from the board. */
	posts: (Message & { id: number })[];
	conditions: InboxConditionEntry[];
	cursor: number;
	post_cursor: number;
	status?: TowerStatusResponse;
}

export type DeliveryStreamOptions = Pick<EventStreamOptions, "lastEventId" | "sessionKey" | "runId" | "onEvent" | "onResync" | "onError">;

export interface SessionStoreOptions {
	/** HTTP request deadline in milliseconds (defaults to `DEFAULT_REQUEST_TIMEOUT_MS`). */
	timeoutMs?: number;
}

export type PlanEndInterruptionKind = "aborted" | "lost_connection" | "server_error";
export type PlanEndDelivery = "accepted" | "indeterminate";

/** Thrown by `planEndStep` when a checked step's end request was accepted or possibly sent and waiting was interrupted before a reply arrived. */
export class PlanEndInterruptedError extends PlanError {
	constructor(
		readonly stepId: string,
		readonly kind: PlanEndInterruptionKind,
		readonly delivery: PlanEndDelivery,
		options?: ErrorOptions,
	) {
		super(
			delivery === "accepted"
				? kind === "aborted"
					? `waiting for the check on ${stepId} was cancelled`
					: `lost connection while waiting for the check on ${stepId}`
				: kind === "aborted"
					? `ending ${stepId} was cancelled before a server response arrived`
					: kind === "lost_connection"
						? `lost connection while ending ${stepId} before a server response arrived`
						: `the airport server returned an error while ending ${stepId}`,
			options,
		);
		this.name = "PlanEndInterruptedError";
	}
}

export interface SessionStore {
	// Towers & sessions
	loadTower(space: string): Promise<Tower | undefined>;
	needTower(space: string): Promise<Tower>;
	reportsOff(space: string): Promise<boolean>;
	registerSession(space: string, row: { key: string; terminal: string; runId?: string }): Promise<void>;
	placeSession(space: string, key: string, terminal: string, worktree: string): Promise<void>;
	identifySession(space: string, key: string, terminal: string, omp: string): Promise<void>;
	sessionRow(space: string, key: string): Promise<SessionRow | undefined>;
	claimFolder(space: string): Promise<void>;
	towerStatus(space: string, opts?: { signal?: AbortSignal }): Promise<TowerStatusResponse>;
	serverCommit(): Promise<string | undefined>;

	// Plans
	planByFlight(space: string, flightId: string): Promise<Plan | undefined>;
	planById(space: string, planId: number): Promise<Plan | undefined>;
	planFileFlight(space: string, flightId: string, input: FileInput): Promise<{ plan: Plan } | { why: string }>;
	planStartStep(space: string, flightId: string, stepId: string, spec?: string): Promise<StartStepResult | { why: string }>;
	planAnswerItems(space: string, flightId: string, stepId: string, answers: ItemAnswer[]): Promise<{ plan: Plan } | { why: string }>;
	planEndStep(space: string, flightId: string, stepId: string, result: string, signal?: AbortSignal): Promise<EndStepResult | { why: string }>;
	planStep(space: string, flightId: string, stepId: string): Promise<{ planId: number; step: Step } | { why: string }>;
	planStepById(space: string, planId: number, stepId: string): Promise<{ step: Step } | { why: string }>;
	planActFlight(space: string, flightId: string, act: Act, who: Who): Promise<{ plan: Plan } | { why: string }>;
	// Scratchpad
	writeScratchpad(space: string, text: string, standingRule: boolean, evidence?: string): Promise<PadEntry>;
	findScratchpad(space: string, query: { text?: string; standingRule?: boolean; struck?: boolean; limit?: number }): Promise<Found>;
	getScratchpad(space: string, ids: number[]): Promise<PadEntry[]>;
	strikeScratchpad(space: string, id: number, reason: string): Promise<PadEntry>;
	allScratchpad(space: string): Promise<PadEntry[]>;

	// Compaction checkpoints
	createCheckpoint(space: string, req: CreateCompactionCheckpointRequest): Promise<CompactionCheckpoint>;
	listCheckpoints(space: string, query?: CompactionCheckpointListQuery): Promise<CompactionCheckpointListResponse>;
	getCheckpoint(space: string, seq: number): Promise<CompactionCheckpoint>;

	// Deliveries
	listPendingDeliveries(terminalKey: string): Promise<Delivery[]>;
	claimDelivery(deliveryId: number): Promise<Delivery>;
	ackDelivery(deliveryId: number, mode: AckMode): Promise<Delivery>;
	subscribeDeliveries(towerId: string, options: DeliveryStreamOptions): Promise<EventStream>;
	subscribeTowerEvents(towerId: string, scope: readonly EventType[], options: DeliveryStreamOptions): Promise<EventStream>;

	// Tickets
	listTickets(space: string, repos: string[], states?: readonly TicketState[]): Promise<ListedTicket[]>;
	getTicket(space: string, id: number): Promise<TicketDetail>;
	fileTicket(space: string, input: FileTicketInput): Promise<Ticket>;
	claimTicket(space: string, id: number, text?: string): Promise<Ticket>;
	blockTicket(space: string, id: number, text: string, branch: string | undefined): Promise<Ticket>;
	noteTicket(space: string, id: number, by: string, text: string, branch?: string, explicitBranch?: boolean): Promise<Note>;
	doneTickets(space: string, ids: number[], text: string, opts: { pull?: string; branch?: string }): Promise<Ticket[]>;
	releaseTicket(space: string, id: number, text: string, branch: string | undefined, explicitBranch: boolean): Promise<Ticket>;
	readyTickets(space: string, repo: string, ids: number[], text?: string): Promise<Ticket[]>;
	underTickets(space: string, ids: number[], parent: number | null): Promise<Ticket[]>;
	afterTicket(space: string, id: number, after: number[]): Promise<WaitRef[]>;
	labelTicket(space: string, id: number, labels: string[]): Promise<Label[]>;
	colourLabel(space: string, name: string, colour: LabelColour): Promise<Label>;
	closeTicket(space: string, id: number, as: CloseReason, text?: string): Promise<Ticket>;
	labelsInUse(space: string, repos: readonly string[]): Promise<LabelInUse[]>;
	placesFiledBy(space: string, author: string): Promise<{ key: string; label: string }[]>;

	// Inbox & controller state
	inbox(space: string, opts?: { includeStatus?: boolean }): Promise<SessionInbox>;
	markInboxRead(space: string, input: MarkInboxReadRequest): Promise<InboxUnreadCounts>;
	watch(space: string): Promise<number>;
	setWatch(space: string, seconds: number): Promise<void>;

	// Message board
	listBoardTopics(space: string, ticketId?: number): Promise<MessageBoardTopicSummary[]>;
	createBoardTopic(space: string, req: CreateMessageBoardTopicRequest): Promise<MessageBoardTopicView>;
	getBoardTopic(topicId: number): Promise<MessageBoardTopicView>;
	postBoardMessage(topicId: number, req: PostMessageBoardMessageRequest): Promise<MessageBoardPost>;
	subscribeBoardTopic(topicId: number): Promise<void>;
	unsubscribeBoardTopic(topicId: number): Promise<void>;

	// Machine actions
	sendMessage(space: string, req: SendMessageRequest, opts?: { signal?: AbortSignal }): Promise<string>;
	listMachineSessions(space: string, opts?: { flight?: string; limit?: number; signal?: AbortSignal }): Promise<string>;
	assignFlight(space: string, flightId: string, req: AssignFlightRequest, opts?: { signal?: AbortSignal }): Promise<string>;
	answerPlan(space: string, planId: number, req: AnswerPlanRequest, opts?: { signal?: AbortSignal }): Promise<string>;
	parkFlight(space: string, flightId: string): Promise<string>;
	closeFlight(space: string, flightId: string): Promise<string>;
	newFlight(space: string, req: NewFlightRequest): Promise<string>;
	startFlight(space: string, flightId: string): Promise<string>;
}

/** Opens the session store using the server configured in the session environment. */
export function openSessionStore(env: NodeJS.ProcessEnv, options?: SessionStoreOptions): SessionStore {
	const config = serverConfigOf(env);
	if (config === undefined) throw new AirportError("server configuration is required: set AIRPORT_SERVER_URL or AIRPORT_SERVER_URL_FILE");
	return serverSessionStore(config, options);
}
