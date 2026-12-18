/** Compatibility check against the installed omp: an omp prompt-layout change fails the build here. */
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BuildSystemPromptOptions } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { builtTemplates, controllerTemplate } from "../../../testing/templates.ts";
const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "templates");

const flightHeadings = ["⁂ Role", "# Engineering", "⁂ Runtime", "⁂ Tool Policy", "⁂ How You Work", "# Your work", "# Before Work", "# Done", "⁂ Delivery", "⁂ Critical"];
const fragment = (name: string): string => fs.readFileSync(path.join(SOURCE_DIR, "fragments", name), "utf8");

test("the built flight template reads: the role, Engineering, the work sections, Delivery and Critical, with the pilot's lines in place", () => {
	const lines = builtTemplates().flight.split("\n");
	const at = (line: string): number => lines.indexOf(line);
	const where = flightHeadings.map(at);
	expect(where.every(index => index >= 0)).toBe(true);
	expect(where).toEqual([...where].sort((a, b) => a - b));
	for (const heading of ["⁂ Role", "⁂ How You Work", "⁂ Delivery", "⁂ Critical"]) expect(lines.filter(l => l === heading)).toHaveLength(1);
	expect(lines.filter(l => l.trim() !== "").at(-1)).toBe("</critical>");

	const role = fragment("flight/role.md").trimEnd().split("\n");
	expect(lines.slice(at("⁂ Role"), at("⁂ Role") + role.length)).toEqual(role);
	expect(lines[at("⁂ Role") + 1].startsWith("You are the pilot of flight {{flight}} of the {{tower}} tower, {{where}}: a senior engineer")).toBe(true);
	expect(lines[at("# Engineering") - 1]).toBe("");

	const work = lines.slice(at("# Your work") + 1, at("# Before Work"));
	expect(lines[at("# Your work") - 1]).toBe("⁂ How You Work");
	expect(work.filter(l => l.startsWith("- "))).toHaveLength(10);
	expect(work[0]).toBe("- Work reaches you as a message from the controller. Until one comes, wait.");
	expect(work[9].startsWith("- Another pilot may message you")).toBe(true);
	expect(work.slice(10)).toEqual([""]);

	const after = (prefix: string, count: number): string[] => lines.slice(lines.findIndex(l => l.startsWith(prefix)) + 1).slice(0, count);
	const toolIo = fragment("flight/tool-io.md").trimEnd();
	expect(after("- XML tags inject", 1)).toEqual([toolIo]);
	expect(lines.filter(l => l.startsWith("- A message from the controller starts with the line"))).toHaveLength(1);
	expect(after("- Match the requested output format.", 3)).toEqual(fragment("flight/delivery.md").trimEnd().split("\n"));
	expect(after("- **Every check and measurement runs", 4)).toEqual([...fragment("flight/critical.md").trimEnd().split("\n"), "</critical>"]);
});

test("the built flight template holds the shared Engineering and How You Work whole, none of the old pilot sections, and names the report tool in no line", () => {
	const { flight } = builtTemplates();
	const shared = fragment("how-you-work.md").split("\n").slice(1).join("\n").replace(/\n$/, "");
	expect(flight.includes(fragment("engineering.md").replace(/\n$/, ""))).toBe(true);
	expect(flight.includes(shared)).toBe(true);
	const lines = flight.split("\n");
	for (const gone of ["# Assigned Work", "# Tickets", "# The Controller", "# Scope", "# Branches", "# Review", "# Other Pilots", "# The User", "# Wrapping Up", "# The Airport Itself"]) expect(lines).not.toContain(gone);
	expect(lines.filter(line => line.includes("`report`"))).toEqual([]);
});

test("the built flight template carries the personality once, under omp's # Personality heading where omp's own personality goes, with no personality tag left", () => {
	const { flight } = builtTemplates();
	const lines = flight.split("\n");
	const personality = fragment("personality.md").trimEnd().split("\n");
	expect(lines.filter(line => line === personality[0])).toHaveLength(1);
	expect(lines.filter(line => line === "# Personality")).toHaveLength(1);
	const heading = lines.indexOf("# Personality");
	expect(lines.slice(heading + 1, heading + 1 + personality.length)).toEqual(personality);
	expect(flight).not.toContain("personality ??");
});

