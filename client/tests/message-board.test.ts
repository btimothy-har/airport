import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("message-board client", () => {
	test("creates, lists, reads, replies to, and subscribes to real topics", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const tower = await human.agents.createTower({ place_key: "/work/repo-t1", place_path: "/places/t1" });
		const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: "f1", terminal_key: "p1" });
		const board = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile }).messageBoard;

		const topic = await board.createTopic(tower.id, { title: "Contract change", text: "Heads up", ticket_id: 7, mentions: ["f2"] });
		await board.createTopic(tower.id, { title: "General", text: "No ticket" });
		expect(await human.messageBoard.listTopics(tower.id, 7)).toMatchObject([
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
