import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { testServerEnv } from "../../testing/server.ts";

type Tower = components["schemas"]["Tower"];
type UpsertFlightRequest = components["schemas"]["UpsertFlightRequest"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];

afterEach(async () => {
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Best-effort cleanup.
		}
	}
	while (temps.length) {
		fs.rmSync(temps.pop()!, { recursive: true, force: true });
	}
});

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

async function startServer() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-tw-id-"));
	temps.push(home);
	const urlFile = path.join(home, "server.url");
	const proc = Bun.spawn([BIN, "serve"], { env: testServerEnv(home), stdout: "pipe", stderr: "pipe" });
	procs.push(proc);
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (url) {
				try {
					if ((await fetch(`${url}/api/v1/health`)).ok) {
						const token = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, token };
					}
				} catch {
					// Wait for socket readiness.
				}
			}
		}
		// Real subprocess startup poll: external binary writes server.url asynchronously.
		await Bun.sleep(25);
	}
	throw new Error("server did not start in time");
}

function sampleUpsert(callsign: string, terminal: string, launched = 100): UpsertFlightRequest {
	return {
		callsign,
		title: `Work for ${callsign}`,
		charter: `Charter for ${callsign}`,
		repo: { key: "/repo/one", label: "one", main: "/repo/one" },
		effort: "med",
		terminal,
		launched,
		copy: { kind: "full", path: `/wt/${callsign}`, branch: `wt/${callsign}`, base: "main" },
	};
}

describe("towers identity and state split", () => {
	test("defaults folder and label, refuses immutable PATCH fields and mismatched repo.main, and enforces scratchpad tower FK", async () => {
		const { url, token } = await startServer();

		const createdRes = await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/repo-alpha" }),
		});
		expect(createdRes.status).toBe(201);
		const tower = (await createdRes.json()) as Tower;
		expect(tower.folder).toBe("/work/repo-alpha");
		expect(tower.label).toBe("repo-alpha");
		expect(tower.ended_at).toBeNull();

		// Mutable state updates succeed via PATCH.
		const patchedRes = await fetch(`${url}/api/v1/towers/${tower.id}`, {
			method: "PATCH",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({
				space_folder: "/space/alpha",
				reports_enabled: true,
				repo: { key: "/work/repo-alpha/.git", label: "alpha", main: "/work/repo-alpha" },
			}),
		});
		expect(patchedRes.status).toBe(200);
		const patched = (await patchedRes.json()) as Tower;
		expect(patched.space_folder).toBe("/space/alpha");
		expect(patched.reports_enabled).toBe(true);
		expect(patched.folder).toBe("/work/repo-alpha");
		expect(patched.label).toBe("repo-alpha");

		// PATCH carrying immutable label or folder is refused with 400 (not silently dropped).
		for (const badBody of [
			{ label: "renamed" },
			{ folder: "/work/other" },
			{ repo: { key: "/work/other/.git", label: "other", main: "/work/other" } },
		]) {
			const res = await fetch(`${url}/api/v1/towers/${tower.id}`, {
				method: "PATCH",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify(badBody),
			});
			expect(res.status).toBe(400);
		}

		// Scratchpad entry for a nonexistent tower fails with 404.
		const badCtrlTok = (await (
			await fetch(`${url}/api/v1/tokens`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ role: "controller", tower_id: "tw_missing", terminal_key: "t0" }),
			})
		).json()) as MintTokenResponse;
		const badCtrlSecret = fs.readFileSync(badCtrlTok.token_file, "utf8").trim();
		const badScratch = await fetch(`${url}/api/v1/towers/tw_missing/scratchpad`, {
			method: "POST",
			headers: { ...bearer(badCtrlSecret), "content-type": "application/json" },
			body: JSON.stringify({ text: "note", standing_rule: true }),
		});
		expect(badScratch.status).toBe(404);
	});

	test("end_tower refuses while an open flight exists and succeeds when only closed flights remain", async () => {
		const { url, token } = await startServer();

		const tower = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/repo/one", folder: "/repo/one", label: "one" }),
			})
		).json()) as Tower;

		const put = await fetch(`${url}/api/v1/towers/${tower.id}/flights/falcon-11?expected_terminal=none`, {
			method: "PUT",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(sampleUpsert("falcon-11", "term-1", 100)),
		});
		expect(put.status).toBe(200);
		const f1 = (await put.json()) as { id: string };

		const endBlocked = await fetch(`${url}/api/v1/towers/${tower.id}/end`, {
			method: "POST",
			headers: bearer(token),
		});
		expect(endBlocked.status).toBe(409);

		const del = await fetch(`${url}/api/v1/towers/${tower.id}/flights/${f1.id}?expected_terminal=term-1`, {
			method: "DELETE",
			headers: bearer(token),
		});
		expect(del.status).toBe(204);

		const endOk = await fetch(`${url}/api/v1/towers/${tower.id}/end`, {
			method: "POST",
			headers: bearer(token),
		});
		expect(endOk.status).toBe(200);
	});
});
