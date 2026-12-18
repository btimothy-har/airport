/**
 * Builds FLIGHT_TEMPLATE.md from omp's bundled prompt plus our fragments,
 * validates the render, then writes it into the folder it is given. The controller's template is its own file, `CONTROLLER_TEMPLATE.md` beside this script, and is not built.
 *
 * Usage: bun prompts/templates/build.ts <out-dir>
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * One range of omp's prompt, replaced by a fragment. Anchors are line prefixes that match exactly one line.
 * - `start` .. `end`: from the `start` line (default: the first line) up to, not including, the `end` line (default: the end of the file).
 * - `start` and `lines`: that many lines from the `start` line.
 * - `after`: nothing is removed; the fragment goes after that line.
 * - `skip`: that many lines dropped from the start of the fragment's body, before it is spliced in.
 */
interface Replacement {
	fragment: string;
	start?: string;
	end?: string;
	lines?: number;
	after?: string;
	skip?: number;
}

interface Output {
	file: string;
	/** The ranges of omp's prompt to replace, from the fragments under `fragments/`. */
	replacements: Replacement[];
	headings: string[];
	/** The tools the render has. */
	tools: string[];
}

const OUTPUTS: Output[] = [
	{
		// omp's prompt with the pilot's role in place of the opening, the shared engineering.md in place of omp's Engineering prose, and from Workflow on the pilot's `# Your work` under the shared heading,
		// then the shared how-you-work.md without its own heading; tool-io.md, delivery.md and critical.md add the pilot's lines to the tool policy, Delivery and omp's closing <critical> block.
		// personality.md goes where omp puts the person's personality, so a flight's personality is its own and does not come from an agent folder.
		file: "FLIGHT_TEMPLATE.md",
		replacements: [
			{ fragment: "flight/role.md", end: "# Engineering" },
			{ fragment: "engineering.md", start: "# Engineering", end: "{% if interactiveChrome %}" },
			{ fragment: "flight/how-you-work.md", start: "⁂ Workflow", lines: 1 },
			{ fragment: "how-you-work.md", start: "# 1. Before Editing", end: "⁂ Delivery", skip: 1 },
			{ fragment: "flight/tool-io.md", after: "- XML tags inject" },
			{ fragment: "flight/delivery.md", after: "- Match the requested output format." },
			{ fragment: "flight/critical.md", after: "- **Every check and measurement runs" },
			{ fragment: "personality.md", start: '{{ personality ?? "" }}', lines: 1 },
		],
		headings: ["⁂ Role", "# Engineering", "⁂ Runtime", "⁂ Tool Policy", "⁂ How You Work", "# Your work", "⁂ Delivery", "⁂ Critical"],
		// A pilot's own tools: omp's without `ask`, which a flight never has, plus the airport's.
		tools: ["read", "edit", "write", "bash", "grep", "find", "todo", "task", "lsp", "ticket", "flight", "flightplan", "report"],
	},
];

const HERE = import.meta.dir;

function fail(message: string): never {
	console.error(`prompt build: ${message}`);
	process.exit(1);
}

function isOmpPackage(dir: string): boolean {
	const manifest = path.join(dir, "package.json");
	return fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, "utf8")).name === "@oh-my-pi/pi-coding-agent";
}

