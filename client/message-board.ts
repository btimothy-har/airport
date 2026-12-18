import { MessageBoardError } from "./errors.ts";
import { encodeSegment, type HttpClient } from "./http.ts";
import type { components } from "./schema.d.ts";

export type MessageBoardAuthorKind = components["schemas"]["MessageBoardAuthorKind"];
export type MessageBoardPost = components["schemas"]["MessageBoardPost"];
export type MessageBoardTopicSummary = components["schemas"]["MessageBoardTopicSummary"];
export type MessageBoardTopicListResponse = components["schemas"]["MessageBoardTopicListResponse"];
export type MessageBoardTopicView = components["schemas"]["MessageBoardTopicView"];
export type CreateMessageBoardTopicRequest = components["schemas"]["CreateMessageBoardTopicRequest"];
export type PostMessageBoardMessageRequest = components["schemas"]["PostMessageBoardMessageRequest"];

export interface MessageBoardClient {
	listTopics(towerId: string, ticketId?: number): Promise<MessageBoardTopicSummary[]>;
	createTopic(towerId: string, req: CreateMessageBoardTopicRequest): Promise<MessageBoardTopicView>;
	getTopic(topicId: number): Promise<MessageBoardTopicView>;
	postMessage(topicId: number, req: PostMessageBoardMessageRequest): Promise<MessageBoardPost>;
	subscribe(topicId: number): Promise<void>;
	unsubscribe(topicId: number): Promise<void>;
}

export function createMessageBoardClient(http: HttpClient): MessageBoardClient {
	return {
		async listTopics(towerId, ticketId) {
			const res = await http.request<MessageBoardTopicListResponse>({
				method: "GET",
				path: `/api/v1/towers/${encodeSegment(towerId)}/message-board/topics`,
				query: { ticket_id: ticketId },
				errorClass: MessageBoardError,
			});
			return res.topics;
		},

		createTopic(towerId, req) {
			return http.request<MessageBoardTopicView>({
				method: "POST",
				path: `/api/v1/towers/${encodeSegment(towerId)}/message-board/topics`,
				body: req,
				errorClass: MessageBoardError,
			});
		},

		getTopic(topicId) {
			return http.request<MessageBoardTopicView>({
				method: "GET",
				path: `/api/v1/message-board/topics/${encodeSegment(topicId)}`,
				errorClass: MessageBoardError,
			});
		},

		postMessage(topicId, req) {
			return http.request<MessageBoardPost>({
				method: "POST",
				path: `/api/v1/message-board/topics/${encodeSegment(topicId)}/posts`,
				body: req,
				errorClass: MessageBoardError,
			});
		},

		subscribe(topicId) {
			return http.request<void>({
				method: "POST",
				path: `/api/v1/message-board/topics/${encodeSegment(topicId)}/subscribe`,
				errorClass: MessageBoardError,
			});
		},

		unsubscribe(topicId) {
			return http.request<void>({
				method: "DELETE",
				path: `/api/v1/message-board/topics/${encodeSegment(topicId)}/subscribe`,
				errorClass: MessageBoardError,
			});
		},
	};
}
