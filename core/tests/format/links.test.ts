import { describe, expect, test } from "bun:test";
import { httpsUrl } from "../../format/links.ts";

describe("httpsUrl", () => {
	test("gives an https URL as its href", () => {
		expect(httpsUrl(" https://github.com/o/r/pull/7 ")).toBe("https://github.com/o/r/pull/7");
		expect(httpsUrl("https://example.test")).toBe("https://example.test/");
	});

	test("gives undefined for no link, another scheme and text that is no URL", () => {
		expect(httpsUrl(null)).toBeUndefined();
		expect(httpsUrl("http://example.test")).toBeUndefined();
		expect(httpsUrl("javascript:alert(1)")).toBeUndefined();
		expect(httpsUrl("not a url")).toBeUndefined();
	});
});
