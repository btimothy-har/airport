import { labelNames, ticketRefusal } from "./labels.ts";
import type { Shared } from "./shared.ts";
import { LABEL_COLOURS, type LabelInUse, TicketError, type Tickets } from "./types.ts";

export function groupingOps({ db, write, ticket, waitsFor, setWaits, waitRefs, setLabels, labelsOf }: Shared): Pick<Tickets, "under" | "after" | "label" | "colour" | "labelsInUse"> {
	return {
		under(ids, parent, now) {
			if (ids.length === 0) throw new TicketError("under needs at least one ticket");
			return write(() => {
				const first = [...new Set(ids)];
				const rows = first.map(ticket);
				if (parent !== null) {
					const target = ticket(parent);
					if (first.includes(parent)) throw new TicketError(`ticket #${parent} cannot be under itself`);
					if (target.parent !== undefined) {
						throw new TicketError(`ticket #${parent} is under #${target.parent}: a ticket under a parent has none under itself`);
					}
					const elsewhere = rows.find(row => row.repo !== target.repo);
					if (elsewhere) throw new TicketError(`ticket #${elsewhere.id} is in another place`);
					const holding = rows.find(row => db.query("SELECT 1 FROM tickets WHERE parent = ?").get(row.id) !== null);
					if (holding) throw new TicketError(`ticket #${holding.id} has tickets under it`);
					if (target.state === "closed" && rows.some(row => row.state !== "closed")) throw new TicketError(`ticket #${parent} is closed`);
				}
				for (const row of rows) {
					if (row.parent !== (parent ?? undefined)) db.query("UPDATE tickets SET parent = ?, updated = ? WHERE id = ?").run(parent, now, row.id);
				}
				return first.map(ticket);
			});
		},

		after(id, after, now) {
			return write(() => {
				ticket(id);
				const ids = waitsFor(id, after);
				if (waitRefs(id).map(ref => ref.id).join() !== ids.join()) {
					setWaits(id, ids);
					db.query("UPDATE tickets SET updated = ? WHERE id = ?").run(now, id);
				}
				return waitRefs(id);
			});
		},

		label(id, names, now) {
			const given = labelNames(names, "ticket", ticketRefusal);
			return write(() => {
				ticket(id);
				if (labelsOf(id).map(found => found.name).join() !== given.join()) {
					setLabels(id, given);
					db.query("UPDATE tickets SET updated = ? WHERE id = ?").run(now, id);
				}
				return labelsOf(id);
			});
		},

		colour(name, colour) {
			const [given] = labelNames([name], "ticket", ticketRefusal);
			if (!LABEL_COLOURS.includes(colour)) throw new TicketError(`a label's colour is one of ${LABEL_COLOURS.join(", ")}`);
			return write(() => {
				// A label is agents' text, which the tool's refusals never repeat.
				if (db.query("UPDATE labels SET colour = ? WHERE name = ?").run(colour, given).changes === 0) throw new TicketError("no label by that name");
				return { name: given, colour };
			});
		},

		labelsInUse(repos) {
			return db
				.query<LabelInUse, [string]>(
					`SELECT l.name, l.colour, COUNT(*) AS open FROM labels l JOIN tagged g ON g.label = l.name JOIN tickets t ON t.id = g.ticket
					WHERE t.state <> 'closed' AND t.repo IN (SELECT value FROM json_each(?)) GROUP BY l.name ORDER BY l.name`,
				)
				.all(JSON.stringify(repos));
		},
	};
}
