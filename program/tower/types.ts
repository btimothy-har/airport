export interface AppSpace { id: string; folder: string; machine: string | null; tabs: { id: string; name: string; terminals: { terminal: string; pane: string }[] }[] }
export interface TickResult { skipped?: true; failed?: true; pending?: true; created: string[]; errors: string[]; active: boolean }
/** Runs a program on this process's own terminal and gives its exit code; 127 when it could not be started. */
export type Interactive = (cmd: string[], options: { cwd: string; env: Record<string, string> }) => Promise<number>;
