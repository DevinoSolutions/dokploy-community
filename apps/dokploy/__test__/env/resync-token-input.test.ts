import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ResyncTokenInput } from "@/components/dashboard/settings/vault/resync-token-input";

const FORM = path.resolve(
	__dirname,
	"../../components/dashboard/settings/vault/handle-vault-provider.tsx",
);

const inputTag = (html: string) => html.match(/<input\b[^>]*>/)?.[0] ?? "";

describe("the Resync server-token field keeps password managers away", () => {
	it("renders a masked input that no password manager saves or fills", () => {
		const tag = inputTag(
			renderToStaticMarkup(
				createElement(ResyncTokenInput, { name: "resyncToken", value: "" }),
			),
		);
		expect(tag).toContain('type="password"');
		expect(tag).toContain('autoComplete="off"');
		expect(tag).toContain('data-bwignore="true"');
		expect(tag).toContain('data-1p-ignore="true"');
		expect(tag).toContain('data-lpignore="true"');
	});

	it("a caller's props cannot switch the ignore attributes off", () => {
		const tag = inputTag(
			renderToStaticMarkup(
				createElement(ResyncTokenInput, {
					name: "resyncToken",
					value: "",
					autoComplete: "current-password",
					...{ "data-bwignore": "false", "data-lpignore": "false" },
				}),
			),
		);
		expect(tag).toContain('autoComplete="off"');
		expect(tag).toContain('data-bwignore="true"');
		expect(tag).toContain('data-lpignore="true"');
		expect(tag).not.toContain("current-password");
	});

	it("the provider form renders the Resync token with it", () => {
		const form = fs.readFileSync(FORM, "utf8");
		const block = form.slice(
			form.indexOf('name="resyncToken"'),
			form.indexOf("</FormItem>", form.indexOf('name="resyncToken"')),
		);
		expect(block).toContain("<ResyncTokenInput {...field} />");
		expect(block).not.toContain('<Input type="password"');
	});
});
