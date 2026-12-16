import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "flights");

const AIRPORT = path.join(SOURCE_DIR, "..", "..");
const read = (...parts: string[]): string => fs.readFileSync(path.join(AIRPORT, ...parts), "utf8");
describe("the texts describe the sessions op", () => {
	test("program/install/scripts/VERSION is a single semver line", () => {
		expect(read("program", "install", "scripts", "VERSION")).toMatch(/^\d+\.\d+\.\d+(-[\w.]+)?\n?$/);
	});
});
