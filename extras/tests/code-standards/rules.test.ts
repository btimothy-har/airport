/**
 * Compatibility check against the installed omp: every rule must load through
 * `.omp/rules`, pattern rules must fire on a violating snippet and stay quiet
 * on a clean one (`omp ttsr scan`), tool-edit scope filtering must hold
 * (`omp ttsr test --source tool --tool edit`), and judged rules must register
 * their question and prefilter without firing (`omp ttsr test`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cleanHostEnv } from "../../../testing/server.ts";
const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "code-standards");

const RULES_DIR = path.join(SOURCE_DIR, "rules");

interface RuleReport {
	name: string;
	question?: string;
	defined: { regex: string[]; ast: string[] };
}

interface TtsrReport {
	triggered: RuleReport[];
	notTriggered: RuleReport[];
}

interface ScanReport {
	files: Array<{ filePath: string; matches: Array<{ name: string }> }>;
}

/** [rule, path, snippet] */
const SCOPE_CASES: [string, string, string][] = [
	["py-no-bare-except", "a.ts", "try:\n    f()\nexcept:\n    recover()\n"],
	// The Ruby rules are judged, so `ttsr` never reports them as
	// triggered anywhere; their scope is verified live with jev instead.
	["rb-rescue-and-continue", "a.py", "begin\n  f()\nrescue\n  log()\nend\n"],
	["ts-no-empty-catch", "a.rb", "fetch().catch(() => {});\n"],
];

/** [rule, path, violating snippet, clean snippet] */
const PATTERN_CASES: [string, string, string, string][] = [
	["py-no-bare-except", "a.py", "try:\n    f()\nexcept:\n    recover()\n", "try:\n    f()\nexcept ValueError:\n    recover()\n"],
	["py-no-broad-except", "a.py", "try:\n    f()\nexcept Exception:\n    log()\n", "try:\n    f()\nexcept KeyError:\n    log()\n"],
	["py-no-fstring-logging", "a.py", 'logger.info(f"user {uid}")\n', 'logger.info("user %s", uid)\n'],
	[
		"py-no-raise-e",
		"a.py",
		"try:\n    f()\nexcept ValueError as e:\n    cleanup()\n    raise e\n",
		"try:\n    f()\nexcept ValueError as e:\n    cleanup()\n    raise\n",
	],
	["py-no-silent-except", "a.py", "try:\n    f()\nexcept ValueError:\n    pass\n", "try:\n    f()\nexcept ValueError:\n    log()\n"],
	["py-no-tiny-functions", "a.py", "def get_email(user):\n    return user.email\n", "def total(items):\n    subtotal = sum(items)\n    return subtotal * TAX\n"],
	["py-no-useless-reraise", "a.py", "try:\n    f()\nexcept ValueError:\n    raise\n", "try:\n    f()\nexcept ValueError:\n    log()\n    raise\n"],
	["py-legacy-typing", "a.py", "from typing import Optional\n", "from typing import Any, Protocol\n"],
	["sql-count-boolean-expression", "a.sql", "SELECT COUNT(amount > 0) FROM t\n", "SELECT COUNTIF(amount > 0) FROM t\n"],
	["sql-deterministic-row-number", "a.sql", "ROW_NUMBER() OVER (PARTITION BY id)\n", "ROW_NUMBER() OVER (PARTITION BY id ORDER BY ts DESC)\n"],
	["sql-direct-null-predicates", "a.sql", "SELECT COALESCE(x IS NULL, FALSE) FROM t\n", "SELECT x IS NULL AS missing FROM t\n"],
	[
		"sql-explicit-date-ranges",
		"a.sql",
		"WHERE created_at BETWEEN '2024-01-01' AND '2024-12-31'\n",
		"WHERE created_at >= '2024-01-01' AND created_at < '2025-01-01'\n",
	],
	["sql-explicit-inner-join", "a.sql", "FROM a JOIN b ON a.id = b.id\n", "FROM a INNER JOIN b ON a.id = b.id\nLEFT JOIN c ON c.id = a.id\n"],
	["sql-no-null-equality", "a.sql", "SELECT * FROM t WHERE col = NULL\n", "SELECT * FROM t WHERE col IS NULL\n"],
	["sql-null-safe-not-in", "a.sql", "WHERE id NOT IN (SELECT id FROM t)\n", "WHERE id NOT IN (1, 2, 3)\n"],
	["sql-prefer-ctes-over-derived-tables", "a.sql", "SELECT * FROM (SELECT id FROM t) AS s\n", "WITH s AS (SELECT id FROM t) SELECT * FROM s\n"],
	["sql-union-all-by-default", "a.sql", "SELECT 1 UNION SELECT 2\n", "SELECT 1 UNION ALL SELECT 2\n"],
	["ts-no-empty-catch", "a.ts", "const rows = await fetchRows().catch(() => {});\ntry {\n  f();\n} catch (e) {}\n", "const rows = await fetchRows().catch((e) => log(e));\ntry {\n  f();\n} catch (e) {\n  log(e);\n}\n"],
	["ts-no-empty-catch", "a.ts", "const rows = await fetchRows().catch(() => []);\n", "const rows = await fetchRows();\n"],
	["sql-cross-join-unnest", "a.sql", "SELECT * FROM customers, UNNEST(order_ids) AS oid\nCROSS JOIN UNNEST(tags) AS tag\n", "SELECT * FROM customers\nLEFT JOIN UNNEST(order_ids) AS oid\n"],
	["sql-cross-join-unnest", "a.sql", "SELECT * FROM customers\nINNER JOIN UNNEST(tags) AS tag\nJOIN UNNEST(order_ids) AS oid\n", "SELECT * FROM customers\nLEFT OUTER JOIN UNNEST(tags) AS tag\n"],
];

