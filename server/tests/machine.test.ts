import { afterEach, describe, expect, test } from "bun:test";
import { cleanupTestServers, mkHome, startServer } from "../../testing/server.ts";

afterEach(cleanupTestServers);

describe("machine routes", () => {
	test("tower-end route is not mounted under /api/v1/machine/", async () => {
		const srv = await startServer(mkHome());
		const res = await fetch(`${srv.url}/api/v1/machine/towers/t1/end`, {
			method: "POST",
			headers: { authorization: `Bearer ${srv.humanToken}` },
		});
		expect(res.status).toBe(404);
	});
});
