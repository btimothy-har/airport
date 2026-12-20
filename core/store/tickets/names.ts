/** The name a flight's session holds tickets and writes notes under: `<space>/<flight>@<terminal>`. */
export function sessionName(space: string, flight: string, terminal: string): string {
	return `${sessionPrefix(space, flight)}${terminal}`;
}
/** What every session name of a workspace starts with, or with `flight` every name of that flight's sessions: `<space>/` or `<space>/<flight>@`. */
export function sessionPrefix(space: string, flight?: string): string {
	return flight === undefined ? `${space}/` : `${space}/${flight}@`;
}
export const CONTROLLER_PREFIX = "controller:";
/** The name a controller writes under: `controller:<space>`. */
export function controllerName(space: string): string {
	return `${CONTROLLER_PREFIX}${space}`;
}
/** Whether `name` is a controller's, as `controllerName` makes it. */
export function isControllerName(name: string): boolean {
	return name.startsWith(CONTROLLER_PREFIX);
}
/** The start of the reason on a `released` entry for a flight whose tower's workspace is gone. The controller shows those entries in its updates. */
export const WORKSPACE_GONE = "its tower's workspace is gone";
/** The flight of a session name: the text between its first `/` and its last `@`; a name of another shape is returned whole. */
export function flightOfSession(name: string): string {
	return name.match(/\/(.*)@/)?.[1] ?? name;
}
/** The terminal of a session name: the text after its last `@`; undefined for a name without one (a controller's). */
export function terminalOfSession(name: string): string | undefined {
	const at = name.lastIndexOf("@");
	return at < 0 ? undefined : name.slice(at + 1);
}
