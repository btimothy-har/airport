import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

const tempDirs: string[] = [];
const mkTemp = (tag: string): string => {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `airport-open-spec-${tag}-`)));
	tempDirs.push(dir);
	return dir;
};

afterEach(async () => {
	await cleanupCliFixtures();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeExe(dir: string, name: string, body: string): void {
	fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

describeCli("airport open and choose CLI specs", target => {
	test("open refuses a missing or unknown target without calling Herdr", async () => {
		const f = await createCliFixture();
		for (const bad of [["open"], ["open", "finder"]]) {
			expect(await f.run(target, bad)).toEqual({
				code: 1,
				stdout: "",
				stderr: "open needs a chooser, a board or the tower: yazi or lazygit or tickets or tickets-tab or tower\n",
			});
			expect(f.world.calls).toEqual([]);
		}
	});

	test("choose leaves the user's yazi keymap untouched and skips a same-folder lazygit selection", async () => {
		const f = await createCliFixture();
		const dir = mkTemp("choose");
		const bin = path.join(dir, "bin");
		const userYazi = path.join(dir, "user-yazi");
		const chooserConfig = path.join(dir, "chooser-config");
		fs.mkdirSync(bin);
		fs.mkdirSync(userYazi);
		const originalKeymap = '[mgr]\nprepend_keymap = [{ on = "<Enter>", run = "noop" }]\n\n[pick]\nkeymap = []\n';
		fs.writeFileSync(path.join(userYazi, "keymap.toml"), originalKeymap);

		// Stub yazi records its config directory, then cancels without selecting a folder.
		writeExe(
			bin,
			"yazi",
			`test -f "$YAZI_CONFIG_HOME/keymap.toml" || exit 1\nprintf '%s' "$YAZI_CONFIG_HOME" > "${chooserConfig}"`,
		);
		expect(
			await f.run(target, ["choose", "yazi"], {
				env: {
					PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
					YAZI_CONFIG_HOME: userYazi,
				},
			}),
		).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(fs.readFileSync(chooserConfig, "utf8")).not.toBe(userYazi);
		expect(fs.readFileSync(path.join(userYazi, "keymap.toml"), "utf8")).toBe(originalKeymap);

		// Stub lazygit writes repo root ($PWD) to LAZYGIT_NEW_DIR_FILE -> no-op, exit 0, zero Herdr calls.
		const selected = path.join(dir, "lazygit-selection");
		writeExe(bin, "lazygit", `printf '%s\\n' "$PWD" > "$LAZYGIT_NEW_DIR_FILE"\nprintf '%s' "$PWD" > "${selected}"`);
		f.world.calls.length = 0;
		expect(
			await f.run(target, ["choose", "lazygit"], {
				env: { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` },
			}),
		).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(fs.readFileSync(selected, "utf8")).toBe(f.repo);
		expect(f.world.calls).toEqual([]);
	});
});
