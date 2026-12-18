/**
 * What the program does with a reporter's summary before anything leaves the machine: it scrubs the summary of the names
 * and paths it knows, refuses one that still holds something shaped like a secret or an environment setting, composes the
 * issue's text and posts it with `gh`. The reporter writes the summary and posts nothing; this is the one place a report is
 * published. The scrub is a net under the reporter's instructions, not a guarantee: it replaces only what it was told of.
 */
import { gh, REPORT_LABEL, REPORT_REPO, REPORT_URL, type Ran, type Summary } from "./reporter.ts";

/** Names or paths of one kind, each replaced by the kind's placeholder. */
export type Known = [placeholder: string, items: string[]][];
/** Words never replaced: the airport's own vocabulary, the report repository's names, which are public where reports go, and the placeholders' words. */
const KEPT = new Set([
	...REPORT_REPO.toLowerCase().split("/"),
	..."airport omp hc herdr gh git ticket tickets flight flights report reports controller tower status home list read file claim note done release ready close under new start assign send watch".split(" "),
	..."after label labels colour updates".split(" "),
	..."filed promoted given claimed blocked sent back released let go done closed message messages".split(" "),
	..."path url email user host repository branch organisation title session state terminal".split(" "),
]);
/** A shorter name carries nothing, and replacing it would take apart the words it is part of. */
const SHORTEST = 3;
const PATH_CHAR = "[^\\s/`'\"<>()[\\]{},;:|]";
// After a slash that follows no word, dot, tilde, dash or slash, and not `<airport>` or `<state>` (whose tails stay readable): two
// or more segments, from one slash or from two (`//host/share`, but not a URL's `://`), or any path from the home folder's `~`.
const ABSOLUTE_PATH = new RegExp(`(?<![\\w.~/-])(?<!<(?:airport|state)>)(?:~(?:/${PATH_CHAR}+)+|(?<!:)//${PATH_CHAR}+(?:/${PATH_CHAR}+)+|(?:/${PATH_CHAR}+){2,})/?`, "g");
// Slash-joined words in any script; kept only under the airport's own folders (the repository's top-level folders and `airport`, the
// folder an install lays under the Herdr home), or as the report repository's name.
const RELATIVE_PATH = /(?<![\p{L}\p{N}_.~/<>@-])(?:\.{1,2}|[\p{L}\p{N}_.@+~-]+)(?:\/[\p{L}\p{N}_.@+~-]+)+\/?/gu;
const AIRPORT_PATH = new RegExp(`^(?:(?:airport|core|program|omp-session|herdr-views|prompts|extras|testing|ci)/|${REPORT_REPO.replace("/", "\\/")}(?![\\w.-]))`);
const URL_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>()[\]{}"'`]+/gi;
const REPORT_REPO_URL = new RegExp(`^https://github\\.com/${REPORT_REPO.replace("/", "\\/")}(?![\\w.-])`, "i");
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * `text` with, in this order: each known path as its placeholder (whole paths only, longest first); every URL but the report
 * repository's as `<url>`; every email as `<email>`; every other absolute or `~` path, and every slash-joined relative one
 * outside the airport's own folders, as `<path>`; then each known name, as a whole word in any case, as its placeholder.
 */
