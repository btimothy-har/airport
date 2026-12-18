import { Fragment, h, type ComponentChildren, type VNode } from "preact";

const INLINE_RE =
	/`([^`]+)`|\[([^\]]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)\)|(https:\/\/[^\s<>()]+)|\*\*([^*]+)\*\*|\*([^*]+)\*/g;
const HEADING_TAGS = ["h3", "h4", "h5"] as const;
const BLOCK_START_RE = /^(?:```|#{1,3}\s+\S|>\s?|[*-]\s+\S|\d+\.\s+\S)/;

export function httpsUrl(raw: string): string | null {
	try {
		const url = new URL(raw);
		return url.protocol === "https:" ? url.href : null;
	} catch {
		return null;
	}
}

function anchor(key: number, href: string, label: string): ComponentChildren {
	return h("a", { key, href, target: "_blank", rel: "noopener noreferrer" }, label);
}

function renderInline(text: string): ComponentChildren[] {
	const out: ComponentChildren[] = [];
	let last = 0;
	let key = 0;
	for (const m of text.matchAll(INLINE_RE)) {
		const idx = m.index ?? 0;
		if (idx > last) out.push(text.slice(last, idx));
		if (m[1] !== undefined) {
			out.push(h("code", { key: key++ }, m[1]));
		} else if (m[2] !== undefined && m[3] !== undefined) {
			const safe = httpsUrl(m[3]);
			out.push(safe ? anchor(key++, safe, m[2]) : m[0]);
		} else if (m[4] !== undefined) {
			const raw = m[4].replace(/[.,;:!?]+$/, "");
			const trail = m[4].slice(raw.length);
			const safe = httpsUrl(raw);
			if (safe) {
				out.push(anchor(key++, safe, raw));
				if (trail) out.push(trail);
			} else {
				out.push(m[4]);
			}
		} else if (m[5] !== undefined) {
			out.push(h("strong", { key: key++ }, m[5]));
		} else if (m[6] !== undefined) {
			out.push(h("em", { key: key++ }, m[6]));
		}
		last = idx + m[0].length;
	}
	if (last < text.length) out.push(text.slice(last));
	return out;
}

function renderLines(lines: string[]): ComponentChildren[] {
	const out: ComponentChildren[] = [];
	lines.forEach((line, i) => {
		if (i > 0) out.push(h("br", { key: `br-${i}` }));
		out.push(...renderInline(line));
	});
	return out;
}

export function Markdown({ text }: { text: string }): VNode {
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	const blocks: ComponentChildren[] = [];
	let i = 0;
	let key = 0;

	while (i < lines.length) {
		const line = lines[i];
		if (line.trim() === "") {
			i++;
			continue;
		}
		if (/^```/.test(line)) {
			i++;
			const code: string[] = [];
			while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]);
			if (i < lines.length) i++;
			blocks.push(h("pre", { key: key++ }, h("code", null, code.join("\n"))));
			continue;
		}
		const heading = /^(#{1,3})\s+(.+)$/.exec(line);
		if (heading) {
			blocks.push(h(HEADING_TAGS[heading[1].length - 1], { key: key++ }, renderInline(heading[2])));
			i++;
			continue;
		}
		if (/^>\s?/.test(line)) {
			const quote: string[] = [];
			while (i < lines.length && /^>\s?/.test(lines[i])) {
				quote.push(lines[i++].replace(/^>\s?/, ""));
			}
			blocks.push(h("blockquote", { key: key++ }, renderLines(quote)));
			continue;
		}
		if (/^[*-]\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^[*-]\s+/.test(lines[i])) {
				items.push(lines[i++].replace(/^[*-]\s+/, ""));
			}
			blocks.push(h("ul", { key: key++ }, items.map((s, j) => h("li", { key: j }, renderInline(s)))));
			continue;
		}
		if (/^\d+\.\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\d+\.\s+/.test(lines[i])) {
				items.push(lines[i++].replace(/^\d+\.\s+/, ""));
			}
			blocks.push(h("ol", { key: key++ }, items.map((s, j) => h("li", { key: j }, renderInline(s)))));
			continue;
		}
		const para: string[] = [];
		do {
			para.push(lines[i++]);
		} while (i < lines.length && lines[i].trim() !== "" && !BLOCK_START_RE.test(lines[i]));
		blocks.push(h("p", { key: key++ }, renderLines(para)));
	}

	return h(Fragment, null, blocks);
}
