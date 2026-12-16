import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { type AppSpace } from "../../tower/types.ts";
import { controllerArgv, controllerFolder, shellLine } from "../../tower/controller-command.ts";
import { paths } from "../../../core/store/store.ts";
import { fixture, gitSandbox } from "../../../testing/world.ts";

gitSandbox();

describe("controller text and launch line", () => {
	test("controllerArgv is the controller's command: env words for its role, home and workspace, the start script with the role file as the prompt template, the controller's extension and the inbox's, its plugin folder with the controller's skills and the airport's plugin root with the agents and skills both roles load, its settings overlay, and --allow-home at the home folder", () => {
		const p = paths("/c", "sp1");
		expect(controllerArgv("/i", "/c", "sp1", p, false)).toEqual(["env", "AIRPORT_ROLE=controller", "AIRPORT_HOME=/c", "AIRPORT_SPACE=sp1", "/i/program/tower/controller.sh", "--system-prompt-template=/c/spaces/sp1/controller.md", "--extension=/i/omp-session/shared/extension.ts", "--extension=/i/omp-session/controller/extension.ts", "--plugin-dir=/i/prompts/commands", "--plugin-dir=/i/prompts", "--config=/i/omp-session/controller/controller.yml", "--session-dir=/c/spaces/sp1/sessions", "--continue"]);
		expect(controllerArgv("/i", "/c", "sp1", p, true)).toEqual(["env", "AIRPORT_ROLE=controller", "AIRPORT_HOME=/c", "AIRPORT_SPACE=sp1", "/i/program/tower/controller.sh", "--allow-home", "--system-prompt-template=/c/spaces/sp1/controller.md", "--extension=/i/omp-session/shared/extension.ts", "--extension=/i/omp-session/controller/extension.ts", "--plugin-dir=/i/prompts/commands", "--plugin-dir=/i/prompts", "--config=/i/omp-session/controller/controller.yml", "--session-dir=/c/spaces/sp1/sessions", "--continue"]);
	});

	test("shellLine quotes only what a shell would split or expand", () => {
		expect(shellLine(["env", "A=b c", "omp"])).toBe("env 'A=b c' omp");
		expect(shellLine(["echo", "it's"])).toBe("echo 'it'\\''s'");
		expect(shellLine(["a", ""])).toBe("a ''");
		expect(shellLine(["env", "AIRPORT_PID=0", "omp", "--session-dir=/a/b_c-d/e.f", "x@y:z,1%+"])).toBe("env AIRPORT_PID=0 omp --session-dir=/a/b_c-d/e.f x@y:z,1%+");
		expect(shellLine(["omp", "--x=$HOME/a*"])).toBe("omp '--x=$HOME/a*'");
	});

	test("controllerFolder is the main checkout of the first terminal's repository, else that terminal's folder", async () => {
		const f = fixture();
		const space = (folder: string, terminals: string[]): AppSpace => ({ id: "sp1", folder, machine: null, tabs: [{ id: "tb1", name: "1", terminals: terminals.map(terminal => ({ terminal, pane: "p1" })) }] });
		const repo = { key: path.join(f.repo, ".git"), label: "alpha", main: f.repo };
		expect(await controllerFolder(f.ctx, space(f.plain, [f.world.shell(f.linked)]))).toEqual({ folder: f.repo, label: "alpha", repo });
		expect(await controllerFolder(f.ctx, space(f.repo, [f.world.shell(f.plain)]))).toEqual({ folder: f.plain, label: "plain" });
		expect(await controllerFolder(f.ctx, space(f.repo, [f.world.shell(f.userHome)]))).toEqual({ folder: f.userHome, label: "~" });
		const moved = f.world.shell(f.plain);
		f.world.terminal(moved).foreground.cwd = f.repo;
		expect(await controllerFolder(f.ctx, space(f.plain, [moved]))).toEqual({ folder: f.repo, label: "alpha", repo });
	});

	test("controllerFolder falls back to the space's folder without a terminal it can read", async () => {
		const f = fixture();
		expect(await controllerFolder(f.ctx, { id: "sp1", folder: f.plain, machine: null, tabs: [{ id: "tb1", name: "1", terminals: [] }] })).toEqual({ folder: f.plain, label: "plain" });
		expect(await controllerFolder(f.ctx, { id: "sp1", folder: f.linked, machine: null, tabs: [] })).toMatchObject({ folder: f.repo, label: "alpha" });
		expect(await controllerFolder(f.ctx, { id: "sp1", folder: f.plain, machine: null, tabs: [{ id: "tb1", name: "1", terminals: [{ terminal: "t999", pane: "p1" }] }] })).toEqual({ folder: f.plain, label: "plain" });
		const gone = path.join(f.plain, "gone");
		expect(await controllerFolder(f.ctx, { id: "sp1", folder: gone, machine: null, tabs: [] })).toEqual({ folder: gone, label: "gone" });
	});
});
