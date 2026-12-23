/**
 * Error hierarchy for the airport HTTP client.
 * Domain subclasses mirror today's `core/store/` error names so callers rewire cleanly,
 * while `NotImplementedError` surfaces HTTP 501 stub routes uniformly.
 */

export class ClientError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code: string,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = new.target.name;
	}
}

export type ClientErrorConstructor = new (message: string, status: number, code: string) => ClientError;

export class NotImplementedError extends ClientError {
	constructor(
		message: string,
		readonly method: string,
		readonly path: string,
	) {
		super(message, 501, "not_implemented");
	}
}

export class AirportError extends ClientError {
	readonly kind: string;

	constructor(message: string, status: number, code: string) {
		super(message, status, code);
		this.kind = code;
	}
}

export class TicketError extends ClientError {}
export class MessageBoardError extends ClientError {}
export class ScratchpadError extends ClientError {}
export class PlanError extends ClientError {}
export class DeliveryError extends ClientError {}
export class CheckpointError extends ClientError {}
