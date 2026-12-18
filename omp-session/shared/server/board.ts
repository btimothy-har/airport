/** Server implementation of the `board` (message board) domain over `client.messageBoard`. */
import { type AirportClient, ClientError } from "../../../client/index.ts";
import { AirportError } from "../../../core/store/store.ts";
import type { SessionStore } from "../store.ts";
import { ruleRefusalMessage } from "./index.ts";

type BoardDomain = Pick<
	SessionStore,
	| "listBoardTopics"
	| "createBoardTopic"
	| "getBoardTopic"
	| "postBoardMessage"
	| "subscribeBoardTopic"
	| "unsubscribeBoardTopic"
>;

function sessionBoardError(error: unknown): never {
	if (error instanceof ClientError) throw new AirportError(ruleRefusalMessage(error), error.code);
	throw error;
}

export function serverBoard(client: AirportClient): BoardDomain {
	return {
		async listBoardTopics(space, ticketId) {
			try {
				return await client.messageBoard.listTopics(space, ticketId);
			} catch (error) {
				sessionBoardError(error);
			}
		},

		async createBoardTopic(space, req) {
			try {
				return await client.messageBoard.createTopic(space, req);
			} catch (error) {
				sessionBoardError(error);
			}
		},

		async getBoardTopic(topicId) {
			try {
				return await client.messageBoard.getTopic(topicId);
			} catch (error) {
				sessionBoardError(error);
			}
		},

		async postBoardMessage(topicId, req) {
			try {
				return await client.messageBoard.postMessage(topicId, req);
			} catch (error) {
				sessionBoardError(error);
			}
		},

		async subscribeBoardTopic(topicId) {
			try {
				await client.messageBoard.subscribe(topicId);
			} catch (error) {
				sessionBoardError(error);
			}
		},

		async unsubscribeBoardTopic(topicId) {
			try {
				await client.messageBoard.unsubscribe(topicId);
			} catch (error) {
				sessionBoardError(error);
			}
		},
	};
}
