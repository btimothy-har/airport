import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = import.meta.dir;
// `core/` imports neither; `program/` and `omp-session/` each import `core/` and never one another; `client/` imports none of them or `server/`.
const FORBIDDEN: Record<string, string[]> = {
	core: ["program", "omp-session"],
	program: ["omp-session"],
	"omp-session": ["program"],
	client: ["core", "program", "omp-session", "server"],
};
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']*)["']/g;

describe("import boundaries", () => {
	test("non-test sources of core, program, omp-session and client never import a folder they must not", () => {
		const crossings: string[] = [];
		for (const [folder, forbidden] of Object.entries(FORBIDDEN)) {
			for (const entry of fs.readdirSync(path.join(ROOT, folder), { recursive: true, withFileTypes: true })) {
				const file = path.join(entry.parentPath, entry.name);
				const relative = path.relative(ROOT, file);
				if (!entry.isFile() || !relative.endsWith(".ts") || relative.endsWith(".test.ts")) continue;
				if (relative.split(path.sep).includes("node_modules")) continue;
				for (const [, specifier] of fs.readFileSync(file, "utf8").matchAll(IMPORT)) {
					const target = path.relative(ROOT, path.resolve(path.dirname(file), specifier!)).split(path.sep)[0]!;
					if (forbidden.includes(target)) crossings.push(`${relative} imports ${specifier}`);
				}
			}
		}
		expect(crossings).toEqual([]);
	});

	test("every test sits in its area's tests folder, mirroring a folder of that area", () => {
		const orphans: string[] = [];
		for (const area of ["core", "program", "omp-session", "herdr-views", "prompts", "extras", "server", "client", "cli"]) {
			const tests = path.join(ROOT, area, "tests");
			for (const entry of fs.readdirSync(tests, { recursive: true, withFileTypes: true })) {
				if (!entry.isFile() || !entry.name.endsWith(".test.ts")) continue;
				const mirrored = path.join(ROOT, area, path.relative(tests, entry.parentPath));
				if (!fs.statSync(mirrored, { throwIfNoEntry: false })?.isDirectory()) orphans.push(path.relative(ROOT, path.join(entry.parentPath, entry.name)));
			}
		}
		expect(orphans).toEqual([]);
	});
});
