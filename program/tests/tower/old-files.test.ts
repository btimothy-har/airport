import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { sessionsOnOldFiles } from "../../tower/old-files.ts";
import { load, paths } from "../../../core/store/store.ts";
import { CONTROLLER_TEMPLATE } from "../../../core/host/templates.ts";
import { addFlight, type Fixture, fixture, gitSandbox, giveTowers, lose, staffed, controllerOf, three } from "../../../testing/world.ts";

gitSandbox();

describe("sessions on old files", () => {
	const controllerName = (f: Fixture): string => `alpha's controller (terminal ${controllerOf(f, "sp1").terminal})`;
	/** A flight whose terminal is live with an agent and labelled as the flight's own, as `hc run --label flight=<id>` makes it. */
	const flying = (f: Fixture, id: string): string => {
		const { terminal } = addFlight(f, id);
		f.world.terminal(terminal).labels.flight = id;
		return terminal;
	};

	test("names a live controller and each live flight with their terminals, the controller first and the flights in store order", async () => {
		const f = await staffed();
		const b = flying(f, "b");
		const a = flying(f, "a");
		expect(await sessionsOnOldFiles(f.ctx)).toEqual([controllerName(f), `alpha's flight b (terminal ${b})`, `alpha's flight a (terminal ${a})`]);
	});

	test("names a session whatever its agent does, and the controller in the tab shown", async () => {
		const f = await staffed();
		const t = flying(f, "a");
		f.world.setState(t, "live", "idle");
		const blocked = flying(f, "b");
		f.world.setState(blocked, "live", "blocked");
		f.world.shown = { space: "sp1", tab: controllerOf(f, "sp1").tab };
		expect(await sessionsOnOldFiles(f.ctx)).toEqual([controllerName(f), `alpha's flight a (terminal ${t})`, `alpha's flight b (terminal ${blocked})`]);
	});

	test("names the sessions of every tower, and leaves out none that has no live session", async () => {
		const f = fixture();
		three(f);
		await giveTowers(f.ctx, false);
		const names = ["sp1", "sp2", "sp3"].map(space => `${load(paths(f.state, space))?.label}'s controller (terminal ${controllerOf(f, space).terminal})`);
		expect((await sessionsOnOldFiles(f.ctx)).sort()).toEqual(names.sort());
	});

	test("leaves out a terminal that is a shell, one that has finished, and one that is gone", async () => {
		const f = await staffed();
		const shell = f.world.shell(f.repo);
		f.world.terminal(shell).labels.flight = "shell";
		addFlight(f, "shell", { terminal: shell });
		const finished = flying(f, "finished");
		f.world.setState(finished, "finished");
		const gone = flying(f, "gone");
		f.world.setState(gone, "gone");
		const live = flying(f, "live");
		expect(await sessionsOnOldFiles(f.ctx)).toEqual([controllerName(f), `alpha's flight live (terminal ${live})`]);
		lose(f, "sp1");
		expect(await sessionsOnOldFiles(f.ctx)).toEqual([`alpha's flight live (terminal ${live})`]);
	});

	test("leaves out a terminal that runs another program: a controller without its role file in its command, a flight whose label names another flight or none", async () => {
		const f = await staffed();
		const controller = f.world.terminal(controllerOf(f, "sp1").terminal);
		controller.argv = ["/bin/zsh", "-lic", '"$@"', "/bin/zsh", "omp", "--system-prompt-template=/elsewhere/controller.md"];
		controller.foreground = { ...controller.foreground, argv: ["omp", "--system-prompt-template=/elsewhere/controller.md"] };
		const other = flying(f, "a");
		f.world.terminal(other).labels.flight = "someone-else";
		addFlight(f, "b");
		const own = flying(f, "c");
		expect(await sessionsOnOldFiles(f.ctx)).toEqual([`alpha's flight c (terminal ${own})`]);
	});

	test("takes a controller whose role file is only in the terminal's own argv, or only in its foreground program's", async () => {
		const f = await staffed();
		const controller = f.world.terminal(controllerOf(f, "sp1").terminal);
		const role = `--system-prompt-template=${paths(f.state, "sp1").role}`;
		const inbox = `--extension=${path.join(f.install, "omp-session", "controller", "extension.ts")}`;
		controller.foreground = { ...controller.foreground, argv: ["omp"] };
		controller.argv = ["omp", role, inbox];
		expect(await sessionsOnOldFiles(f.ctx)).toEqual([controllerName(f)]);
		controller.argv = ["omp"];
		controller.foreground = { ...controller.foreground, argv: ["omp", role, inbox] };
		expect(await sessionsOnOldFiles(f.ctx)).toEqual([controllerName(f)]);
	});

	test("says a controller whose command has no inbox extension has its omp ended, since /restart keeps that command", async () => {
		const f = await staffed();
		const controller = f.world.terminal(controllerOf(f, "sp1").terminal);
		const role = `--system-prompt-template=${paths(f.state, "sp1").role}`;
		controller.argv = ["omp", role, `--extension=${path.join(f.install, "omp-session", "shared", "extension.ts")}`];
		controller.foreground = { ...controller.foreground, argv: controller.argv };
		expect(await sessionsOnOldFiles(f.ctx)).toEqual([`${controllerName(f)}: it lacks the inbox extension, which /restart would not add: end its omp instead, and the airport starts it again when Herdr next starts, while one of the tower's flights is live, or when you run airport.tower`]);
	});

	test("leaves out the one session whose hc get fails and names the others", async () => {
		const f = await staffed();
		const a = flying(f, "a");
		const b = flying(f, "b");
		f.world.failHc("get", "internal", "hc is down", a);
		expect(await sessionsOnOldFiles(f.ctx)).toEqual([controllerName(f), `alpha's flight b (terminal ${b})`]);
		f.world.failHc("get", "internal", "hc is down", controllerOf(f, "sp1").terminal);
		expect(await sessionsOnOldFiles(f.ctx)).toEqual([`alpha's flight b (terminal ${b})`]);
	});

	test("writes each tower's role file again from the installed controller template", async () => {
		const f = await staffed();
		const role = paths(f.state, "sp1").role;
		fs.writeFileSync(path.join(f.install, CONTROLLER_TEMPLATE), "controller v2 of {{label}}\n{{scope}}\n");
		fs.writeFileSync(role, "stale\n");
		await sessionsOnOldFiles(f.ctx);
		expect(fs.readFileSync(role, "utf8")).toContain("controller v2 of alpha");
		expect(fs.readFileSync(role, "utf8")).not.toContain("stale");
	});

	test("runs no command but hc ls and hc get: nothing is sent or typed into any terminal", async () => {
		const f = await staffed();
		flying(f, "a");
		flying(f, "b");
		const before = f.world.calls.length;
		await sessionsOnOldFiles(f.ctx);
		const ran = f.world.calls.slice(before);
		expect(ran.length).toBeGreaterThan(0);
		for (const call of ran) expect(call[0] === "hc" && (call[1] === "ls" || call[1] === "get")).toBe(true);
		expect(f.world.sent()).toEqual([]);
		expect(f.world.ran("hc", "keys")).toEqual([]);
	});
});
