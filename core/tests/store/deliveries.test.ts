import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DELIVERY_FILE, DELIVERY_MS, DeliveryError, openDeliveries, PRUNE_MS, touchWake, wakeFile, wakeFolder, type Deliveries } from "../../store/deliveries.ts";

const dirs: string[] = [];
const open: Deliveries[] = [];
afterEach(() => {
	for (const store of open.splice(0)) store.dispose();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-deliveries-"));
	dirs.push(dir);
	return dir;
}
const store = (file = path.join(folder(), DELIVERY_FILE)): Deliveries => {
	const opened = openDeliveries(file);
	open.push(opened);
	return opened;
};
const refusal = (run: () => unknown): Error => {
	try {
		run();
	} catch (error) {
		if (error instanceof Error) return error;
	}
	throw new Error("expected a refusal");
};
const SESSION = "sp1/a@t5";

describe("store", () => {
	test("disarm deletes the session's row; an unknown session is harmless", () => {
		const d = store();
		d.arm(SESSION, 1);
		expect(d.isArmed(SESSION)).toBe(true);
		d.disarm(SESSION);
		expect(d.isArmed(SESSION)).toBe(false);
		d.disarm("sp1/unknown@t5");
		expect(d.isArmed(SESSION)).toBe(false);
	});

	test("arm writes or replaces the session's row; isArmed tells", () => {
		const d = store();
		expect(d.isArmed(SESSION)).toBe(false);
		d.arm(SESSION, 1);
		d.arm(SESSION, 2);
		expect(d.isArmed(SESSION)).toBe(true);
		expect(d.isArmed("sp1/b@t5")).toBe(false);
	});

	test("post gives a pending row with a 12 hex nonce, a fresh one each time, and claim answers it", () => {
		const d = store();
		const first = d.post(SESSION, "controller", "hello", 1000);
		const second = d.post(SESSION, "b", "hi", 1000);
		expect(first.nonce).toMatch(/^[0-9a-f]{12}$/);
		expect(second.nonce).not.toBe(first.nonce);
		expect(second.id).toBeGreaterThan(first.id);
		expect(d.state(first.id)).toBe("pending");
		expect(d.claim(SESSION, 1000)).toEqual({ id: first.id, sender: "controller", nonce: first.nonce, text: "hello" });
		expect(d.state(first.id)).toBe("claimed");
		expect(d.state(999)).toBeUndefined();
	});

	test("claim answers rows in posting order, then undefined", () => {
		const d = store();
		d.post(SESSION, "controller", "one", 1);
		d.post(SESSION, "controller", "two", 2);
		expect(d.claim(SESSION, 3)?.text).toBe("one");
		expect(d.claim(SESSION, 3)?.text).toBe("two");
		expect(d.claim(SESSION, 3)).toBeUndefined();
	});

	test("settle changes only a claimed row; withdraw only a pending one", () => {
		const d = store();
		const a = d.post(SESSION, "controller", "a", 1);
		expect(d.settle(a.id, "delivered")).toBe(false);
		expect(d.state(a.id)).toBe("pending");
		d.claim(SESSION, 2);
		expect(d.withdraw(a.id)).toBe(false);
		expect(d.settle(a.id, "failed")).toBe(true);
		expect(d.state(a.id)).toBe("failed");
		expect(d.settle(a.id, "delivered")).toBe(false);
		expect(d.state(a.id)).toBe("failed");
		const b = d.post(SESSION, "controller", "b", 1);
		expect(d.withdraw(b.id)).toBe(true);
		expect(d.state(b.id)).toBe("withdrawn");
		expect(d.withdraw(b.id)).toBe(false);
		const c = d.post(SESSION, "controller", "c", 1);
		d.claim(SESSION, 2);
		expect(d.settle(c.id, "delivered")).toBe(true);
		expect(d.state(c.id)).toBe("delivered");
	});
});

describe("expired rows", () => {
	test("a pending row with expires <= now is not claimed and stays pending", () => {
		const d = store();
		const { id } = d.post(SESSION, "controller", "x", 1000);
		expect(d.claim(SESSION, 1000 + DELIVERY_MS)).toBeUndefined();
		expect(d.claim(SESSION, 1000 + DELIVERY_MS + 1)).toBeUndefined();
		expect(d.state(id)).toBe("pending");
		expect(d.claim(SESSION, 1000 + DELIVERY_MS - 1)?.id).toBe(id);
	});
});

describe("claim, withdraw and expiry racing for one row", () => {
	test("claim before expire: the session holds the row and the sender's withdraw loses", () => {
		const d = store();
		const { id } = d.post(SESSION, "controller", "x", 0);
		expect(d.claim(SESSION, DELIVERY_MS - 10)?.id).toBe(id);
		expect(d.withdraw(id)).toBe(false);
		expect(d.settle(id, "delivered")).toBe(true);
		expect(d.state(id)).toBe("delivered");
	});

	test("expire before claim: the sender withdraws and no later claim answers it", () => {
		const d = store();
		const { id } = d.post(SESSION, "controller", "x", 0);
		expect(d.withdraw(id)).toBe(true);
		expect(d.claim(SESSION, DELIVERY_MS - 10)).toBeUndefined();
		expect(d.claim(SESSION, DELIVERY_MS + 10)).toBeUndefined();
		expect(d.state(id)).toBe("withdrawn");
	});

	test("a claim at the deadline loses; an abandoned row never arrives later", () => {
		const d = store();
		const { id } = d.post(SESSION, "controller", "x", 0);
		expect(d.claim(SESSION, DELIVERY_MS)).toBeUndefined();
		expect(d.withdraw(id)).toBe(true);
		expect(d.claim(SESSION, DELIVERY_MS + 1)).toBeUndefined();
		expect(d.settle(id, "delivered")).toBe(false);
		expect(d.state(id)).toBe("withdrawn");
	});

	test("withdraw lost to a claim leaves the row to the session, never both", () => {
		const d = store();
		const { id } = d.post(SESSION, "controller", "x", 0);
		d.claim(SESSION, 1);
		expect(d.withdraw(id)).toBe(false);
		expect(d.state(id)).toBe("claimed");
		expect(d.settle(id, "delivered")).toBe(true);
		expect(d.withdraw(id)).toBe(false);
		expect(d.state(id)).toBe("delivered");
	});

	test("a session that crashes after its claim leaves the row claimed", () => {
		const d = store();
		const { id } = d.post(SESSION, "controller", "x", 0);
		d.claim(SESSION, 1);
		expect(d.withdraw(id)).toBe(false);
		expect(d.claim(SESSION, 2)).toBeUndefined();
		expect(d.state(id)).toBe("claimed");
	});

	test("after withdraw, claim answers undefined", () => {
		const d = store();
		const { id } = d.post(SESSION, "controller", "x", 0);
		expect(d.withdraw(id)).toBe(true);
		expect(d.claim(SESSION, 1)).toBeUndefined();
	});

	test("a withdrawn row at 1000 ms is never claimed later", () => {
		const d = store();
		const { id } = d.post(SESSION, "controller", "x", 0);
		expect(d.withdraw(id)).toBe(true);
		expect(d.claim(SESSION, 1001)).toBeUndefined();
		expect(d.state(id)).toBe("withdrawn");
	});
});

describe("claims by another tower or terminal", () => {
	test("another tower's and another terminal's session never claim the row", () => {
		const d = store();
		const { id } = d.post(SESSION, "controller", "x", 0);
		expect(d.claim("sp2/a@t5", 1)).toBeUndefined();
		expect(d.claim("sp1/a@t6", 1)).toBeUndefined();
		expect(d.state(id)).toBe("pending");
		expect(d.claim(SESSION, 1)?.id).toBe(id);
	});
});

describe("pruning of old rows and wake files", () => {
	test("post deletes rows older than PRUNE_MS and touchWake deletes older files; newer stay", () => {
		const d = store();
		const now = 10 * PRUNE_MS;
		const old = d.post(SESSION, "controller", "old", now - PRUNE_MS - 1);
		const edge = d.post(SESSION, "controller", "edge", now - PRUNE_MS);
		const fresh = d.post(SESSION, "controller", "fresh", now - 1);
		const current = d.post(SESSION, "controller", "current", now);
		expect(d.state(old.id)).toBeUndefined();
		expect([edge.id, fresh.id, current.id].map(id => d.state(id))).toEqual(["pending", "pending", "pending"]);

		const home = folder();
		touchWake(home, "sp1/old@t1", 0);
		touchWake(home, "sp1/new@t1", 0);
		const stale = wakeFile(home, "sp1/old@t1");
		const recent = wakeFile(home, "sp1/new@t1");
		fs.utimesSync(stale, (now - PRUNE_MS - 1) / 1000, (now - PRUNE_MS - 1) / 1000);
		fs.utimesSync(recent, (now - 1000) / 1000, (now - 1000) / 1000);
		touchWake(home, SESSION, now);
		expect(fs.existsSync(stale)).toBe(false);
		expect(fs.existsSync(recent)).toBe(true);
		expect(fs.existsSync(wakeFile(home, SESSION))).toBe(true);
	});
});

describe("wake files", () => {
	test("paths: wake folder and the encoded session's file", () => {
		expect(wakeFolder("/h")).toBe("/h/wake");
		expect(wakeFile("/h", SESSION)).toBe(`/h/wake/${encodeURIComponent(SESSION)}`);
	});

	test("touchWake makes the folder 0700 when missing and appends one newline byte each time", () => {
		const home = folder();
		touchWake(home, SESSION, Date.now());
		expect(fs.statSync(wakeFolder(home)).mode & 0o777).toBe(0o700);
		touchWake(home, SESSION, Date.now());
		expect(fs.readFileSync(wakeFile(home, SESSION), "utf8")).toBe("\n\n");
	});
});

describe("the deliveries.db file", () => {
	test("deliveries.db is version 1, mode 0600, with both tables", () => {
		const file = path.join(folder(), DELIVERY_FILE);
		store(file);
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		const db = new Database(file, { readonly: true });
		expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBe(1);
		const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
		db.close();
		expect(tables).toEqual(["armed", "deliveries"]);
	});

	test("a file of version 2 is refused with the restart text, another non-zero version with the state folder text", () => {
		const file = path.join(folder(), DELIVERY_FILE);
		store(file).dispose();
		open.pop();
		const set = (version: number) => {
			const db = new Database(file);
			db.run(`PRAGMA user_version = ${version}`);
			db.close();
		};
		set(2);
		const higher = refusal(() => openDeliveries(file));
		expect(higher).toBeInstanceOf(DeliveryError);
		expect(higher.message).toBe("deliveries.db has version 2, which this airport does not read (it reads 1): restart this session if a newer airport is installed");
		fs.rmSync(file);
		store(file).dispose();
		open.pop();
		set(-1);
		expect(refusal(() => openDeliveries(file)).message).toBe("deliveries.db has version -1, which this airport does not read (it reads 1): give the airport a state folder of its own");
	});
});
