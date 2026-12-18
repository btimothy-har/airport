import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { createClient } from "../index.ts";
import { mintTokenFile, mkHome, type RunningServer, startServer } from "./helpers.ts";

let home: string | undefined;
let server: RunningServer | undefined;

afterEach(async () => {
	await server?.stop();
	if (home) fs.rmSync(home, { recursive: true, force: true });
	server = undefined;
	home = undefined;
});

describe("message-board client", () => {
	test("creates, lists, reads, replies to, and subscribes to real topics", async () => {
		home = mkHome();
		const srv = await startServer(home);
		server = srv;
		const human = createClient({ baseUrl: srv.url, token: srv.humanToken });
		await human.agents.createTower({ id: "t1", place_key: "repo-t1", place_path: "/places/t1" });
		const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "t1/f1@p1" });
		const board = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile }).messageBoard;

		const topic = await board.createTopic("t1", { title: "Contract change", text: "Heads up", ticket_id: 7, mentions: ["f2"] });
		await board.createTopic("t1", { title: "General", text: "No ticket" });
		expect(await human.messageBoard.listTopics("t1", 7)).toMatchObject([
			{ id: topic.id, title: "Contract change", ticket_id: 7, post_count: 1 },
		]);

		const reply = await board.postMessage(topic.id, { text: "Looks good", mentions: ["f3"] });
		await board.subscribe(topic.id);
		expect(await human.messageBoard.getTopic(topic.id)).toMatchObject({
			id: topic.id,
			posts: [
				{ id: topic.posts[0]!.id, author: "f1", text: "Heads up", mentions: ["f2"] },
				{ id: reply.id, author: "f1", text: "Looks good", mentions: ["f3"] },
			],
			subscribers: ["f1"],
		});
		await board.unsubscribe(topic.id);
		expect((await board.getTopic(topic.id)).subscribers).toEqual([]);
	});
});