const mainTools = ["read", "edit", "write", "bash", "grep", "find", "todo", "ask", "task", "lsp"];
const controllerTools = ["read", "bash", "grep", "find", "glob", "todo", "task", "lsp", "web_search", "ticket", "flight", "scratchpad", "flightplan", "report"];
const flightTools = [...mainTools.filter(tool => tool !== "ask"), "ticket", "flight", "flightplan", "report"];
// Everything omp can add to a prompt, set at once: each value must come out where the controller's template names it, in omp's own shape.
const controllerWithEverything: Partial<BuildSystemPromptOptions> = {
	intentField: "i",
	secretsEnabled: true,
	reactions: true,
	resultShaping: "- Long results are shaped:\n  - read them in pieces",
	mountedCommands: [{ name: "lsp", summary: "language server" }],
	toolCommandDocs: "## More commands (help on demand)\n- `lsp` — language server",
	skills: [{ name: "coordinating-flights", description: "Use when shaping flights.", filePath: "/skills/coordinating-flights/SKILL.md", baseDir: "/skills/coordinating-flights", source: "test" }],
	alwaysApplyRules: [{ name: "always", content: "Always say it plainly.", path: "/rules/always.md" }],
	rules: [
		{ name: "with-globs", description: "For source files.", path: "/rules/with-globs.md", globs: ["src/**/*.ts"] },
		{ name: "no-globs", description: "For everything.", path: "/rules/no-globs.md" },
	],
};

interface RenderRow {
	name: string;
	template: () => string;
	tools: string[];
	options?: Partial<BuildSystemPromptOptions>;
	present: string[];
	absent: string[];
}
const controllerLeaves = ["Most tools take", "opaque strings", "Long results are shaped", "emoji to react", "The commands documented below", "namespace functions {", "{{", "{%"];
const renderRows: RenderRow[] = [
	{ name: "controller with task, every optional value off", template: controllerTemplate, tools: controllerTools, present: ["An agent with a shell can change things"], absent: controllerLeaves },
	{ name: "controller without task", template: controllerTemplate, tools: controllerTools.filter(t => t !== "task"), present: [], absent: ["An agent with a shell can change things"] },
	{
		name: "controller with every value omp can add",
		template: controllerTemplate,
		tools: controllerTools,
		options: controllerWithEverything,
		present: [
			"\nYou may start a reply with an emoji to react to the user.\n",
			"\nThe commands documented below run inside `bash`: `<tool-name> <positional> [--flag value]`; `<tool-name> --help` prints usage derived from its schema.\nRaw JSON arguments object: `-j '<json>'`",
			"\n- `lsp` — language server\n",
			'\n- Most tools take `i`: capitalized 2–6-word present-participle intent (e.g. "Reading model role settings"). `$$HASH$$` tokens in a tool\'s output are opaque strings.\n',
			"\n- Long results are shaped:\n  - read them in pieces\n",
			"\n- coordinating-flights: Use when shaping flights.\n",
			"\nAlways say it plainly.\n",
			"\n- with-globs (src/**/*.ts): For source files.\n- no-globs (): For everything.\n",
		],
		absent: ["Tool Inventory", "namespace functions {", "{{", "{%"],
	},
	{
		name: "controller with omp's own intent guidance",
		template: controllerTemplate,
		tools: controllerTools,
		options: { intentField: "i", intentGuidance: "Say what you do" },
		present: ["\n- Most tools take `i`: Say what you do."],
		absent: ["capitalized 2–6-word", "opaque strings"],
	},
	{ name: "controller with the tool descriptors inline", template: controllerTemplate, tools: controllerTools, options: { inlineToolDescriptors: true }, present: ["namespace functions {"], absent: ["{{", "{%"] },
	{
		name: "flight, main session",
		template: () => builtTemplates().flight,
		tools: flightTools,
		present: ["You are the pilot of flight", "- Final chat MAY use", "# Your work", "# Git", "Stop when the work is done and checked", "Never stop processes by name or pattern", fragment("personality.md").split("\n")[0]],
		absent: ["You are a senior engineer, and the work in front of you"],
	},
];

test("each prompt template renders the branch its session, tools and settings ask for", async () => {
	process.env.PI_CODING_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prompt-test-"));
	// Dynamic: omp reads PI_CODING_AGENT_DIR when the module loads.
	const { buildSystemPrompt } = await import("@oh-my-pi/pi-coding-agent/system-prompt");
	// omp's personality block, whichever one this process's omp loaded: no template of the airport's holds its first line (the flight has its own personality text, the controller none).
	const personalityLine: string = (await buildSystemPrompt({ systemPromptTemplate: '{{ personality ?? "" }}', cwd: os.tmpdir(), subagent: false, personality: "default", toolNames: mainTools })).systemPrompt[0].trim().split("\n")[0];
	expect(personalityLine, "omp has a personality block to look for").not.toBe("");
	for (const { name, template, tools, options, present, absent } of renderRows) {
		const result = await buildSystemPrompt({ systemPromptTemplate: template(), cwd: os.tmpdir(), subagent: false, personality: "default", toolNames: tools, ...options });
		const rendered: string = result.systemPrompt[0];
		for (const line of present) expect(rendered, `${name} should hold "${line}"`).toContain(line);
		for (const line of [...absent, "Read relevant"]) expect(rendered, `${name} should not hold "${line}"`).not.toContain(line);
		expect(rendered.split("\n").map(line => line.trim()), `${name} should hold no empty bullet`).not.toContain("-");
		expect(rendered.includes(personalityLine), `${name} should not hold omp's personality`).toBe(false);
	}
}, 60_000);
