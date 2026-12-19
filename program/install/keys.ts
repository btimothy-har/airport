import * as fs from "node:fs";
import * as path from "node:path";
import { replace } from "./extras.ts";

/** The airport's keys. Herdr spells option `alt`; `cmd-n` stays Herdr's (`space.new`). */
const AIRPORT_KEYS: Record<string, string> = {
	"cmd-shift-n": "airport.yazi",
	"cmd-alt-n": "airport.lazygit",
	"cmd-alt-t": "airport.tower",
	"cmd-shift-t": "mod.open:airport-tickets",
};

const SECTION = "layout:airport";

/**
 * Writes the airport's keys into the `layout:airport` section of `<herdrHome>/keys.json` only when that section is absent, keeping the other sections, their order,
 * the file's indent and final newline. Anything else (no file, not plain JSON, a section that is there without the keys, a failed write) leaves the file as it is
 * and answers the keys to add by hand. A section that holds the keys already answers nothing.
 */
export function setUpKeys(herdrHome: string): string[] {
	const file = path.join(herdrHome, "keys.json");
	const byHand = (why: string): string[] => [
		`Did not set up the airport's keys: ${file} ${why}. Add them to its "${SECTION}" section: ${Object.entries(AIRPORT_KEYS).map(([key, action]) => `"${key}": "${action}"`).join(", ")}.`,
	];
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		return byHand((error as NodeJS.ErrnoException).code === "ENOENT" ? "does not exist" : `could not be read (${(error as Error).message})`);
	}
	let sections: Record<string, unknown>;
	try {
		sections = JSON.parse(text);
	} catch {
		// Comments and trailing commas: Herdr may read them, but a rewrite would lose them.
		return byHand("is not plain JSON");
	}
	if (typeof sections !== "object" || sections === null || Array.isArray(sections)) return byHand("is not plain JSON");
	const section = sections[SECTION];
	if (section !== undefined) {
		const has = typeof section === "object" && section !== null && Object.entries(AIRPORT_KEYS).every(([key, action]) => (section as Record<string, unknown>)[key] === action);
		return has ? [] : byHand(`has a "${SECTION}" section without them`);
	}
	try {
		replace(fs.realpathSync(file), `${JSON.stringify({ ...sections, [SECTION]: AIRPORT_KEYS }, null, /^[ \t]+(?=\S)/m.exec(text)?.[0] ?? "  ")}${text.endsWith("\n") ? "\n" : ""}`);
	} catch (error) {
		return byHand(`could not be written (${(error as Error).message})`);
	}
	return [`Bound in ${file} "${SECTION}": ${Object.entries(AIRPORT_KEYS).map(([key, action]) => `${key} ${action}`).join(", ")}`];
}
