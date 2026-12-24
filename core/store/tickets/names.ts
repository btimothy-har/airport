/** The name a flight's session holds tickets and writes notes under: `<space>/<flight>@<terminal>`. */
export function sessionName(space: string, flight: string, terminal: string): string {
	return `${space}/${flight}@${terminal}`;
}
/** The name a controller writes under: `controller:<space>`. */
export function controllerName(space: string): string {
	return `controller:${space}`;
}
/** The flight of a session name: the text between its first `/` and its last `@`; a name of another shape is returned whole. */
export function flightOfSession(name: string): string {
	return name.match(/\/(.*)@/)?.[1] ?? name;
}
