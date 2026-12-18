/**
 * The `report` tool: a problem with the airport itself, written up by a reporter session and posted scrubbed (`report-filing.ts`), and what the scrub is told to replace.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { buildText, readBuild } from "../../core/host/build.ts";
import { spawnRun } from "../../core/host/run.ts";
import { type Tower, AirportError, reposOf } from "../../core/store/store.ts";
import { sessionName } from "../../core/store/tickets/names.ts";
import { TicketError } from "../../core/store/tickets/types.ts";
import type { Known } from "../reporter/publish.ts";
import { type RawReport, REPORT_REPO } from "../reporter/reporter.ts";
import { type AirportSession } from "./session.ts";
import { type ToolResult, reply, needs } from "./tool-reply.ts";
import { fileReport } from "./report-filing.ts";

const REPORTS_PER_SESSION = 5;
/** Where a pilot takes what a report could not do: a note needs a ticket this session holds. */
const FLIGHT_INSTEAD = "in a note on a ticket your flight holds or, holding none, send it to the controller with `flight send` to `controller`";
/** Where a session takes what a report could not do, by role. */
const INSTEAD = { controller: "Tell the user what you saw instead.", flight: `Instead, put what you saw ${FLIGHT_INSTEAD}.` };
/** Git hosts whose name says nothing of who uses them; any other host of a remote is a name the scrub replaces. */
const PUBLIC_HOSTS = ["github.com", "gitlab.com", "bitbucket.org"];

const reportTool = (role: "controller" | "flight"): string => `Files a problem with the airport itself as an issue in ${REPORT_REPO}, where the airport is built: the airport program, the \`ticket\` or \`flight\` tool, the controller's or a pilot's instructions, or a controller or pilot misbehaving because of them. Not for the work of the place you work in (a repository or a folder): that is a ticket. A separate session reads your report and the open ones and writes a summary, the tool removes the names and paths it knows of, and the issue, or a comment on an open one about the same problem, is posted; the answer is its URL: ${role === "controller" ? "tell the user" : `put it ${FLIGHT_INSTEAD}`}. The kind of place, your role, omp's version and the airport's are added for you. At most ${REPORTS_PER_SESSION} reports per session.

The issue is public. Describe the airport's behaviour in its own terms: which command or tool, what it answered, what you expected. Never write the name of a company, organisation, product, project, repository, branch, person or host; a path of this machine or of the place you work in (name the airport's own files relative to the airport, as \`program/flights/ops.ts\`); environment variables or settings other than the airport's own; anything the user said, or what the work or the conversation is about; a ticket's or a flight's title, text or charter; a terminal's name (its address, such as \`t54\`, may stay); code or content of the place you work in; secrets or tokens. Put a placeholder where such a name would go: \`<repository>\`, \`<flight>\`, \`<path>\`. When the problem cannot be described without them, do not report: ${role === "controller" ? "tell the user" : `put it ${FLIGHT_INSTEAD}`} instead.

- \`title\`: one line, up to 120 characters.
- \`happened\`: what you saw.
- \`expected\`: what should have happened instead.
- \`evidence\`: what shows it: the airport's own commands and lines, with every name replaced as above.`;

