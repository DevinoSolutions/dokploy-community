import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	ResyncCard,
	type ResyncConnection,
	SECRETS_SETTINGS_PATH,
} from "@/components/dashboard/settings/integrations/resync/resync-card";

const connection = (over: Partial<ResyncConnection>): ResyncConnection => ({
	vaultProviderId: "vp-1",
	name: "resync-web-dev",
	credentialExpiresAt: null,
	projects: 1,
	...over,
});

const render = (
	connections: ResyncConnection[] | undefined,
	isPending = false,
) => renderToStaticMarkup(createElement(ResyncCard, { connections, isPending }));

describe("the Resync card on Settings → Integrations", () => {
	it("lists each connection with its projects and token expiry", () => {
		const html = render([
			connection({
				credentialExpiresAt: new Date(Date.now() + 20.5 * 864e5).toISOString(),
			}),
			connection({ vaultProviderId: "vp-2", name: "resync-api", projects: 0 }),
		]);
		expect(html).toContain("resync-web-dev");
		expect(html).toContain("1 project<");
		expect(html).toContain("Token expires in 20 days");
		expect(html).toContain("resync-api");
		expect(html).toContain("Not assigned");
		expect(html).toContain("Manage in Secrets");
		expect(html).toContain(`href="${SECRETS_SETTINGS_PATH}"`);
	});

	it("says it is not connected only when the list was read and is empty", () => {
		expect(render([])).toContain("Not connected.");
		expect(render(undefined)).not.toContain("Not connected.");
		expect(render(undefined)).toContain("could not be loaded");
		expect(render(undefined, true)).toContain("Loading...");
		expect(render(undefined, true)).not.toContain("could not be loaded");
	});
});