export function scrub(text: string, paths: Known, names: Known): string {
	const byLength = (list: Known): [string, string][] =>
		list.flatMap(([placeholder, items]) => items.map(item => [item.trim(), placeholder] as [string, string])).sort((a, b) => b[0].length - a[0].length);
	const shapes = (from: string): string => {
		let out = from;
		// A known path counts only whole (`/r` is not the start of `/run`). Under `<airport>` and `<state>` the rest stays readable;
		// under any other placeholder it goes too, since a folder inside a private one is as private.
		for (const [found, placeholder] of byLength(paths)) {
			const tail = placeholder === "<airport>" || placeholder === "<state>" ? "" : `(?:/${PATH_CHAR}*)*`;
			if (found.length > 1) out = out.replace(new RegExp(`${escaped(found)}(?!${PATH_CHAR})${tail}`, "g"), placeholder);
		}
		out = out.replace(URL_TEXT, url => (REPORT_REPO_URL.test(url) ? url : "<url>"));
		out = out.replace(EMAIL, "<email>");
		out = out.replace(ABSOLUTE_PATH, "<path>");
		// An airport path that climbs out with `..` leads elsewhere, so it goes too.
		return out.replace(RELATIVE_PATH, found => (AIRPORT_PATH.test(found) && !found.split("/").includes("..") ? found : "<path>"));
	};
	const replaceNames = (from: string, list: [string, string][]): string => {
		let out = from;
		const seen = new Set<string>();
		for (const [name, placeholder] of list) {
			const key = name.toLowerCase();
			if (key.length < SHORTEST || KEPT.has(key) || seen.has(key) || !/[\p{L}\p{N}]/u.test(key)) continue;
			seen.add(key);
			// A flight's name takes the name parts joined to it (`invoicing-ledger-rework`): names the program makes from it go with it,
			// without the scrub knowing how they are made.
			const after = placeholder === "<flight>" ? "(?:[-_.][\\p{L}\\p{N}]+)*" : "";
			out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escaped(name)}${after}(?![\\p{L}\\p{N}_])`, "giu"), placeholder);
		}
		return out;
	};
	const all = byLength(names);
	// A name that holds a path, URL or email (a title such as "Fix login/logout") would no longer be found once the shapes are
	// rewritten, so those names go first.
	return replaceNames(shapes(replaceNames(text, all.filter(([name]) => shapes(name) !== name))), all);
}

const SECRETS = [
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
	/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|sk-[\w-]{20,}|xox[abposr]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{35})/,
	/\beyJ[\w-]{10,}\.[\w-]{10,}\./,
	// Credentials in a URL.
	/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/i,
	/\b[\w-]*(?:token|secret|passw(?:or)?d|api[_-]?key|private[_-]?key|credential)s?["']?\s*[:=]\s*\S/i,
	/\b(?:proxy-)?authorization\s*[:=]\s*\S|\bbearer\s+[\w.~+/-]{8,}/i,
];
/** A line that sets a variable of the environment, also after a prompt, a list mark or a quote mark; the airport's own are no secret. */
const SETTING = /^\s*(?:[$#>*+-]\s*|\d+[.)]\s*)?(?:export\s+)?([A-Z_][A-Z0-9_]*)=/gm;
const OWN_SETTING = /^(?:AIRPORT|HC|HERDR)_/;
/** A long run of key characters that mixes lower case, upper case and digits; a git hash or a ULID has no lower or no upper case. Without `/`, so a path is not one. */
const KEY_RUN = /[A-Za-z0-9+_=-]{32,}/g;

/** Whether `text` holds something shaped like a secret, a key, or a setting of the environment other than the airport's own. */
export function secretIn(text: string): boolean {
	if (SECRETS.some(pattern => pattern.test(text))) return true;
	if (Array.from(text.matchAll(SETTING), match => match[1]).some(name => !OWN_SETTING.test(name))) return true;
	return Array.from(text.matchAll(KEY_RUN), match => match[0]).some(run => /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run));
}

/** `text` in a code fence longer than any run of backticks in it: nothing in it renders as markup, mention or HTML on GitHub. */
function fenced(text: string): string {
	const fence = "`".repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), run => run[0].length + 1)));
	return `${fence}\n${text}\n${fence}`;
}

export type Posted = { url: string } | { failed: string } | { unsure: string };

/** Makes the label when the repository lacks it; answers the gh run that failed when it cannot. Another reporter may have made it in between. */
async function ensureLabel(): Promise<Ran | undefined> {
	const listed = await gh(["label", "list"], [`--search=${REPORT_LABEL}`, "--json", "name"]);
	if (listed.code !== 0) return listed;
	let names: { name: string }[];
	try {
		names = JSON.parse(listed.out || "[]");
	} catch {
		return { ...listed, code: 1 };
	}
	if (names.some(label => label.name === REPORT_LABEL)) return undefined;
	const made = await gh(["label", "create", REPORT_LABEL], ["--description=Filed by an airport session with the report tool", "--color=D93F0B"]);
	return made.code !== 0 && !made.err.includes("already exists") ? made : undefined;
}

/**
 * Scrubs a reporter's summary, refuses it when it holds something shaped like a secret, and posts it as a new issue, or as a
 * comment on the open report it names; answers the URL gh printed. The one way a report reaches GitHub.
 */
export async function post(raw: Summary, known: { paths: Known; names: Known }, facts: string[]): Promise<Posted> {
	const texts = [raw.title, raw.happened, raw.expected, raw.evidence];
	const scrubbed = texts.map(text => scrub(text, known.paths, known.names));
	// Checked before and after the scrub: a replacement inside a token could cut it into pieces that no longer look like one.
	if ([...texts, ...scrubbed].some(secretIn)) return { failed: "its summary held something shaped like a secret or an environment setting." };
	const [title, happened, expected, evidence] = scrubbed;
	const body = ["## What happened", fenced(happened), "## What was expected", fenced(expected), "## Evidence", fenced(evidence), "## Where", ...facts, "", "Filed by an airport session with the `report` tool, without human review."].join("\n");
	// An issue's title shows as plain text; in a comment it is markdown, so it is fenced like the rest.
	const ran =
		raw.issue === undefined
			? ((await ensureLabel()) ?? (await gh(["issue", "create"], [`--title=${title}`, "--label", REPORT_LABEL, "--body-file", "-"], body)))
			: await gh(["issue", "comment", String(raw.issue)], ["--body-file", "-"], `## Another occurrence\n${fenced(title)}\n\n${body}`);
	if (ran.code !== 0) return { failed: `gh could not post it (exit ${ran.code}).` };
	const url = ran.out.split("\n").at(-1) ?? "";
	return REPORT_URL.test(url) ? { url } : { unsure: `gh printed no URL of ${REPORT_REPO}.` };
}