export function registerReportTool(s: AirportSession): void {
	const { pi, role, controller, home, space, self, value, store, reportable, install, started } = s;
	// One reporter at a time: two that list the open reports together would each miss what the other files.
	let reporting: Promise<unknown> = Promise.resolve();
	/** What the scrub replaces: the paths and names this session knows of, each kind by its placeholder. */
	const knownOf = async (tower: Tower | undefined, cwd: string, sessionId: string): Promise<{ paths: Known; names: Known }> => {
		const real = (dir: string): string[] => [dir, ...(fs.existsSync(dir) ? [fs.realpathSync(dir)] : [])];
		const repos = [...(tower?.repo ? [tower.repo] : []), ...(tower?.flights.map(flight => flight.repo) ?? [])];
		// The session's own folder too: its checkout's remotes, and, in a folder in no repository, git's global identity.
		const mains = new Set([cwd, ...repos.filter(repo => !repo.folder).map(repo => repo.main)]);
		if (!controller) mains.add(value("AIRPORT_MAIN"));
		const labels = [...repos.map(repo => repo.label), ...(controller ? [] : [value("AIRPORT_REPO_LABEL")])];
		const titles = tower?.flights.map(flight => flight.title) ?? [];
		const sessions = [sessionId];
		try {
			// Without a readable tower a controller still knows the places it filed into. In local mode a flight knows every place
			// of its tower; in server mode the server limits pilot ticket listings to the pilot's own place.
			const own = { key: value("AIRPORT_REPO"), label: value("AIRPORT_REPO_LABEL") };
			const serverPlaces = async (t: Tower): Promise<{ key: string; label: string }[]> => {
				const filed = await store.placesFiledBy(space, self);
				return [{ key: t.placeKey!, label: t.label }, ...filed.filter(found => found.key !== t.placeKey)];
			};
			const places = controller
				? (tower ? (tower.placeKey ? await serverPlaces(tower) : reposOf(tower, await store.placesFiledBy(space, self))) : await store.placesFiledBy(space, self))
				: [own, ...(tower ? reposOf(tower) : [])];
			labels.push(...places.map(place => place.label));
			const ticketPlaces = !controller && store.mode === "server" ? [own.key] : places.map(place => place.key);
			titles.push(...(await store.listTickets(space, ticketPlaces)).map(found => found.title));
			for (const flight of tower?.flights ?? []) sessions.push((await store.sessionRow(space, sessionName(space, flight.id, flight.terminal)))?.omp ?? "");
		} catch (error) {
			// In server mode fail closed rather than posting a public issue without ticket-title scrubbing.
			if (store.mode === "server") throw error;
			// A report may be about the ticket file itself (a newer version, not a database, a missing folder); the scrub then goes
			// without its titles and session ids. A fault of the code itself is not that.
			if (error instanceof TypeError || error instanceof ReferenceError) throw error;
		}
		const users = [os.userInfo().username, value("USER")];
		const hostname = os.hostname();
		const hosts = [hostname, hostname.split(".")[0]];
		const [organisations, remoteNames, remotePaths] = [[], [], []] as string[][];
		for (const main of mains) {
			const ran = await spawnRun(["git", "-C", main, "config", "--get-regexp", "^(remote\\..*\\.url|user\\.name|user\\.email)$"]);
			for (const line of ran.code === 0 ? ran.stdout.split("\n") : []) {
				const [key, ...rest] = line.trim().split(" ");
				const setting = rest.join(" ");
				if (!setting) continue;
				if (key === "user.name" || key === "user.email") {
					users.push(setting);
					continue;
				}
				// `git@host:owner/name.git`, `https://user@host/group/sub/name`; a remote that is a folder is a path.
				const remote = setting.match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]+@)?([^/:]+)[:/](.+?)(?:\.git)?\/?$/i);
				if (!remote) {
					remotePaths.push(setting);
					continue;
				}
				if (!PUBLIC_HOSTS.includes(remote[1].toLowerCase())) hosts.push(remote[1]);
				const parts = remote[2].split("/");
				remoteNames.push(parts.at(-1)!);
				organisations.push(...parts.slice(0, -1));
			}
		}
		// A label also in lower case with each character but `a-z0-9_-` as a dash, the form names made from it take; the scrub
		// knows no rule of how the program builds a name beyond that.
		const dashed = labels.map(label => label.toLowerCase().replace(/[^a-z0-9_-]/gu, "-"));
		return {
			paths: [
				["<airport>", real(install)],
				["<state>", real(home)],
				["<path>", [os.homedir(), os.tmpdir(), cwd, tower?.folder ?? "", ...mains, ...repos.map(repo => repo.main), ...remotePaths].flatMap(dir => (dir ? real(dir) : []))],
			],
			names: [
				["<session>", sessions],
				["<user>", users],
				["<host>", hosts],
				["<tower>", [tower?.label ?? ""]],
				["<repository>", [...labels, ...dashed, ...remoteNames]],
				["<organisation>", organisations],
				["<flight>", [...(tower?.flights.map(flight => flight.id) ?? []), value("AIRPORT_FLIGHT")]],
				["<title>", titles],
			],
		};
	};
	const report = async (params: RawReport, signal: AbortSignal | undefined, ctx: ExtensionContext): Promise<ToolResult> => {
		const [title, happened, expected, evidence] = [params.title, params.happened, params.expected, params.evidence].map(text => text.trim());
		needs("report", { title, happened, expected, evidence }, ["title", "happened", "expected", "evidence"]);
		if (title.includes("\n") || title.length > 120) throw new AirportError("report needs a title of one line, up to 120 characters");
		if ([happened, expected, evidence].some(text => text.length > 4000)) throw new AirportError("report takes up to 4000 characters in each of happened, expected and evidence");
		if (await store.reportsOff(space)) throw new AirportError(`reporting is turned off here. ${INSTEAD[role]}`);
		if (s.reports >= REPORTS_PER_SESSION) throw new AirportError(`this session has made its ${REPORTS_PER_SESSION} reports: ${controller ? "tell the user about any further problem" : `put any further problem ${FLIGHT_INSTEAD}`} instead`);
		s.reports++;
		let tower: Tower | undefined;
		try {
			tower = await store.loadTower(space);
		} catch (error) {
			// In server mode fail closed rather than posting a public issue without tower/flight-title scrubbing.
			if (!(error instanceof AirportError) || store.mode === "server") throw error;
		}
		const version = await spawnRun(["omp", "--version"]);
		const place = controller ? (tower ? (tower.repo ? "a repository" : "a folder") : "unknown") : "a repository";
		const installed = readBuild(install);
		const moved = installed && (installed.version !== started?.version || installed.commit !== started.commit);
		const facts = [
			`- Place: ${place}`,
			`- Session: ${controller ? "the controller" : "a flight"}`,
			`- omp: ${(version.code === 0 && version.stdout.trim().split("\n")[0]) || "unknown"}`,
			`- Airport: ${buildText(started)}${moved ? `, ${buildText(installed)} installed` : ""}`,
		];
		const known = await knownOf(tower, ctx.cwd, ctx.sessionManager.getSessionId());
		const run = reporting.then(() => fileReport({ title, happened, expected, evidence }, known, facts, INSTEAD[role], signal, () => store.reportsOff(space)));
		// The caller gets `run`'s own outcome; the chain only waits for it to settle.
		reporting = run.catch(() => undefined);
		return run;
	};

	if (reportable) {
		pi.registerTool({
			name: "report",
			label: "Report",
			description: reportTool(role),
			loadMode: "essential",
			defaultInactive: true,
			parameters: pi.zod.object({
				title: pi.zod.string(),
				happened: pi.zod.string(),
				expected: pi.zod.string(),
				evidence: pi.zod.string(),
			}),
			execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
				if (ctx.agent.kind !== "main") return reply("Only a tower's controller and its flights file reports.", true);
				try {
					return await report(params as RawReport, signal, ctx);
				} catch (error) {
					if (error instanceof AirportError || error instanceof TicketError) return reply(error.message, true);
					throw error;
				}
			},
		});
	}
}
