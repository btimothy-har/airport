import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Result as PlanResult } from "../../core/store/plan-store.ts";
import { openScratchpad, SCRATCHPAD_FILE, type Scratchpad } from "../../core/store/scratchpad.ts";
import { paths, type Tower, update } from "../../core/store/store.ts";
import { openTickets } from "../../core/store/tickets/open.ts";
import { TICKET_FILE } from "../../core/store/tickets/schema.ts";
import type { Tickets } from "../../core/store/tickets/types.ts";

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../target/debug/airport");
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const places = { west: ["repo-west", "West"], east: ["folder:/sample/east", "East"] } as const;
type Place = keyof typeof places;
const westRepo = { key: "repo-west", label: "West", main: "/sample/main" };

function writeTower(liveDir: string, space: Place | "solo", fields: Pick<Tower, "repo" | "controller"> = {}): void {
	update(paths(liveDir, space), () => ({
		version: 2,
		space,
		label: space === "solo" ? "Solo" : places[space][1],
		folder: `/sample/${space}`,
		spaceFolder: `/sample/${space}-space`,
		flights: [],
		...fields,
	}));
}

function fileTicket(
	tickets: Tickets, by: Place, title: string, body: string, at: number,
	fields: Pick<Parameters<Tickets["file"]>[0], "parent" | "labels"> = {},
): void {
	const [repo, repoLabel] = places[by];
	tickets.file({ repo, repoLabel, title, body, by, ...fields }, at);
}

function writePlans(tickets: Tickets): void {
	const steps = [
		{ id: "research", kind: "research" as const, goal: "Check context", criteria: [] },
		{ id: "review", kind: "review" as const, goal: "Review", criteria: [] },
	];
	const mustPlan = (r: PlanResult): void => {
		if ("why" in r) throw new Error(`unexpected plan refusal: ${r.why}`);
	};
	const filePlan = (session: string, objective: string, ticket: number, base: string, at: number) =>
		mustPlan(tickets.plans.file(session, { objectives: [objective], tickets: [ticket], steps, base }, at));

	filePlan("sess-complete", "Ship feature", 3, "abc123", 400);
	for (const [id, start, end, result] of [["research", 405, 408, "Found"], ["review", 410, 420, "Clean"]] as const) {
		mustPlan(tickets.plans.act("sess-complete", { do: "start", id }, "pilot", start));
		mustPlan(tickets.plans.act("sess-complete", { do: "end", id, result, commits: [] }, "pilot", end));
	}
	filePlan("sess-ended", "Try approach", 5, "def456", 430);
	mustPlan(tickets.plans.act("sess-ended", { do: "stop", reason: "superseded" }, "controller", 440));
	filePlan("sess-active", "In flight", 2, "ghi789", 450);
	filePlan("sess-held", "Needs approval", 1, "jkl012", 460);
	mustPlan(tickets.plans.act("sess-held", { do: "objective", objectives: ["Revised"], reason: "scope changed" }, "pilot", 470));
}

function writeNormal(liveDir: string, tickets: Tickets, scratchpad: Scratchpad): void {
	writeTower(liveDir, "west", { repo: westRepo, controller: { terminal: "seat1", tab: "tab1", since: 70, launched: 80 } });
	writeTower(liveDir, "east");
	tickets.setWatch("east", 0);

	fileTicket(tickets, "west", "Parent work", "Top body", 100);
	tickets.label(1, ["spare"], 105);
	tickets.colour("spare", "cyan");
	tickets.label(1, [], 106);
	fileTicket(tickets, "west", "Queued child", "Child body", 110, { parent: 1, labels: ["bug"] });
	tickets.colour("bug", "red");
	tickets.ready("repo-west", [2], "west", 120);

	for (const [id, by, title, body, holder, note, filed, ready, claimed, done, links] of [
		[3, "west", "First done", "Done one", "west/fern@seat1", "Shipped one", 130, 140, 150, 160,
			{ branch: "work/fern", pull: "https://example.test/pull/3" }],
		[4, "east", "Second done", "Done two", "east/rail@seat2", "Shipped two", 170, 180, 190, 200, {}],
	] as const) {
		fileTicket(tickets, by, title, body, filed);
		tickets.ready(places[by][0], [id], by, ready);
		tickets.claim(id, holder, claimed);
		tickets.done([id], holder, note, links, done);
	}
	fileTicket(tickets, "east", "Closed item", "Closed body", 210);
	tickets.closeTicket(5, "east", "dropped", 220);
	tickets.after(2, [5], 225);

	scratchpad.write("west", "Keep rollback backups", true, 300, "from docs");
	scratchpad.write("east", "Old note", false, 310);
	scratchpad.strike("east", 2, "obsolete", 320);
	writePlans(tickets);
}