const ruleSources: Record<string, string> = Object.fromEntries(
	fs
		.readdirSync(RULES_DIR)
		.filter(f => f.endsWith(".md"))
		.map(f => [f.slice(0, -3), fs.readFileSync(path.join(RULES_DIR, f), "utf8")]),
);
const judgedRules = Object.keys(ruleSources).filter(rule => /^question:/m.test(ruleSources[rule]));
const patternRules = Object.keys(ruleSources).filter(rule => !judgedRules.includes(rule));

let tmpHome: string;
const matchedByFile = new Map<string, Set<string>>();
const judgedByName = new Map<string, RuleReport>();
let toolEditTriggered = new Set<string>();
beforeAll(() => {
	const omp = Bun.which("omp");
	if (!omp) throw new Error("`omp` not found on PATH");
	tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
	const proj = path.join(tmpHome, "proj");
	const snippets = path.join(proj, "snippets");
	fs.mkdirSync(path.join(proj, ".omp"), { recursive: true });
	fs.mkdirSync(snippets, { recursive: true });
	fs.symlinkSync(RULES_DIR, path.join(proj, ".omp", "rules"));

	for (let i = 0; i < PATTERN_CASES.length; i++) {
		const [, filePath, violating, clean] = PATTERN_CASES[i]!;
		const ext = path.extname(filePath);
		fs.writeFileSync(path.join(snippets, `v-${i}${ext}`), violating);
		fs.writeFileSync(path.join(snippets, `c-${i}${ext}`), clean);
	}
	for (let i = 0; i < SCOPE_CASES.length; i++) {
		const [, filePath, snippet] = SCOPE_CASES[i]!;
		const ext = path.extname(filePath);
		fs.writeFileSync(path.join(snippets, `s-${i}${ext}`), snippet);
	}

	const env = cleanHostEnv({
		HOME: tmpHome,
		PI_CODING_AGENT_DIR: path.join(tmpHome, "agent"),
		PI_CONFIG_DIR: path.join(tmpHome, "cfg"),
	});

	const scan = Bun.spawnSync([omp, "ttsr", "scan", "snippets", "--no-gitignore", "--json"], { cwd: proj, env });
	if (scan.exitCode !== 0) throw new Error(`omp ttsr scan failed: ${scan.stderr.toString()}`);
	const scanReport = JSON.parse(scan.stdout.toString()) as ScanReport;
	for (const file of scanReport.files) {
		matchedByFile.set(path.basename(file.filePath), new Set(file.matches.map(m => m.name)));
	}

	const judged = Bun.spawnSync(
		[omp, "ttsr", "test", "--source", "tool", "--tool", "edit", "--path", "a.py", "--file", "-", "--json"],
		{ cwd: proj, stdin: Buffer.from("x = 1\n"), env },
	);
	if (judged.exitCode !== 0) throw new Error(`omp ttsr test failed: ${judged.stderr.toString()}`);
	const judgedReport = JSON.parse(judged.stdout.toString()) as TtsrReport;
	for (const r of judgedReport.notTriggered) {
		judgedByName.set(r.name, r);
	}

	const toolEdit = Bun.spawnSync(
		[omp, "ttsr", "test", "--source", "tool", "--tool", "edit", "--path", "a.ts", "--file", "-", "--json"],
		{
			cwd: proj,
			stdin: Buffer.from("const rows = await fetchRows().catch(() => {});\ntry:\n    f()\nexcept:\n    recover()\n"),
			env,
		},
	);
	if (toolEdit.exitCode !== 0) throw new Error(`omp ttsr test (tool edit) failed: ${toolEdit.stderr.toString()}`);
	const toolEditReport = JSON.parse(toolEdit.stdout.toString()) as TtsrReport;
	toolEditTriggered = new Set(toolEditReport.triggered.map(r => r.name));
}, 30_000);

afterAll(() => {
	if (tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true });
});

function fired(fileName: string, rule: string): boolean {
	return matchedByFile.get(fileName)?.has(rule) ?? false;
}

describe("pattern rules", () => {
	test("every pattern rule has a case", () => {
		expect([...new Set(PATTERN_CASES.map(([rule]) => rule))].sort()).toEqual(patternRules.sort());
	});

	test.each(PATTERN_CASES.map((c, i) => [c[0], path.extname(c[1]), i] as const))(
		"%s fires on the violation only",
		(rule, ext, i) => {
			expect(fired(`v-${i}${ext}`, rule)).toBe(true);
			expect(fired(`c-${i}${ext}`, rule)).toBe(false);
		},
	);

	test("scope keeps rules off other languages", () => {
		for (let i = 0; i < SCOPE_CASES.length; i++) {
			const [rule, filePath] = SCOPE_CASES[i]!;
			expect(fired(`s-${i}${path.extname(filePath)}`, rule)).toBe(false);
		}
		expect(toolEditTriggered.has("ts-no-empty-catch")).toBe(true);
		expect(toolEditTriggered.has("py-no-bare-except")).toBe(false);
	});
});

describe("judged rules", () => {
	test.each(judgedRules)("%s registers its question and prefilter", rule => {
		const report = judgedByName.get(rule);
		expect(report?.question).toBeTruthy();
		expect((report?.defined.regex.length ?? 0) > 0).toBe(/^condition:/m.test(ruleSources[rule]));
	});
});
