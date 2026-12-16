import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { main, processIo } from "./cli.ts";
import { buildText } from "../../core/host/build.ts";
import { build, payload, templates } from "../install/payload.ts" with { type: "macro" };

// The entry of the compiled program (`bun build --compile program/cli/binary.ts`). Installed, it is `<program>/bin/airport`,
// run through the wrapper `<program>/airport`, and runs every command; a copy anywhere else runs `install` and `version` only.
const argv = process.argv.slice(2);
const installed = path.resolve(path.dirname(process.execPath), "..");
const isInstalled = path.basename(path.dirname(process.execPath)) === "bin" && fs.existsSync(path.join(installed, "airport"));
if (argv[0] === "version" && !isInstalled) {
	process.stdout.write(`${buildText(build())}\n`);
} else if (argv[0] === "install") {
	// `install` copies from a folder laid out as `airport/`: the files the program carries, written out once.
	const unpacked = fs.mkdtempSync(path.join(os.tmpdir(), "airport-install-"));
	try {
		const source = path.join(unpacked, "airport");
		for (const [file, text] of Object.entries({ ...payload(), ...templates() })) {
			fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
			fs.writeFileSync(path.join(source, file), text);
		}
		process.exitCode = await main(argv, { ...processIo(source), binary: process.execPath, build: build() });
	} finally {
		fs.rmSync(unpacked, { recursive: true, force: true });
	}
} else if (!isInstalled) {
	process.stderr.write("this copy of the airport is not installed: run `airport install <herdr home>`, then <herdr home>/airport/airport\n");
	process.exitCode = 1;
} else {
	process.exitCode = await main(argv, { ...processIo(installed), binary: process.execPath, build: build() });
}
