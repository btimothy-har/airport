export {};

interface ExecReply {
	code: number;
	stdout: string;
	stderr: string;
}

const [url, tool, ...argv] = process.argv.slice(2);
if (!url || !tool) {
	process.stderr.write("herdr-shim: missing loopback url or tool name\n");
	process.exitCode = 126;
} else {
	try {
		const res = await fetch(`${url}/exec`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ tool, argv, cwd: process.cwd() }),
		});
		const reply = (await res.json()) as ExecReply;
		if (reply.stdout) process.stdout.write(reply.stdout);
		if (reply.stderr) process.stderr.write(reply.stderr);
		process.exitCode = reply.code;
	} catch (error) {
		process.stderr.write(`herdr-shim: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 126;
	}
}