function findOmpPackage(): string {
	// OMP_PACKAGE, when set, names the package and wins over discovery; set it when neither the walk up from the `omp` on PATH (a wrapper script, for example) nor the companion install finds it.
	const override = process.env.OMP_PACKAGE;
	if (override) return override;
	const bin = Bun.which("omp");
	if (bin) {
		let dir = path.dirname(fs.realpathSync(bin));
		while (dir !== path.dirname(dir)) {
			if (isOmpPackage(dir)) return dir;
			dir = path.dirname(dir);
		}
	}

	// When omp is a standalone executable, its package cannot be found by walking
	// up from the binary. Use the companion source install.
	const standalonePackage = path.join(
		os.homedir(),
		".local/share/omp-package/node_modules/@oh-my-pi/pi-coding-agent",
	);
	if (isOmpPackage(standalonePackage)) {
		if (bin) {
			const result = Bun.spawnSync([bin, "--version"]);
			const versionOutput = result.stdout.toString().trim();
			const binaryVersion = /^omp\/(.+)$/.exec(versionOutput)?.[1];
			if (result.exitCode !== 0 || !binaryVersion) {
				fail(`could not determine omp version from "${versionOutput}"`);
			}
			const packageVersion = JSON.parse(
				fs.readFileSync(path.join(standalonePackage, "package.json"), "utf8"),
			).version;
			if (binaryVersion !== packageVersion) {
				fail(`omp ${binaryVersion} does not match companion package ${packageVersion}; install @oh-my-pi/pi-coding-agent@${binaryVersion}`);
			}
		}
		return standalonePackage;
	}

	if (!bin) fail("`omp` not found on PATH; set OMP_PACKAGE to the @oh-my-pi/pi-coding-agent dir");
	fail(`no @oh-my-pi/pi-coding-agent package found for ${bin}; set OMP_PACKAGE to it`);
}

function uniqueLine(lines: string[], prefix: string, from = 0): number {
	const hits = lines.flatMap((line, i) => (i >= from && line.startsWith(prefix) ? [i] : []));
	if (hits.length !== 1) fail(`expected exactly one upstream line starting with "${prefix}", found ${hits.length}; omp's prompt layout changed`);
	return hits[0];
}

function splice(upstream: string, replacements: Replacement[]): string {
	const lines = upstream.split("\n");
	const ranges = replacements.map(r => {
		let start: number;
		let end: number;
		if (r.after !== undefined) {
			start = end = uniqueLine(lines, r.after) + 1;
		} else {
			start = r.start === undefined ? 0 : uniqueLine(lines, r.start);
			end = r.lines !== undefined ? start + r.lines : r.end === undefined ? lines.length : uniqueLine(lines, r.end, start + 1);
		}
		const body = fs.readFileSync(path.join(HERE, "fragments", r.fragment), "utf8").replace(/\n$/, "").split("\n").slice(r.skip ?? 0);
		return { start, end, body };
	});
	// Apply bottom-up so earlier indices stay valid.
	for (const { start, end, body } of ranges.sort((a, b) => b.start - a.start)) {
		lines.splice(start, end - start, ...body);
	}
	return lines.join("\n");
}

async function validate(pkg: string, output: Output, template: string): Promise<void> {
	// Isolated agent dir: the render must not depend on whatever is currently installed.
	process.env.PI_CODING_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prompt-build-"));
	// Dynamic: the module path is the omp install resolved at runtime, and the env above must be set before it loads.
	const { buildSystemPrompt } = await import(path.join(pkg, "src/system-prompt.ts"));
	const label = output.file;
	let rendered: string;
	try {
		const result = await buildSystemPrompt({
			systemPromptTemplate: template,
			cwd: os.tmpdir(),
			subagent: false,
			personality: "default",
			toolNames: output.tools,
		});
		rendered = result.systemPrompt[0];
	} catch (error) {
		fail(`${label} render failed: ${error}`);
	}
	if (rendered.includes("{{")) fail(`${label} render left an unrendered {{ … }} tag`);
	const missing = output.headings.filter(h => !rendered.split("\n").includes(h));
	if (missing.length > 0) fail(`${label} render missing headings: ${missing.join(", ")}`);
}

const outDir = process.argv[2];
if (!outDir) fail("usage: bun prompts/templates/build.ts <out-dir>");

const pkg = findOmpPackage();
const version = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8")).version;
const upstream = fs.readFileSync(path.join(pkg, "src/prompts/system/system-prompt.md"), "utf8");
const header = `{# Generated from omp ${version} by prompts/templates/build.ts. Edit prompts/templates/fragments/*, then run \`make template\` (a release builds it in the compile) and install it with \`airport install\`. #}\n`;

const built = OUTPUTS.map(output => ({ output, template: header + splice(upstream, output.replacements) }));
for (const { output, template } of built) await validate(pkg, output, template);

fs.mkdirSync(outDir, { recursive: true });
for (const { output, template } of built) fs.writeFileSync(path.join(outDir, output.file), template);
