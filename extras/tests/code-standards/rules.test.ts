/**
 * Compatibility check against the installed omp: every rule must load through
 * `omp ttsr test`, pattern rules must fire on a violating snippet and stay
 * quiet on a clean one, and judged rules must register their question (and
 * compile any prefilter). `ttsr test` never calls the judge, so whether a
 * judged question fires is verified live, not here.
 */
import { describe, expect, test } from "bun:test";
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

function ttsrTest(rule: string, filePath: string, snippet: string): TtsrReport {
	const omp = Bun.which("omp");
	if (!omp) throw new Error("`omp` not found on PATH");
	const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
	try {
		const proc = Bun.spawnSync(
			[omp, "ttsr", "test", "--rule", path.join(RULES_DIR, `${rule}.md`), "--source", "tool", "--tool", "edit", "--path", filePath, "--file", "-", "--json"],
			{
				stdin: Buffer.from(snippet),
				env: cleanHostEnv({ HOME: tmpHome, PI_CODING_AGENT_DIR: path.join(tmpHome, "agent"), PI_CONFIG_DIR: path.join(tmpHome, "cfg") }),
			},
		);
		if (proc.exitCode !== 0) throw new Error(`omp ttsr test failed for ${rule}: ${proc.stderr.toString()}`);
		return JSON.parse(proc.stdout.toString());
	} finally {
		fs.rmSync(tmpHome, { recursive: true, force: true });
	}
}

function fires(rule: string, filePath: string, snippet: string): boolean {
	return ttsrTest(rule, filePath, snippet).triggered.some(r => r.name === rule);
}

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

describe("pattern rules", () => {
	test("every pattern rule has a case", () => {
		expect([...new Set(PATTERN_CASES.map(([rule]) => rule))].sort()).toEqual(patternRules.sort());
	});

	test.each(PATTERN_CASES)("%s fires on the violation only", (rule, filePath, violating, clean) => {
		expect(fires(rule, filePath, violating)).toBe(true);
		expect(fires(rule, filePath, clean)).toBe(false);
	});

	test("scope keeps rules off other languages", () => {
		expect(fires("py-no-bare-except", "a.ts", "try:\n    f()\nexcept:\n    recover()\n")).toBe(false);
		// The Ruby rules are judged, so `ttsr test` never reports them as
		// triggered anywhere; their scope is verified live with jev instead.
		expect(fires("rb-rescue-and-continue", "a.py", "begin\n  f()\nrescue\n  log()\nend\n")).toBe(false);
		expect(fires("ts-no-empty-catch", "a.rb", "fetch().catch(() => {});\n")).toBe(false);
	});
});

describe("judged rules", () => {
	test.each(judgedRules)("%s registers its question and prefilter", rule => {
		const report = ttsrTest(rule, "a.py", "x = 1\n").notTriggered.find(r => r.name === rule);
		expect(report?.question).toBeTruthy();
		expect((report?.defined.regex.length ?? 0) > 0).toBe(/^condition:/m.test(ruleSources[rule]));
	});
});
