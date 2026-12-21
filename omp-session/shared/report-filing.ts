/** Files a report: starts the reporter session on it, then scrubs the summary it wrote and posts it. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Known, post } from "../reporter/publish.ts";
import { checkSummary, type RawReport, REPORTER_TOOLS, type Summary } from "../reporter/reporter.ts";
import { type ToolResult, reply } from "./tool-reply.ts";

/** How long a stopped reporter's processes get between SIGTERM and SIGKILL, as `spawnRun` gives a command. */
const KILL_GRACE_MS = 2_000;

/** Ends a process group started `detached`: SIGTERM, then SIGKILL `KILL_GRACE_MS` later. A group that is gone already is no error. */
function endGroup(pid: number): void {
	const kill = (sig: NodeJS.Signals): void => {
		try {
			process.kill(-pid, sig);
		} catch {
			// The group is gone already.
		}
	};
	kill("SIGTERM");
	setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS).unref();
}

/** How long a reporter may run before it is stopped and what it may spend; a test shortens the time. */
export const REPORT_LIMITS = { seconds: 300, dollars: 0.5 };

/**
 * Starts the reporter on a report, then scrubs the summary it wrote and posts it, and answers the URL `gh` printed or, in fixed
 * words, why there is none: nothing the reporter's model wrote reaches the caller, and nothing reaches GitHub unscrubbed. The
 * reporter starts in a folder of its own, without `OMPCODE`, `PI_AUTO_QA` or any `AIRPORT_*` variable, with no extension, skill, rule or
 * context file but its own and no tool but its two. The report reaches its model only through `search_reports`: omp reads the
 * files an `@path` in a prompt names, so no agent text is in the prompt.
 */
export async function fileReport(report: RawReport, known: { paths: Known; names: Known }, facts: string[], instead: string, signal: AbortSignal | undefined, off: () => Promise<boolean>): Promise<ToolResult> {
	const failed = (why: string): ToolResult => reply(`The report was not filed: ${why} ${instead}`, true);
	// Asked again when a report that waited for another starts, and before the post: the switch may have been turned off meanwhile.
	if (await off()) return failed("reporting is turned off here.");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-report-"));
	const own = (file: string): string => path.join(import.meta.dir, "..", "reporter", file);
	try {
		fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify(report));
		// PI_AUTO_QA outranks reporter.yml's `dev.autoqa: false` and would bring omp's `report_issue` tool back.
		const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "OMPCODE" && name !== "PI_AUTO_QA" && !name.startsWith("AIRPORT_")));
		const argv = [
			"omp",
			"-p",
			"--no-session",
			"--no-title",
			"--no-extensions",
			`--extension=${own("reporter.ts")}`,
			`--tools=${REPORTER_TOOLS.join(",")}`,
			"--no-skills",
			"--no-rules",
			"--no-context-files",
			"--no-lsp",
			`--config=${own("reporter.yml")}`,
			`--system-prompt=${fs.readFileSync(own("reporter.md"), "utf8")}`,
			`--max-cost=${REPORT_LIMITS.dollars}`,
			"Write the airport report's summary: start with search_reports.",
		];
		let proc: Bun.Subprocess<"ignore", "ignore", "ignore">;
		try {
			// A process group of its own, so that stopping the reporter also stops a `gh` it is running.
			proc = Bun.spawn(argv, { cwd: dir, env: { ...env, REPORTER_DIR: dir }, stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
		} catch {
			return failed("omp could not be started.");
		}
		let stopped: "time" | "call" | undefined;
		// omp answers SIGTERM by exiting 143 on its own, so a stop is told by this flag, not by how it ended.
		const stop = (why: "time" | "call"): void => {
			if (stopped) return;
			stopped = why;
			endGroup(proc.pid);
		};
		const timer = setTimeout(() => stop("time"), REPORT_LIMITS.seconds * 1000);
		const onAbort = (): void => stop("call");
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();
		const code = await proc.exited;
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		// A stopped reporter posts nothing, whatever it wrote before the stop.
		if (stopped === "call") return failed("the call was stopped.");
		if (stopped === "time") return failed(`the reporter took longer than ${REPORT_LIMITS.seconds} s and was stopped.`);
		let summary: Summary | undefined;
		try {
			summary = checkSummary(JSON.parse(fs.readFileSync(path.join(dir, "summary.json"), "utf8")));
		} catch {
			// No file, or not JSON: no summary.
		}
		// omp's print mode exits 3 when `--max-cost` stopped it (`PRINT_MODE_COST_CAP_EXIT_CODE`).
		if (!summary) return failed(code === 3 ? `the reporter reached its limit of $${REPORT_LIMITS.dollars}.` : code === 0 ? "the reporter wrote no summary." : `the reporter ended with code ${code}.`);
		if (await off()) return failed("reporting is turned off here.");
		const posted = await post(summary, known, facts);
		if ("url" in posted) return reply(`Reported: ${posted.url}`);
		if ("failed" in posted) return failed(posted.failed);
		return reply(`The report may have been filed: ${posted.unsure} ${instead}`, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
