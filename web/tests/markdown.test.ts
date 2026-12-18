import { expect, test } from "bun:test";
import { h } from "preact";
import render from "preact-render-to-string";
import { Markdown, httpsUrl } from "../src/markdown";

const html = (text: string) => render(h(Markdown, { text }));

test("escapes raw HTML tags as literal text without creating elements", () => {
	const out = html("Hello <script>alert(1)</script> and <img src=x onerror=alert(2)>");
	expect(out).not.toContain("<script>");
	expect(out).not.toContain("<img");
	expect(out).toContain("&lt;script>alert(1)&lt;/script>");
	expect(out).toContain("&lt;img src=x onerror=alert(2)>");
});

test.each([
	["https URL", "https://example.com/a", "https://example.com/a"],
	["http URL", "http://example.com", null],
	["javascript scheme", "javascript:alert(1)", null],
	["file scheme", "file:///etc/hosts", null],
	["malformed input", "not a url", null],
])("httpsUrl accepts only https URLs (%s)", (_label, input, expected) => {
	expect(httpsUrl(input)).toBe(expected);
});

test("renders only https markdown and bare links as anchors", () => {
	const out = html(
		"[ok](https://example.com/a) [bad](javascript:alert(1)) [http](http://example.com) [file](file:///etc/hosts) https://example.com/b.",
	);
	expect(out).toContain('<a href="https://example.com/a" target="_blank" rel="noopener noreferrer">ok</a>');
	expect(out).toContain('<a href="https://example.com/b" target="_blank" rel="noopener noreferrer">https://example.com/b</a>.');
	expect(out).toContain("[bad](javascript:alert(1))");
	expect(out).toContain("[http](http://example.com)");
	expect(out).toContain("[file](file:///etc/hosts)");
	expect(out.match(/<a\b/g)?.length).toBe(2);
});

test("renders block and inline markdown formatting", () => {
	const md = [
		"# Heading",
		"",
		"> quoted",
		"",
		"- alpha",
		"- beta",
		"",
		"1. first",
		"2. second",
		"",
		"```ts",
		"**literal**",
		"```",
		"",
		"**bold** *italic* `inline`",
		"next line",
	].join("\n");
	const out = html(md);
	expect(out).toContain("<h3>Heading</h3>");
	expect(out).toContain("<blockquote>quoted</blockquote>");
	expect(out).toContain("<ul><li>alpha</li><li>beta</li></ul>");
	expect(out).toContain("<ol><li>first</li><li>second</li></ol>");
	expect(out).toContain("<pre><code>**literal**</code></pre>");
	expect(out).toContain("<p><strong>bold</strong> <em>italic</em> <code>inline</code><br/>next line</p>");
});