function writeClaims(tickets: Tickets): void {
	for (let id = 1; id <= 8; id++) fileTicket(tickets, id === 3 ? "east" : "west", `Ticket ${id}`, `Body ${id}`, 100 + id);
	for (const [id, by, holder, ready, claimed] of [
		[8, "west", "west/fern@seat1", 200, 210],
		[3, "east", "east/rail@seat2", 220, 230],
	] as const) {
		tickets.ready(places[by][0], [id], by, ready);
		tickets.claim(id, holder, claimed);
	}
}

export function runMigrate(args: string[], env: Record<string, string>) {
	const { exitCode, stdout, stderr } = Bun.spawnSync([BIN, "migrate", ...args], { env, stdout: "pipe", stderr: "pipe" });
	return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

export interface ImportFixture {
	root: string;
	copyDir: string;
	destDir: string;
	targetDb: string;
	unusedHome: string;
	env: Record<string, string>;
	migrate(target?: string): { exitCode: number; stdout: string; stderr: string };
	serve(): Bun.Subprocess<"ignore", "pipe", "pipe">;
}

export function importFixture(seed: "empty" | "normal" | "solo" | "sample" | "claims" = "empty"): ImportFixture {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "airport-import-"));
	roots.push(root);
	const liveDir = path.join(root, "live");
	const copyDir = path.join(root, "copy");
	const destDir = path.join(root, "dest");
	const unusedHome = path.join(root, "unused-home");
	const targetDb = path.join(destDir, "airport.db");
	const liveSpaces = path.join(liveDir, "spaces");
	const copySpaces = path.join(copyDir, "spaces");
	for (const dir of [liveDir, copySpaces, destDir, unusedHome]) fs.mkdirSync(dir, { recursive: true });

	const tickets = openTickets(path.join(liveDir, TICKET_FILE), () => 0);
	let scratchpad: Scratchpad | undefined;
	try {
		scratchpad = openScratchpad(path.join(liveDir, SCRATCHPAD_FILE));
		if (seed === "normal") writeNormal(liveDir, tickets, scratchpad);
		if (seed === "claims") writeClaims(tickets);
		if (seed === "solo") writeTower(liveDir, "solo");
		if (seed === "sample") {
			writeTower(liveDir, "west", { repo: westRepo });
			fileTicket(tickets, "west", "Sample", "Body", 100);
			scratchpad.write("west", "Keep source untouched", false, 110);
		}
	} finally {
		tickets.dispose();
		scratchpad?.dispose();
	}

	for (const file of [TICKET_FILE, SCRATCHPAD_FILE]) {
		using db = new Database(path.join(liveDir, file));
		db.query("VACUUM INTO ?").run(path.join(copyDir, file));
	}
	if (fs.existsSync(liveSpaces)) {
		for (const id of fs.readdirSync(liveSpaces).sort()) {
			const source = path.join(liveSpaces, id, "store.json");
			if (!fs.existsSync(source)) continue;
			const dest = path.join(copySpaces, id);
			fs.mkdirSync(dest);
			fs.copyFileSync(source, path.join(dest, "store.json"));
		}
	}
	fs.writeFileSync(path.join(copyDir, ".airport-import-copy"), "airport-import-copy-v1\n");

	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && key !== "AIRPORT_SERVER_DB_PATH") env[key] = value;
	}
	env.AIRPORT_HOME = path.join(unusedHome, "legacy");
	env.AIRPORT_SERVER_HOME = path.join(unusedHome, "server");
	env.XDG_STATE_HOME = path.join(unusedHome, "state");

	return {
		root, copyDir, destDir, targetDb, unusedHome, env,
		migrate: (target = targetDb) => runMigrate(["--from", copyDir, "--to", target], env),
		serve: () => Bun.spawn([BIN, "serve"], {
			env: { ...env, AIRPORT_SERVER_HOME: unusedHome, AIRPORT_SERVER_DB_PATH: targetDb, AIRPORT_BIND: "127.0.0.1:0" },
			stdin: "ignore", stdout: "pipe", stderr: "pipe",
		}),
	};
}
