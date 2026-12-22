import { onTestFinished } from "bun:test";
/** A stand-in for the Anthropic API for a real omp in a test: it answers each request that carries tools from a script and records every request. */
export type Reply = "text" | { tool: string; input: object };
type Part = { type: string; text?: string; is_error?: boolean; content?: string | { text?: string }[] };
type Message = { role: string; content: Part[] | string };
export type ProviderRequest = { model: string; system?: { text: string }[]; tools?: { name: string; input_schema?: { properties?: Record<string, unknown> } }[]; messages: Message[] };

/** The parts of a message; a message whose content is a plain string has none. */
export const partsOf = (message?: Message): Part[] => (message && Array.isArray(message.content) ? message.content : []);
/** The text of a tool result part, whether omp sent its content as a string or as blocks. */
export const resultText = (part?: Part): string => (typeof part?.content === "string" ? part.content : (part?.content ?? []).map(item => item.text ?? "").join("\n"));

/** Each request with tools gets the next entry of `script` (the last one repeats) or what `script` answers for it, which may wait; omp's title model asks without tools and gets `plain`. */
export function standInProvider(script: Reply[] | ((request: ProviderRequest) => Reply | Promise<Reply>), plain = "ok"): { url: string; requests: ProviderRequest[]; stop: () => void } {
	const requests: ProviderRequest[] = [];
	let answered = 0;
	const stream = (reply: Reply, request: ProviderRequest, text: string): string => {
		const call = reply === "text" ? undefined : reply;
		// omp may prefix the names it sends with `_`.
		const name = call && (request.tools?.find(tool => tool.name.replace(/^_/, "") === call.tool)?.name ?? call.tool);
		const events: [string, object][] = [
			["message_start", { type: "message_start", message: { id: `msg_${requests.length}`, type: "message", role: "assistant", model: request.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
			["content_block_start", { type: "content_block_start", index: 0, content_block: call ? { type: "tool_use", id: `toolu_${requests.length}`, name, input: {} } : { type: "text", text: "" } }],
			["content_block_delta", { type: "content_block_delta", index: 0, delta: call ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) } : { type: "text_delta", text } }],
			["content_block_stop", { type: "content_block_stop", index: 0 }],
			["message_delta", { type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
			["message_stop", { type: "message_stop" }],
		];
		return events.map(([event, body]) => `event: ${event}\ndata: ${JSON.stringify(body)}\n\n`).join("");
	};
	const server = Bun.serve({
		port: 0,
		// A scripted reply may wait for a long time: the connection must not be cut meanwhile.
		idleTimeout: 0,
		async fetch(request) {
			if (!new URL(request.url).pathname.endsWith("/messages")) return Response.json({ input_tokens: 10, data: [] });
			const body: ProviderRequest = JSON.parse(await request.text());
			requests.push(body);
			const tools = Boolean(body.tools?.length);
			const reply = tools ? await (typeof script === "function" ? script(body) : script[Math.min(answered++, script.length - 1)]) : "text";
			return new Response(stream(reply, body, tools ? "ok" : plain), { headers: { "content-type": "text/event-stream" } });
		},
	});
	const stop = () => void server.stop(true);
	try {
		onTestFinished(stop);
	} catch {
		// Called outside a bun:test case; caller stops directly.
	}
	return { url: `http://127.0.0.1:${server.port}`, requests, stop };
}
