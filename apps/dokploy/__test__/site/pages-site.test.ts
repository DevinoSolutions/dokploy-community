import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
	GENERATE_COMMAND,
	generateChangelogPage,
	MAX_RELEASES,
} from "../../../../scripts/generate-changelog-page.mjs";

/**
 * Public site (GitHub Pages, legacy Jekyll build from the repo root, served at
 * https://dokploy-community.devino.ca).
 *
 * Block 1 checks the files in the repository and always runs.
 * Block 2 fetches the deployed site (not mocked) and only runs with
 * `SITE_LIVE_TESTS=1`. Its assertions pass once the files below are on
 * `canary` and Pages has rebuilt:
 *
 *   SITE_LIVE_TESTS=1 npx vitest run --config __test__/vitest.config.ts \
 *     __test__/site/pages-site.test.ts
 */

const SITE = "https://dokploy-community.devino.ca";
const REPO_ROOT = path.resolve(__dirname, "../../../..");

const read = (file: string) =>
	fs.readFileSync(path.join(REPO_ROOT, file), "utf8");

/** Splits a Markdown file into parsed YAML front matter and its body. */
const parseMarkdown = (file: string) => {
	const raw = read(file).replace(/\r\n/g, "\n");
	const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
	if (!match) throw new Error(`${file} has no front matter`);
	return {
		frontMatter: parseYaml(match[1] as string) as Record<string, unknown>,
		body: match[2] as string,
	};
};

const JSON_LD_RE = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;

type FaqPage = {
	"@context": string;
	"@type": string;
	mainEntity: {
		"@type": string;
		name: string;
		acceptedAnswer: { "@type": string; text: string };
	}[];
};

const extractFaqPage = (html: string): FaqPage | undefined => {
	for (const match of html.matchAll(JSON_LD_RE)) {
		const data = JSON.parse(match[1] as string) as FaqPage;
		if (data["@type"] === "FAQPage") return data;
	}
	return undefined;
};

const indexNowKeyFiles = () =>
	fs.readdirSync(REPO_ROOT).filter((name) => /^[0-9a-f]{32}\.txt$/.test(name));

/** The release the repository is at, for example `v0.30.8-community.1`. */
const packageVersion = (
	JSON.parse(read("apps/dokploy/package.json")) as { version: string }
).version;

const COMMUNITY_TAG_RE = /v\d+\.\d+\.\d+-community\.\d+/g;

const REPO_URL = "https://github.com/DevinoSolutions/dokploy-community";
const LICENSE_URL = `${REPO_URL}/blob/canary/LICENSE.MD`;
/** Feature guide pages: the fork-only features upstream Dokploy does not ship. */
const GUIDE_PAGES = [
	{ file: "mcp-server.md", permalink: "/mcp-server/" },
	{ file: "build-policy.md", permalink: "/build-policy/" },
	{ file: "deploy-queue.md", permalink: "/deploy-queue/" },
	{
		file: "compose-rolling-replace.md",
		permalink: "/compose-rolling-replace/",
	},
	{ file: "api.md", permalink: "/api/" },
	{ file: "webhooks.md", permalink: "/webhooks/" },
	{ file: "tailscale.md", permalink: "/tailscale/" },
	{ file: "cloudflare-tunnel.md", permalink: "/cloudflare-tunnel/" },
	{ file: "backups.md", permalink: "/backups/" },
	{
		file: "dokploy-vs-community.md",
		permalink: "/dokploy-vs-community-edition/",
	},
];
const GUIDE_FILES = GUIDE_PAGES.map((page) => page.file);
/**
 * The docs hub. Its file is not docs.md and it does not live in docs/, which is
 * internal documentation excluded from the site; the permalink is /docs/.
 */
const DOCS_HUB = { file: "documentation.md", permalink: "/docs/" };
/** Generated from CHANGELOG.md by scripts/generate-changelog-page.mjs. */
const CHANGELOG_PAGE = { file: "releases.md", permalink: "/changelog/" };
const HUB_PAGE_FILES = [DOCS_HUB.file, CHANGELOG_PAGE.file];
const MARKDOWN_PAGES = [
	"README.md",
	"faq.md",
	"integrations.md",
	"404.md",
	...GUIDE_FILES,
	...HUB_PAGE_FILES,
];

/** Drops fenced code blocks (``` or ~~~, also when indented in a list). */
const withoutCodeFences = (text: string) => {
	let inFence = false;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.filter((line) => {
			if (/^\s*(```|~~~)/.test(line)) {
				inFence = !inFence;
				return false;
			}
			return !inFence;
		})
		.join("\n");
};

/** Markdown front matter if there is any (README.md has none). */
const frontMatterOf = (file: string) => {
	const match = read(file)
		.replace(/\r\n/g, "\n")
		.match(/^---\n([\s\S]*?)\n---\n/);
	return match
		? (parseYaml(match[1] as string) as Record<string, unknown>)
		: {};
};

/** The PNG width and height from the IHDR chunk. */
const pngSize = (file: string) => {
	const buffer = fs.readFileSync(path.join(REPO_ROOT, file));
	expect(buffer.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
	expect(buffer.subarray(12, 16).toString("ascii")).toBe("IHDR");
	return {
		width: buffer.readUInt32BE(16),
		height: buffer.readUInt32BE(20),
		bytes: buffer.length,
	};
};

describe("pages site: repository files", () => {
	describe("_config.yml", () => {
		const config = parseYaml(read("_config.yml")) as Record<string, unknown>;
		const exclude = (config.exclude ?? []) as string[];

		it("uses the https site URL with an empty baseurl", () => {
			expect(config.url).toBe(SITE);
			expect(config.baseurl).toBe("");
		});

		it("has a title, an English language and a description with the key terms", () => {
			expect(config.title).toBe("Dokploy Community Edition");
			expect(config.lang).toBe("en");
			const description = String(config.description);
			expect(description).toContain("Dokploy fork");
			expect(description).toContain("self-hosted");
			expect(description.length).toBeGreaterThan(100);
			expect(description.length).toBeLessThanOrEqual(200);
		});

		it("has a short tagline so the home page <title> stays under about 60 characters", () => {
			const homeTitle = `${config.title} | ${config.tagline}`;
			expect(homeTitle.length).toBeLessThanOrEqual(60);
		});

		it("enables jekyll-seo-tag and jekyll-sitemap", () => {
			expect(config.plugins).toEqual(
				expect.arrayContaining(["jekyll-seo-tag", "jekyll-sitemap"]),
			);
		});

		it("excludes source and internal documentation from the site", () => {
			for (const dir of ["apps", "packages", "docs", ".github", ".claude"]) {
				expect(exclude).toContain(dir);
			}
			expect(exclude).toContain("node_modules");
		});

		it("keeps CHANGELOG.md itself off the site (releases.md is the page)", () => {
			expect(exclude).toContain("CHANGELOG.md");
		});

		it("does not set a theme (keeps the default one)", () => {
			expect(config).not.toHaveProperty("theme");
			expect(config).not.toHaveProperty("remote_theme");
		});

		it("keeps the site description within a search snippet", () => {
			const description = String(config.description);
			expect(description.length).toBeGreaterThanOrEqual(70);
			expect(description.length).toBeLessThanOrEqual(160);
		});

		it("sets the social preview image for every page and does not exclude it", () => {
			// jekyll-seo-tag reads `image` from the page only, so it comes in
			// through front matter defaults.
			const defaults = (config.defaults ?? []) as {
				scope?: { path?: string };
				values?: Record<string, unknown>;
			}[];
			const forAllPages = defaults.find(
				(entry) => entry.scope?.path === "" && entry.values?.image,
			);
			expect(forAllPages?.values?.image).toBe("/assets/og.png");
			expect(fs.existsSync(path.join(REPO_ROOT, "assets/og.png"))).toBe(true);
			expect(exclude).not.toContain("assets");
			expect(exclude).not.toContain("assets/og.png");
		});

		it("has a version equal to the package.json version", () => {
			expect(config.version).toBe(packageVersion);
		});

		it("does not exclude anything the public site serves", () => {
			const served = [
				"README.md",
				"404.md",
				"_layouts",
				"_includes",
				"assets",
				"integrations.md",
				"faq.md",
				...GUIDE_FILES,
				...HUB_PAGE_FILES,
				"llms.txt",
				"robots.txt",
				"install.sh",
				"CNAME",
			];
			for (const file of served) {
				expect(exclude).not.toContain(file);
			}
		});

		it("excludes only paths that exist or are common tooling names", () => {
			// Guards against typos in the exclude list: every entry that is not a
			// known optional name must exist at the repository root.
			const optional = new Set([
				"scripts",
				"vendor",
				"node_modules",
				"Gemfile",
				"Gemfile.lock",
			]);
			for (const entry of exclude) {
				if (optional.has(entry)) continue;
				expect(
					fs.existsSync(path.join(REPO_ROOT, entry)),
					`${entry} is excluded but does not exist`,
				).toBe(true);
			}
		});
	});

	describe("robots.txt", () => {
		const robots = read("robots.txt");

		it("declares the sitemap", () => {
			expect(robots).toMatch(
				/^Sitemap: https:\/\/dokploy-community\.devino\.ca\/sitemap\.xml\s*$/m,
			);
		});

		it("allows everything", () => {
			expect(robots).toMatch(/^User-agent: \*$/m);
			expect(robots).toMatch(/^Allow: \/$/m);
			expect(robots).not.toMatch(/^Disallow:\s*\/\s*$/m);
		});

		it("has no front matter", () => {
			expect(robots.startsWith("---")).toBe(false);
		});
	});

	describe("llms.txt", () => {
		const llms = read("llms.txt");
		const lines = llms.split(/\r?\n/);
		const links = [...llms.matchAll(/\]\(([^)\s]+)\)/g)].map(
			(match) => match[1] as string,
		);

		it("starts with an H1 followed by a blockquote summary", () => {
			expect(llms.startsWith("# ")).toBe(true);
			const firstContent = lines.slice(1).find((line) => line.trim() !== "");
			expect(firstContent?.startsWith("> ")).toBe(true);
		});

		it("has link sections", () => {
			const sections = lines.filter((line) => line.startsWith("## "));
			expect(sections.length).toBeGreaterThanOrEqual(3);
			expect(links.length).toBeGreaterThanOrEqual(8);
		});

		it("uses only absolute https links", () => {
			for (const link of links) {
				expect(link, link).toMatch(/^https:\/\//);
			}
		});

		it("links the integrations page, the FAQ, the repository, releases and issues", () => {
			expect(links).toEqual(
				expect.arrayContaining([
					`${SITE}/integrations/`,
					`${SITE}/faq/`,
					"https://github.com/DevinoSolutions/dokploy-community",
					"https://github.com/DevinoSolutions/dokploy-community/releases",
					"https://github.com/DevinoSolutions/dokploy-community/issues",
				]),
			);
		});

		it("lists the docs hub and the changelog page", () => {
			expect(links).toContain(`${SITE}${DOCS_HUB.permalink}`);
			expect(links).toContain(`${SITE}${CHANGELOG_PAGE.permalink}`);
		});

		it("carries the install command and image name from the README", () => {
			const readme = read("README.md");
			const install =
				"curl -sSL https://dokploy-community.devino.ca/install.sh | sh";
			expect(readme).toContain(install);
			expect(llms).toContain(install);
			expect(readme).toContain("ghcr.io/devinosolutions/dokploy-community");
			expect(llms).toContain("ghcr.io/devinosolutions/dokploy-community");
		});
	});

	describe("faq.md", () => {
		const { frontMatter, body } = parseMarkdown("faq.md");
		const faqPage = (() => {
			const blocks = [...body.matchAll(JSON_LD_RE)];
			expect(blocks.length).toBe(1);
			return JSON.parse(
				(blocks[0] as RegExpMatchArray)[1] as string,
			) as FaqPage;
		})();

		it("has title, description and the /faq/ permalink", () => {
			expect(String(frontMatter.title).length).toBeGreaterThan(10);
			expect(String(frontMatter.description).length).toBeGreaterThan(50);
			expect(frontMatter.permalink).toBe("/faq/");
		});

		it("embeds a parseable FAQPage with 8 to 16 questions", () => {
			expect(faqPage["@context"]).toBe("https://schema.org");
			expect(faqPage["@type"]).toBe("FAQPage");
			expect(faqPage.mainEntity.length).toBeGreaterThanOrEqual(8);
			expect(faqPage.mainEntity.length).toBeLessThanOrEqual(16);
		});

		it("keeps the description short enough for a search snippet and names MCP and webhooks", () => {
			const description = String(frontMatter.description);
			expect(description.length).toBeLessThanOrEqual(160);
			expect(description).toMatch(/MCP/);
			expect(description).toMatch(/webhook/i);
		});

		it("shows every Question name verbatim as a heading", () => {
			const headings = body
				.split("\n")
				.filter((line) => line.startsWith("## "))
				.map((line) => line.slice(3).trim());
			for (const question of faqPage.mainEntity) {
				expect(question["@type"]).toBe("Question");
				expect(headings).toContain(question.name);
			}
		});

		it("shows every Answer text verbatim as a paragraph of the page", () => {
			const visible = body.replace(JSON_LD_RE, "");
			const paragraphs = visible.split(/\n{2,}/).map((p) => p.trim());
			for (const question of faqPage.mainEntity) {
				expect(question.acceptedAnswer["@type"]).toBe("Answer");
				expect(paragraphs, question.name).toContain(
					question.acceptedAnswer.text,
				);
			}
		});

		it("keeps answers free of text Jekyll's Markdown would rewrite", () => {
			// kramdown turns quotes, double hyphens and ... into typographic
			// characters, which would make the visible text differ from the JSON-LD.
			for (const question of faqPage.mainEntity) {
				const { text } = question.acceptedAnswer;
				expect(text, question.name).not.toMatch(/['"`]|--|\.\.\.|[*<>&{}]/);
			}
		});

		it("covers the questions people search for", () => {
			const names = faqPage.mainEntity.map((q) => q.name).join("\n");
			for (const topic of [
				/What is Dokploy Community Edition/,
				/affiliated with Dokploy/,
				/install/,
				/migrate from upstream Dokploy/,
				/multi-arch/,
				/uptime monitoring/,
				/Offline/,
				/log viewer/,
				/sync/,
				/telemetry/,
				/webhook/,
				/MCP/,
				/Claude Code/,
				/DoDomain/,
				/move a Dokploy service to another server/,
			]) {
				expect(names).toMatch(topic);
			}
		});

		it("gives the MCP answer the exact command from the README", () => {
			const command =
				"claude mcp add --transport http --scope user dokploy https://<host>/api/mcp";
			expect(read("README.md")).toContain(command);
			expect(body).toContain(command);
		});

		it("states the 25 MB webhook limit that the deploy routes really enforce", () => {
			const answer = faqPage.mainEntity.find((q) => /webhook/.test(q.name))
				?.acceptedAnswer.text;
			expect(answer).toMatch(/1 MB/);
			expect(answer).toMatch(/25 MB/);
			expect(answer).toMatch(/413/);
			// Official Dokploy has had the same 25 MB limit since v0.31.0 (not
			// only the fork), so the answer must not present it as fork-only.
			expect(answer).toContain("up to v0.30.10");
			expect(answer).toContain("since v0.31.0");
			for (const route of [
				"apps/dokploy/pages/api/deploy/[refreshToken].ts",
				"apps/dokploy/pages/api/deploy/compose/[refreshToken].ts",
				"apps/dokploy/pages/api/deploy/github.ts",
			]) {
				expect(read(route), route).toContain('sizeLimit: "25mb"');
			}
		});

		it("answers how to move a service with the scan, copy-based cutover and restart-on-failure facts from the changelog", () => {
			const answer = faqPage.mainEntity.find((q) =>
				/move a Dokploy service/.test(q.name),
			)?.acceptedAnswer.text;
			expect(answer).toMatch(/multi-server/);
			expect(answer).toMatch(/Application/);
			expect(answer).toMatch(/Compose/);
			expect(answer).toMatch(/database/);
			expect(answer).toMatch(/scan/);
			expect(answer).toMatch(/copy-based cutover/);
			expect(answer).toMatch(/restarted/);
			expect(body).toContain(`](${REPO_URL}/pull/148)`);
			expect(read("CHANGELOG.md")).toContain(
				"**Move a service to another server**",
			);
		});

		it("has no Liquid tags that Jekyll would evaluate", () => {
			expect(body).not.toMatch(/\{\{|\{%/);
		});
	});

	describe("integrations.md", () => {
		const { frontMatter, body } = parseMarkdown("integrations.md");

		it("has title, description and the /integrations/ permalink", () => {
			expect(String(frontMatter.title).length).toBeGreaterThan(10);
			expect(String(frontMatter.description).length).toBeGreaterThan(50);
			expect(frontMatter.permalink).toBe("/integrations/");
		});

		it("covers all five integrations", () => {
			for (const name of [
				"Uptimely",
				"Snapvisor",
				"DoDomain",
				"Sendly",
				"Notifly",
			]) {
				expect(body).toContain(name);
			}
		});

		it("states the Uptimely limits", () => {
			expect(body).toContain("Website monitor is created per HTTPS domain");
			expect(body).toContain("AI write operations");
			expect(body).toContain("cannot be deleted from Dokploy");
			expect(body).toContain("404");
			expect(body).toContain("**Offline**");
		});

		it("has no Liquid tags that Jekyll would evaluate", () => {
			expect(body).not.toMatch(/\{\{|\{%/);
		});

		it("is reachable by the in-page anchors the FAQ and llms.txt use", () => {
			const slug = (heading: string) =>
				heading
					.toLowerCase()
					.replace(/[^a-z0-9 -]/g, "")
					.replace(/ /g, "-");
			const anchors = body
				.split("\n")
				.filter((line) => line.startsWith("## "))
				.map((line) => slug(line.slice(3)));
			const referenced = [
				...read("llms.txt").matchAll(/integrations\/#([a-z0-9-]+)/g),
				...read("faq.md").matchAll(/integrations\/#([a-z0-9-]+)/g),
			].map((match) => match[1] as string);
			expect(referenced.length).toBeGreaterThan(0);
			for (const anchor of referenced) {
				expect(anchors).toContain(anchor);
			}
		});
	});

	describe("README.md", () => {
		const readme = read("README.md");

		it("links the site pages with absolute https URLs", () => {
			expect(readme).toContain(`](${SITE}/integrations/)`);
			expect(readme).toContain(`](${SITE}/faq/)`);
		});

		it("links the docs hub and the changelog from its Guides section with absolute https URLs", () => {
			const guides = readme.split(/^## /m).find((s) => s.startsWith("Guides"));
			expect(guides).toBeDefined();
			expect(guides).toContain(`](${SITE}${DOCS_HUB.permalink})`);
			expect(guides).toContain(`](${SITE}${CHANGELOG_PAGE.permalink})`);
		});

		it("keeps the title as its first line (it is the site index)", () => {
			expect(readme.startsWith("# Dokploy Community Edition")).toBe(true);
		});

		it("shows the env reference syntax without feeding it to Liquid", () => {
			expect(readme).toContain(
				"<code>${&#123;service.&lt;name&gt;.fqdn}}</code>",
			);
		});
	});

	describe("Liquid", () => {
		// GitHub Pages runs every page through Liquid, which silently drops
		// `{{ ... }}` and `{% ... %}`. Escape them as `&#123;` in raw HTML.
		// releases.md is covered by the generator tests below, which also forbid
		// Liquid delimiters in its output.
		it.each([
			"README.md",
			"faq.md",
			"integrations.md",
			...GUIDE_FILES,
			DOCS_HUB.file,
		])("%s has no Liquid delimiters", (file) => {
			const text = read(file);
			expect(text).not.toContain("{{");
			expect(text).not.toContain("{%");
		});
	});

	describe("release version references", () => {
		// llms.txt and faq.md went stale after a release once (they still said
		// v0.30.7 while the package was v0.30.8). Every install command, tag
		// example and "based on" statement must follow the package version and
		// the README. Historical mentions ("Since v0.30.7-community.9 ...",
		// README's "New in ..." sections) are exempt.
		const readme = read("README.md");
		const baseVersion = readme.match(
			/Based on \*\*Dokploy (v\d+\.\d+\.\d+)\*\*/,
		)?.[1] as string;

		/**
		 * Tags that are examples or commands, not history: "since vX" mentions
		 * and links to a specific release's notes keep their version.
		 */
		const currentTags = (text: string) =>
			[...text.matchAll(COMMUNITY_TAG_RE)]
				.filter((match) => {
					const before = text.slice(Math.max(0, match.index - 14), match.index);
					return !/since $/i.test(before) && !before.endsWith("/releases/tag/");
				})
				.map((match) => match[0]);

		it("has a release version in package.json and a base version in the README", () => {
			expect(packageVersion).toMatch(/^v\d+\.\d+\.\d+-community\.\d+$/);
			expect(baseVersion).toMatch(/^v\d+\.\d+\.\d+$/);
			expect(packageVersion.startsWith(`${baseVersion}-community.`)).toBe(true);
			expect(readme).toContain(`Fork version **${packageVersion}**`);
		});

		it("README install and switch commands use the package version", () => {
			const commandLines = readme
				.split(/\r?\n/)
				.filter(
					(line) =>
						line.includes("DOKPLOY_VERSION=") ||
						line.includes("dokploy-community:v"),
				);
			// the switch command, DOKPLOY_VERSION and the versioned image tag
			expect(commandLines.length).toBeGreaterThanOrEqual(3);
			for (const line of commandLines) {
				const tags = line.match(COMMUNITY_TAG_RE) ?? [];
				expect(tags.length, line).toBeGreaterThan(0);
				for (const tag of tags) expect(tag, line).toBe(packageVersion);
			}
		});

		it.each(["llms.txt", "faq.md"])(
			"%s commands and tag examples use the package version",
			(file) => {
				const tags = currentTags(read(file));
				expect(tags.length).toBeGreaterThan(0);
				for (const tag of tags) expect(tag, file).toBe(packageVersion);
			},
		);

		it.each(["llms.txt", "faq.md", "dokploy-vs-community.md"])(
			"%s says it is based on the README's upstream version",
			(file) => {
				const text = read(file);
				const stated = [
					...text.matchAll(/upstream Dokploy (v\d+\.\d+\.\d+)/gi),
				];
				expect(stated.length, file).toBeGreaterThan(0);
				for (const match of stated) expect(match[1], file).toBe(baseVersion);
			},
		);

		it("the go-back-to-official commands use the README's upstream version", () => {
			const official = /dokploy\/dokploy:(v\d+\.\d+\.\d+)/g;
			for (const text of [readme, read("faq.md")]) {
				const versions = [...text.matchAll(official)].map((m) => m[1]);
				expect(versions.length).toBeGreaterThan(0);
				for (const version of versions) expect(version).toBe(baseVersion);
			}
			// The fork's latest migrations are newer than the ones in official
			// v0.31.5 to v0.31.11, so only the base version is a safe way back.
			expect(read("faq.md")).toContain(`the fork is based on, ${baseVersion}.`);
			expect(read("dokploy-vs-community.md")).toContain(
				`the version the fork is based on, ${baseVersion}.`,
			);
		});
	});

	describe("layout and navigation", () => {
		const layout = read("_layouts/default.html");
		const nav = layout.match(/<nav\b[\s\S]*?<\/nav>/)?.[0] ?? "";
		const footer = layout.match(/<footer\b[\s\S]*?<\/footer>/)?.[0] ?? "";

		it("overrides the default layout and keeps the SEO tag", () => {
			expect(layout).toContain("{% seo %}");
			expect(layout).toContain("{{ content }}");
			expect(layout).toContain("anchors.add();");
			expect(layout).toMatch(/^<!DOCTYPE html>/);
		});

		it("includes head-custom.html and the file exists", () => {
			expect(layout).toContain("{% include head-custom.html %}");
			expect(
				fs.existsSync(path.join(REPO_ROOT, "_includes/head-custom.html")),
			).toBe(true);
		});

		it("contains no heading element, so the page content owns the only H1", () => {
			expect(layout).not.toMatch(/<h1/i);
		});

		it("has a site navigation that is not a heading and links the FAQ and integrations pages", () => {
			expect(nav).toContain('aria-label="Site"');
			expect(nav).toMatch(/href="\{\{ "\/faq\/" \| relative_url \}\}"/);
			expect(nav).toMatch(
				/href="\{\{ "\/integrations\/" \| relative_url \}\}"/,
			);
			expect(nav).toContain("#fresh-install");
			expect(nav).toContain(REPO_URL);
			expect(nav).toContain(`${REPO_URL}/releases`);
		});

		it("links the install section the README really has", () => {
			expect(read("README.md")).toMatch(/^## Fresh install\s*$/m);
		});

		it("has a footer with the repository, FAQ, integrations, llms.txt and license links", () => {
			expect(footer).toContain(REPO_URL);
			expect(footer).toContain("/faq/");
			expect(footer).toContain("/integrations/");
			expect(footer).toContain("/llms.txt");
			expect(footer).toContain(LICENSE_URL);
		});

		it("links the docs hub from the nav (with aria-current) and the docs hub and changelog from the footer", () => {
			expect(nav).toMatch(/href="\{\{ "\/docs\/" \| relative_url \}\}"/);
			expect(nav).toMatch(
				/\{% if page\.url == "\/docs\/" %\} aria-current="page"/,
			);
			expect(nav).toContain(">Docs</a>");
			expect(footer).toMatch(/href="\{\{ "\/docs\/" \| relative_url \}\}"/);
			expect(footer).toContain(">Docs</a>");
			expect(footer).toMatch(
				/href="\{\{ "\/changelog\/" \| relative_url \}\}"/,
			);
			expect(footer).toContain(">Changelog</a>");
		});

		/**
		 * The page urls and paths for which a `{% unless a == "x" or b == "y" %}`
		 * block of the layout renders, so the guard is tested as the layout
		 * writes it instead of by a pattern on its text.
		 */
		const rendersOn = (guard: string, page: { url: string; path: string }) =>
			!guard.split(" or ").some((clause) => {
				const match = clause.trim().match(/^page\.(url|path) == "([^"]*)"$/);
				if (!match)
					throw new Error(`unsupported clause in the layout: ${clause}`);
				return page[match[1] as "url" | "path"] === match[2];
			});

		const PAGE_CASES = {
			home: { url: "/", path: "README.md" },
			notFound: { url: "/404.html", path: "404.md" },
			docs: { url: "/docs/", path: "documentation.md" },
			faq: { url: "/faq/", path: "faq.md" },
			changelog: { url: "/changelog/", path: "releases.md" },
			guide: { url: "/deploy-queue/", path: "deploy-queue.md" },
		};

		const breadcrumb = layout.match(
			/\{% unless ([^%]+?) %\}\s*<script type="application\/ld\+json">\s*(\{\s*"@context": "https:\/\/schema\.org",\s*"@type": "BreadcrumbList"[\s\S]*?)<\/script>\s*\{% endunless %\}/,
		);

		it("emits BreadcrumbList JSON-LD for every page except the home page and the 404 page", () => {
			expect(breadcrumb).not.toBeNull();
			const guard = breadcrumb?.[1] as string;
			expect(rendersOn(guard, PAGE_CASES.home)).toBe(false);
			expect(rendersOn(guard, { url: "/index.html", path: "index.html" })).toBe(
				false,
			);
			expect(rendersOn(guard, PAGE_CASES.notFound)).toBe(false);
			for (const key of ["docs", "faq", "changelog", "guide"] as const) {
				expect(rendersOn(guard, PAGE_CASES[key]), key).toBe(true);
			}
		});

		it("builds the trail Home, Docs, page from site.url, page.url and page.title (Home, Docs on the hub itself)", () => {
			const ld = breadcrumb?.[2] as string;
			expect(ld).toContain('"@type": "BreadcrumbList"');
			expect(ld).toMatch(
				/"position": 1, "name": "Home", "item": \{\{ site\.url \| append: "\/" \| jsonify \}\}/,
			);
			expect(ld).toMatch(
				/"position": 2, "name": "Docs", "item": \{\{ site\.url \| append: "\/docs\/" \| jsonify \}\}/,
			);
			expect(ld).toMatch(
				/\{% unless page\.url == "\/docs\/" %\}[\s\S]*"position": 3, "name": \{\{ page\.title \| jsonify \}\}, "item": \{\{ site\.url \| append: page\.url \| jsonify \}\}[\s\S]*\{% endunless %\}/,
			);
			expect(ld).not.toContain("SoftwareApplication");
		});

		it("renders an All docs link back to the hub on every page except the home, 404 and hub pages, outside the markdown", () => {
			const back = layout.match(
				/\{% unless ([^%]+?) %\}\s*<p class="site-back"><a href="\{\{ "\/docs\/" \| relative_url \}\}">&larr; All docs<\/a><\/p>\s*\{% endunless %\}/,
			);
			expect(back).not.toBeNull();
			const guard = back?.[1] as string;
			for (const key of ["home", "notFound", "docs"] as const) {
				expect(rendersOn(guard, PAGE_CASES[key]), key).toBe(false);
			}
			for (const key of ["faq", "changelog", "guide"] as const) {
				expect(rendersOn(guard, PAGE_CASES[key]), key).toBe(true);
			}
			expect(layout.indexOf("site-back")).toBeLessThan(
				layout.indexOf("{{ content }}"),
			);
		});

		it("adds the SoftwareApplication JSON-LD on the home page only", () => {
			const block = layout.match(
				/\{% if page\.url == "\/"[\s\S]*?<script type="application\/ld\+json">([\s\S]*?)<\/script>[\s\S]*?\{% endif %\}/,
			);
			expect(block).not.toBeNull();
			const ld = block?.[1] as string;
			expect(ld).toContain('"@type": "SoftwareApplication"');
			expect(ld).toContain('"name": "Dokploy Community Edition"');
			expect(ld).toContain('"applicationCategory": "DeveloperApplication"');
			expect(ld).toContain('"operatingSystem": "Linux"');
			expect(ld).toContain("{{ site.description | jsonify }}");
			expect(ld).toContain("{{ site.url | jsonify }}");
			expect(ld).toContain("{{ site.version | jsonify }}");
			expect(ld).toContain('"price": "0"');
			expect(ld).toContain('"priceCurrency": "USD"');
			expect(ld).toContain(
				'"license": "https://www.apache.org/licenses/LICENSE-2.0"',
			);
			expect(ld).toContain(`"sameAs": ["${REPO_URL}"]`);
			expect(ld).toContain('"isBasedOn": "https://github.com/Dokploy/dokploy"');
		});

		it("keeps code blocks scrollable on narrow screens", () => {
			expect(read("_includes/head-custom.html")).toMatch(
				/pre\s*\{\s*overflow-x:\s*auto/,
			);
		});
	});

	describe("pages", () => {
		it.each(MARKDOWN_PAGES)("%s has exactly one H1", (file) => {
			const text = withoutCodeFences(read(file));
			const markdownH1 = text.split("\n").filter((line) => /^# \S/.test(line));
			const htmlH1 = text.match(/<h1[\s>]/gi) ?? [];
			expect(markdownH1.length + htmlH1.length).toBe(1);
		});

		it("has a 404 page at /404.html that stays out of the sitemap", () => {
			expect(fs.existsSync(path.join(REPO_ROOT, "404.md"))).toBe(true);
			const { frontMatter, body } = parseMarkdown("404.md");
			expect(frontMatter.permalink).toBe("/404.html");
			expect(frontMatter.sitemap).toBe(false);
			expect(String(frontMatter.title).length).toBeGreaterThan(5);
			expect(body).toMatch(/^# Page not found$/m);
			for (const link of [
				`${SITE}/`,
				`${SITE}/integrations/`,
				`${SITE}/faq/`,
				`${SITE}/#fresh-install`,
				REPO_URL,
			]) {
				expect(body, link).toContain(`](${link})`);
			}
		});

		it("ships the social preview image as a 1200x630 PNG under 200 KB", () => {
			const { width, height, bytes } = pngSize("assets/og.png");
			expect(width).toBe(1200);
			expect(height).toBe(630);
			expect(bytes).toBeLessThan(200 * 1024);
		});

		describe("descriptions and titles", () => {
			const config = parseYaml(read("_config.yml")) as Record<string, unknown>;
			const pages = [
				"faq.md",
				"integrations.md",
				"404.md",
				...GUIDE_FILES,
				...HUB_PAGE_FILES,
			];

			it.each(pages)("%s has a 70 to 160 character description", (file) => {
				const description = String(frontMatterOf(file).description);
				expect(description.length).toBeGreaterThanOrEqual(70);
				expect(description.length).toBeLessThanOrEqual(160);
			});

			it.each(pages)(
				"%s renders a <title> of at most 60 characters",
				(file) => {
					const title = `${frontMatterOf(file).title} | ${config.title}`;
					expect(title.length).toBeLessThanOrEqual(60);
				},
			);

			it("the home page <title> and description fit too", () => {
				const title = `${config.title} | ${config.tagline}`;
				expect(title.length).toBeLessThanOrEqual(60);
				const description = String(config.description);
				expect(description.length).toBeGreaterThanOrEqual(70);
				expect(description.length).toBeLessThanOrEqual(160);
			});

			it("keeps the five integration names in the integrations description", () => {
				const description = String(
					frontMatterOf("integrations.md").description,
				);
				for (const name of [
					"Uptimely",
					"Snapvisor",
					"DoDomain",
					"Sendly",
					"Notifly",
				]) {
					expect(description).toContain(name);
				}
			});
		});

		describe("links", () => {
			// Pages the site serves (relative links to them are fine); any other
			// relative link must point at a repository file that is on the site.
			const sitePages = new Set([
				"/",
				"/faq/",
				"/integrations/",
				...GUIDE_PAGES.map((page) => page.permalink),
				DOCS_HUB.permalink,
				CHANGELOG_PAGE.permalink,
				"/llms.txt",
				"/robots.txt",
				"/install.sh",
				"/openapi.json",
			]);
			const exclude = ((
				parseYaml(read("_config.yml")) as Record<string, unknown>
			).exclude ?? []) as string[];

			const relativeLinks = (file: string) => {
				const text = withoutCodeFences(read(file));
				const targets = [
					...text.matchAll(/\]\(([^)\s]+)/g),
					...text.matchAll(/href="([^"]+)"/g),
				].map((match) => match[1] as string);
				return targets.filter((target) => !/^(https?:|mailto:|#)/.test(target));
			};

			it.each([
				"README.md",
				"faq.md",
				"integrations.md",
				"404.md",
				...GUIDE_FILES,
				...HUB_PAGE_FILES,
			])("%s has no relative link that would 404 on the site", (file) => {
				for (const link of relativeLinks(file)) {
					const target = (link.split("#")[0] as string).split("?")[0] as string;
					if (sitePages.has(target)) continue;
					const relative = target.replace(/^\.?\//, "");
					const topLevel = relative.split("/")[0] as string;
					expect(
						fs.existsSync(path.join(REPO_ROOT, relative)) &&
							!exclude.includes(topLevel) &&
							!exclude.includes(relative),
						`${file}: ${link} is not a page or file the site serves`,
					).toBe(true);
				}
			});

			it("README links the license through its real file name", () => {
				expect(read("README.md")).toContain(`[Apache 2.0](${LICENSE_URL})`);
				expect(fs.existsSync(path.join(REPO_ROOT, "LICENSE.MD"))).toBe(true);
			});

			it("README general release-notes links point at the latest release, not an old tag", () => {
				const links = [
					...read("README.md").matchAll(
						/\[([^\]]*(?:full|all) release notes[^\]]*)\]\(([^)\s]+)\)/gi,
					),
				];
				expect(links.length).toBeGreaterThan(0);
				for (const link of links) {
					expect(link[2], link[1]).toMatch(
						new RegExp(`^${REPO_URL}/releases(/latest)?$`),
					);
				}
			});
		});
	});

	describe("feature guide pages", () => {
		const readme = read("README.md");
		const faq = read("faq.md");
		const llms = read("llms.txt");
		const exclude = ((parseYaml(read("_config.yml")) as Record<string, unknown>)
			.exclude ?? []) as string[];

		it.each(GUIDE_PAGES)(
			"$file has a title, a description and the $permalink permalink",
			({ file, permalink }) => {
				const { frontMatter } = parseMarkdown(file);
				expect(String(frontMatter.title).length).toBeGreaterThan(10);
				expect(String(frontMatter.description).length).toBeGreaterThanOrEqual(
					70,
				);
				expect(frontMatter.permalink).toBe(permalink);
			},
		);

		it.each(GUIDE_PAGES)(
			"$file is served and listed in the sitemap",
			({ file, permalink }) => {
				expect(exclude).not.toContain(file);
				expect(frontMatterOf(file).sitemap).not.toBe(false);
				expect(permalink).toMatch(/^\/[a-z0-9-]+\/$/);
			},
		);

		it("uses distinct permalinks and titles", () => {
			const all = GUIDE_FILES.map((file) => frontMatterOf(file));
			expect(new Set(all.map((fm) => fm.permalink)).size).toBe(all.length);
			expect(new Set(all.map((fm) => fm.title)).size).toBe(all.length);
		});

		it.each(GUIDE_PAGES)(
			"README links the $file page with an absolute https URL",
			({ permalink }) => {
				expect(readme).toContain(`](${SITE}${permalink})`);
			},
		);

		it.each(GUIDE_PAGES)(
			"faq.md and llms.txt link the $file page",
			({ permalink }) => {
				expect(faq).toContain(`](${SITE}${permalink})`);
				expect(llms).toContain(`](${SITE}${permalink})`);
			},
		);

		it.each(GUIDE_PAGES)(
			"$file links the home page and the FAQ",
			({ file }) => {
				const { body } = parseMarkdown(file);
				expect(body).toContain(`](${SITE}/)`);
				expect(body).toContain(`](${SITE}/faq/)`);
			},
		);

		it.each(GUIDE_PAGES)(
			"$file has exactly one H1 and links another guide",
			({ file, permalink }) => {
				const { body } = parseMarkdown(file);
				const h1s = withoutCodeFences(body)
					.split("\n")
					.filter((line) => line.startsWith("# "));
				expect(h1s).toHaveLength(1);
				const others = GUIDE_PAGES.filter(
					(page) => page.permalink !== permalink,
				);
				expect(
					others.some((page) => body.includes(`](${SITE}${page.permalink})`)),
				).toBe(true);
			},
		);

		it("the MCP guide names every scope the server offers", () => {
			const scopes = read("apps/dokploy/server/mcp/scopes.ts");
			const { body } = parseMarkdown("mcp-server.md");
			const ids = [...scopes.matchAll(/id: "(dokploy:[a-z:]+)"/g)].map(
				(match) => match[1] as string,
			);
			expect(ids.length).toBeGreaterThanOrEqual(8);
			for (const id of ids) expect(body, id).toContain(`\`${id}\``);
		});

		it("the MCP guide states the real endpoint and the token defaults", () => {
			const { body } = parseMarkdown("mcp-server.md");
			expect(body).toContain("/api/mcp");
			const oauth = read("packages/server/src/services/mcp-oauth.ts");
			expect(oauth).toContain("DEFAULT_ACCESS_TOKEN_HOURS = 24 * 30");
			expect(oauth).toContain("DEFAULT_REFRESH_TOKEN_DAYS = 365");
			expect(body).toContain("30 days");
			expect(body).toContain("365 days");
		});

		it("the MCP guide says API keys get every scope and names the redirect rule", () => {
			const { body } = parseMarkdown("mcp-server.md");
			expect(read("apps/dokploy/server/mcp/handler.ts")).toContain(
				"scopes: new Set<string>(DOKPLOY_MCP_SCOPE_IDS)",
			);
			expect(body).toContain("An API-key connection is not scoped");
			expect(read("packages/server/src/services/mcp-oauth.ts")).toContain(
				"export const isAllowedRedirectUri",
			);
			expect(body).toContain("loopback");
			expect(body).not.toContain("Cursor");
			expect(read("README.md")).not.toContain("Claude Code, Cursor");
		});

		it("the build policy guide states the required-checks and admin-only rules", () => {
			const { body } = parseMarkdown("build-policy.md");
			const router = read("apps/dokploy/server/api/routers/build-policy.ts");
			expect(router).toMatch(/rollbackToDigest: adminProcedure/);
			expect(router).toMatch(/allowLocalBuildOnce: adminProcedure/);
			expect(body).toContain(
				"only take effect while Enforce Remote Builds is on",
			);
			expect(body).toContain("GitHub App provider");
			expect(body).toContain("`dokploy:admin`");
			expect(body).toContain("[deploy skip]");
			expect(body).toContain("[no deploy]");
		});

		it("the build policy guide matches the settings defaults", () => {
			const { body } = parseMarkdown("build-policy.md");
			const schema = read("packages/server/src/db/schema/build-policy.ts");
			expect(schema).toContain(".default(5)");
			expect(schema).toContain(".min(1).max(720)");
			expect(body).toContain("1 to 720, default 5");
		});

		it("the deploy queue guide names procedures the routers define", () => {
			const { body } = parseMarkdown("deploy-queue.md");
			const deployment = read("apps/dokploy/server/api/routers/deployment.ts");
			for (const name of ["prioritizeQueued", "removeQueued", "queueList"]) {
				expect(deployment, name).toContain(`${name}:`);
				expect(body, name).toContain(name);
			}
			expect(read("apps/dokploy/server/api/routers/application.ts")).toContain(
				"keepOldest",
			);
			expect(body).toContain("keepOldest");
		});

		it("the rolling replace guide matches the card defaults and the doc", () => {
			const { body } = parseMarkdown("compose-rolling-replace.md");
			const doc = read("docs/compose-rolling-replace.md");
			expect(doc).toContain("(10 to 900 s, default 120)");
			expect(doc).toContain("(0 to 120 s, default 5)");
			expect(body).toContain("10 to 900 seconds, default 120");
			expect(body).toContain("0 to 120 seconds, default 5");
		});

		it("the API guide matches the key form, the header and the limits the routes enforce", () => {
			const { body } = parseMarkdown("api.md");
			expect(read("packages/server/src/lib/auth.ts")).toContain('"x-api-key"');
			expect(body).toContain("`x-api-key`");
			const form = read(
				"apps/dokploy/components/dashboard/settings/api/add-api-key.tsx",
			);
			expect(form).toContain("Generate New Key");
			expect(body).toContain("**Generate New Key**");
			for (const label of ["Never", "1 day", "7 days", "30 days", "90 days"]) {
				expect(form, label).toContain(`label: "${label}"`);
				expect(body, label).toContain(label);
			}
			expect(
				read(
					"apps/dokploy/components/dashboard/settings/api/show-api-keys.tsx",
				),
			).toContain("API/CLI Keys");
			expect(body).toContain("**API/CLI Keys**");
			const rateLimit = read("apps/dokploy/server/api/api-key-rate-limit.ts");
			expect(rateLimit).toContain('"Retry-After"');
			expect(rateLimit).toContain('API_KEY_RATE_LIMITED_CODE = "RATE_LIMITED"');
			expect(body).toContain("Retry-After");
			const constants = read("packages/server/src/constants/index.ts");
			expect(constants).toContain("10 * 1024 * 1024");
			expect(constants).toContain("1024 * 1024 * 1024");
			expect(body).toContain("10 MB");
			expect(body).toContain("1 GB");
			// The form sends rateLimitEnabled false until the switch is on, and a
			// key created through the API without the field uses the plugin default.
			expect(form).toContain("rateLimitEnabled: false");
			expect(body).toContain("the form leaves it off");
			expect(body).not.toContain("off by default on a self-hosted instance");
			// A key acts as its member, so an admin key can do what an admin can.
			expect(body).toContain("a key from an owner or admin can do everything");
		});

		it("the webhooks guide states the 25 MB limit, the URL shapes and the provider checks", () => {
			const { body } = parseMarkdown("webhooks.md");
			for (const route of [
				"apps/dokploy/pages/api/deploy/[refreshToken].ts",
				"apps/dokploy/pages/api/deploy/compose/[refreshToken].ts",
				"apps/dokploy/pages/api/deploy/github.ts",
			]) {
				expect(read(route), route).toContain('sizeLimit: "25mb"');
			}
			expect(read("apps/dokploy/pages/api/deploy/gitlab.ts")).not.toContain(
				"sizeLimit",
			);
			expect(body).toContain("25 MB");
			expect(body).toContain("/api/deploy/<refreshToken>");
			expect(body).toContain("/api/deploy/compose/<refreshToken>");
			expect(body).toContain("/api/deploy/github");
			expect(body).toContain("/api/deploy/gitlab");
			expect(read("apps/dokploy/pages/api/deploy/github.ts")).toContain(
				"x-hub-signature-256",
			);
			expect(body).toContain("x-hub-signature-256");
			expect(read("apps/dokploy/pages/api/deploy/gitlab.ts")).toContain(
				"x-gitlab-token",
			);
			expect(body).toContain("x-gitlab-token");
			expect(read("packages/server/src/utils/providers/gitlab.ts")).toContain(
				"access_level >= 30",
			);
			expect(body).toContain("Developer role (access level 30)");
			expect(body).toContain("Branch Not Match");
			expect(body).toContain("Watch Paths Not Match");
			// Official Dokploy accepts 25 MB since v0.31.0: the page must say so.
			expect(body).toContain("v0.30.10");
			expect(body).toContain("in v0.31.0");
			expect(body).not.toContain("Upstream Dokploy stopped at 1 MB");
			// A plain POST skips the Autodeploy check only for services without a
			// Git source; a Git source still compares the branch.
			const compose = read(
				"apps/dokploy/pages/api/deploy/compose/[refreshToken].ts",
			);
			expect(compose).toContain(
				"const fromGitProvider = isGitProviderWebhook(",
			);
			expect(compose).toContain('"git"');
			expect(compose).toContain(
				'res.status(301).json({ message: "Branch Not Match" })',
			);
			expect(body).toContain("Raw or GitHub Actions");
			expect(body).toContain("Git source still compares the branch");
			// The GitHub App endpoint deploys Compose services as well.
			expect(read("apps/dokploy/pages/api/deploy/github.ts")).toContain(
				"db.query.compose.findMany",
			);
			expect(body).toContain("every application and Compose service");
		});

		it("the Tailscale guide matches the install script, the domain form and the wildcard note", () => {
			const { body } = parseMarkdown("tailscale.md");
			expect(read("install.sh")).toContain("ADVERTISE_ADDR");
			expect(body).toContain("ADVERTISE_ADDR");
			const domainForm = read(
				"apps/dokploy/components/dashboard/application/domains/handle-domain.tsx",
			);
			expect(domainForm).toContain("Custom Certificate Resolver");
			expect(body).toContain("Custom Certificate Resolver");
			expect(
				read("apps/dokploy/components/dashboard/settings/wildcard-domain.tsx"),
			).toContain("is not configured automatically");
			expect(body).toContain("is not configured automatically");
			expect(
				read(
					"apps/dokploy/components/dashboard/settings/git/github-deployments-connection.tsx",
				),
			).toContain("Tailscale");
			expect(body).toContain("Deploy from GitHub Deployments");
			// ADVERTISE_ADDR is only the Swarm address: the ports are published on
			// every interface, which the page must warn about.
			const install = read("install.sh");
			expect(install).toContain(
				"--publish published=3000,target=3000,mode=host",
			);
			expect(install).toContain("-p 80:80/tcp");
			expect(install).toContain("-p 443:443/tcp");
			expect(install).toContain("-e ADVERTISE_ADDR=$advertise_addr");
			expect(body).toContain(
				"only sets the address that Docker Swarm advertises",
			);
			expect(body).toContain("on every network interface of the host");
			expect(body).toContain("Dokploy does not close ports 80 and 443 for you");
		});

		it("the Cloudflare Tunnel guide matches the connector, route and DNS record the code creates", () => {
			const { body } = parseMarkdown("cloudflare-tunnel.md");
			const runtime = read(
				"packages/server/src/services/cloudflare-runtime.ts",
			);
			expect(runtime).toContain(
				'CLOUDFLARED_IMAGE = "cloudflare/cloudflared:latest"',
			);
			expect(runtime).toContain("dokploy-cloudflared-");
			expect(body).toContain("cloudflare/cloudflared:latest");
			expect(body).toContain("dokploy-cloudflared-<tunnel-id>");
			expect(
				read("packages/server/src/services/cloudflare-provisioning.ts"),
			).toContain('INTERNAL_TRAEFIK_SERVICE = "http://dokploy-traefik:80"');
			expect(body).toContain("http://dokploy-traefik:80");
			const provider = read(
				"packages/server/src/utils/providers/cloudflare.ts",
			);
			expect(provider).toContain('DOKPLOY_DNS_COMMENT = "Managed by Dokploy"');
			expect(provider).toContain("cfargotunnel.com");
			expect(body).toContain("cfargotunnel.com");
			expect(body).toContain("Managed by Dokploy");
			expect(
				read(
					"apps/dokploy/components/dashboard/application/domains/handle-domain.tsx",
				),
			).toContain("Publish via Cloudflare Tunnel");
			expect(body).toContain("**Publish via Cloudflare Tunnel**");
			expect(read("apps/dokploy/components/layouts/side.tsx")).toContain(
				"Cloudflare Tunnel & Access",
			);
			expect(body).toContain("**Settings, Cloudflare Tunnel & Access**");
			// The connection test only verifies the token and lists the tunnels.
			const cloudflareService = read(
				"packages/server/src/services/cloudflare.ts",
			);
			expect(cloudflareService).toContain("await verifyToken(input.apiToken);");
			expect(cloudflareService).toContain("await listTunnels(");
			expect(body).toContain(
				"the connection test itself only verifies the token and lists the tunnels",
			);
			// Only deleting and changing the account are blocked while published.
			const router = read("apps/dokploy/server/api/routers/cloudflare.ts");
			expect(router).toContain("Cannot delete this Cloudflare integration");
			expect(router).toContain("Cannot change the Cloudflare account while");
			expect(body).toContain(
				"or change its Account ID, while domains are published",
			);
			expect(body).not.toContain("You cannot edit or delete one");
			// Protection by default applies on interactive create, members only
			// are forced, and Traefik keeps its router (no HTTP redirect) so
			// Access does not cover a direct hit on the origin ports.
			const domainRouter = read("apps/dokploy/server/api/routers/domain.ts");
			expect(domainRouter).toContain(
				"integration.requireProtectedDomains && !isAdmin",
			);
			expect(domainRouter).toContain("deliberately bypasses auto-protect");
			expect(body).toContain("forces this for members only");
			expect(body).toContain("nor domains that Dokploy creates for you");
			expect(read("packages/server/src/utils/traefik/domain.ts")).toContain(
				"!domain.publishToCloudflare",
			);
			expect(body).toContain(
				"Access protects the Cloudflare hostname, not the server",
			);
			expect(body).toContain("Dokploy does not close them either");
			expect(body).toContain(
				"Official Dokploy, up to v0.31.11, does not have this feature",
			);
		});

		it("the backups guide matches the backup forms, the default concurrency and the restore commands", () => {
			const { body } = parseMarkdown("backups.md");
			expect(
				read("packages/server/src/utils/backups/concurrency.ts"),
			).toContain("DEFAULT_BACKUP_CONCURRENCY = 4");
			expect(body).toContain("`DOKPLOY_BACKUP_CONCURRENCY`");
			const restore = read("packages/server/src/utils/restore/utils.ts");
			expect(restore).toContain("--clean --if-exists");
			expect(restore).toContain("mongorestore");
			expect(body).toContain("`pg_restore --clean --if-exists`");
			expect(body).toContain("`mongorestore --drop`");
			expect(
				read(
					"apps/dokploy/components/dashboard/application/volume-backups/handle-volume-backups.tsx",
				),
			).toContain("Turn Off Container During Backup");
			expect(body).toContain("**Turn Off Container During Backup**");
			expect(
				read(
					"apps/dokploy/components/dashboard/backups/backup-browser-dialog.tsx",
				),
			).toContain("Browse backups in the bucket");
			expect(body).toContain("**Browse backups in the bucket**");
			expect(body).toContain("It does not test a restore");
			// A volume restore deletes an existing unused volume and refuses any
			// container, stopped ones included.
			const volumeRestore = read(
				"packages/server/src/utils/volume-backups/restore.ts",
			);
			expect(volumeRestore).toContain("docker volume rm ${volumeName} --force");
			expect(volumeRestore).toContain('docker ps -a --filter "volume=');
			expect(body).toContain(
				"Dokploy deletes that volume and restores into a fresh one",
			);
			expect(body).toContain("stopped containers included");
			// Dump policies cover five database kinds; the rest get volumes only.
			const policy = read("packages/server/src/services/backup-policy.ts");
			expect(policy).toContain("export const DUMP_SERVICE_TYPES = [");
			expect(policy).toContain("compose is covered via volumes only");
			expect(body).toContain(
				"have no dump, so a policy covers them with volume backups",
			);
		});

		it("the comparison guide matches the README base version, the licence files and the error reporting opt-out", () => {
			const { body } = parseMarkdown("dokploy-vs-community.md");
			expect(body).toContain("`DOKPLOY_DISABLE_SENTRY=true`");
			expect(read("README.md")).toContain("DOKPLOY_DISABLE_SENTRY=true");
			expect(body).toContain("LICENSE_PROPRIETARY.md");
			expect(read("LICENSE_PROPRIETARY.md")).toContain(
				"valid commercial agreement from Dokploy",
			);
			expect(read("LICENSE.MD")).toContain('"/proprietary" directory');
			expect(read("README.md")).toContain("Same as upstream");
			expect(body).toContain("Apache 2.0");
			expect(body).toContain(`](${SITE}/#switching-from-official-dokploy)`);
			expect(body).toContain(
				`](${SITE}/faq/#can-i-go-back-to-official-dokploy-after-switching)`,
			);
			// Version-qualified claims about official Dokploy: it is ahead of the
			// fork, has the 25 MB webhook limit (v0.31.0) and backup encryption
			// (v0.31.8), and a fork database skips its newer migrations.
			expect(body).toContain("v0.31.11");
			expect(body).toContain("in v0.31.0");
			expect(body).toContain("in v0.31.8");
			expect(body).not.toContain("webhook) limit of 25 MB");
			expect(body).not.toMatch(
				/encryption at rest with rclone crypt, and SFTP/,
			);
			expect(body).toContain("timestamp order");
			const journal = JSON.parse(
				read("apps/dokploy/drizzle/meta/_journal.json"),
			) as { entries: { when: number }[] };
			// The newest official migration of v0.31.5 to v0.31.11 (0213) is
			// older than the fork's newest one, which is why going back to a
			// newer release is unsafe.
			const OFFICIAL_V03111_LAST_MIGRATION_WHEN = 1796399572168;
			expect(
				Math.max(...journal.entries.map((entry) => entry.when)),
			).toBeGreaterThan(OFFICIAL_V03111_LAST_MIGRATION_WHEN);
		});
	});

	describe("docs hub", () => {
		const { frontMatter, body } = parseMarkdown(DOCS_HUB.file);
		const config = parseYaml(read("_config.yml")) as Record<string, unknown>;
		const exclude = (config.exclude ?? []) as string[];
		const links = [...body.matchAll(/\]\(([^)\s]+)\)/g)].map(
			(match) => match[1] as string,
		);

		it("is a root file named documentation.md, not docs.md or anything under the excluded docs/ directory", () => {
			expect(DOCS_HUB.file).toBe("documentation.md");
			expect(fs.existsSync(path.join(REPO_ROOT, "docs.md"))).toBe(false);
			expect(exclude).toContain("docs");
			expect(exclude).not.toContain(DOCS_HUB.file);
		});

		it("has the /docs/ permalink, a short title and a description with the key terms", () => {
			expect(frontMatter.permalink).toBe(DOCS_HUB.permalink);
			expect(String(frontMatter.title).length).toBeGreaterThan(10);
			const description = String(frontMatter.description);
			expect(description).toContain("Dokploy");
			expect(description).toMatch(/documentation/i);
			expect(description).toMatch(/self-hosted/i);
		});

		it("groups the pages under Getting started, Deploying, Networking and domains, Operations, Integrations and Reference", () => {
			const headings = body
				.split("\n")
				.filter((line) => line.startsWith("## "))
				.map((line) => line.slice(3).trim());
			expect(headings).toEqual([
				"Getting started",
				"Deploying",
				"Networking and domains",
				"Operations",
				"Integrations",
				"Reference",
			]);
		});

		it("links every guide page plus the FAQ, integrations and changelog (a new page cannot be forgotten)", () => {
			const permalinks = [
				...GUIDE_PAGES.map((page) => page.permalink),
				"/faq/",
				"/integrations/",
				CHANGELOG_PAGE.permalink,
			];
			for (const permalink of permalinks) {
				expect(links, permalink).toContain(`${SITE}${permalink}`);
			}
		});

		it("links the install and switch sections the README really has", () => {
			const readme = read("README.md");
			expect(readme).toMatch(/^## Fresh install\s*$/m);
			expect(readme).toMatch(/^## Switching from official Dokploy\s*$/m);
			expect(links).toContain(`${SITE}/#fresh-install`);
			expect(links).toContain(`${SITE}/#switching-from-official-dokploy`);
		});

		it("links llms.txt, the OpenAPI file the site serves and the GitHub releases", () => {
			expect(links).toContain(`${SITE}/llms.txt`);
			expect(links).toContain(`${SITE}/openapi.json`);
			expect(fs.existsSync(path.join(REPO_ROOT, "openapi.json"))).toBe(true);
			expect(exclude).not.toContain("openapi.json");
			expect(links).toContain(`${REPO_URL}/releases`);
		});

		it("uses absolute https links only and points every site link at a real page or file", () => {
			const served = new Set([
				"/",
				"/faq/",
				"/integrations/",
				...GUIDE_PAGES.map((page) => page.permalink),
				CHANGELOG_PAGE.permalink,
				"/llms.txt",
				"/openapi.json",
			]);
			for (const link of links) {
				expect(link, link).toMatch(/^https:\/\//);
				if (!link.startsWith(SITE)) continue;
				const target = link.slice(SITE.length).split("#")[0] as string;
				expect(served.has(target), link).toBe(true);
			}
		});

		it("gives every linked page a summary of its own", () => {
			// Each list item is `- [Name](url): summary`, one or two sentences.
			const items = body.split("\n").filter((line) => line.startsWith("- ["));
			expect(items.length).toBeGreaterThanOrEqual(links.length - 2);
			for (const item of items) {
				expect(item, item).toMatch(/^- \[[^\]]+\]\([^)\s]+\): \S/);
				expect(item.length, item).toBeGreaterThan(60);
			}
		});

		it("is listed in the sitemap", () => {
			expect(frontMatter.sitemap).not.toBe(false);
		});
	});

	describe("changelog page", () => {
		const source = read("CHANGELOG.md");
		const page = read(CHANGELOG_PAGE.file).replace(/\r\n/g, "\n");
		const sample = [
			"# Changelog",
			"",
			"Intro with a [link](https://example.com).",
			"",
			"### New in v1.2.3-community.4",
			"",
			"- Use `${{vault.<name>.<env>:KEY}}`, ${{project.X}}, {% raw %} and <name> here, but `<keep>` and `plain` stay.",
			"",
			"### New in v1.2.3-community.3",
			"",
			"- Older.",
			"",
			"### New in v1.2.3-community.2",
			"",
			"- Oldest.",
			"",
		].join("\n");

		it("has a page file name that is not the same file as CHANGELOG.md on a case-insensitive checkout", () => {
			// changelog.md and CHANGELOG.md cannot both be checked out on Windows or
			// macOS, and generating one overwrites the other there.
			const names = fs.readdirSync(REPO_ROOT).map((name) => name.toLowerCase());
			expect(names.filter((name) => name === "changelog.md")).toHaveLength(1);
			expect(CHANGELOG_PAGE.file.toLowerCase()).not.toBe("changelog.md");
		});

		it("CHANGELOG.md has one H1 and its release headings name a version", () => {
			const lines = withoutCodeFences(source).split("\n");
			expect(lines.filter((line) => /^# \S/.test(line))).toHaveLength(1);
			expect(lines[0]).toMatch(/^# \S/);
			const firstRelease = lines.find((line) => line.startsWith("### "));
			expect(firstRelease).toMatch(
				/^### New in v\d+\.\d+\.\d+-community\.\d+$/,
			);
		});

		it("releases.md is the committed output of the generator for CHANGELOG.md", () => {
			// A release bump prepends to CHANGELOG.md; the page must follow.
			const upToDate = page === generateChangelogPage(source);
			expect(
				upToDate,
				`releases.md does not match CHANGELOG.md. Run \`${GENERATE_COMMAND}\` and commit releases.md.`,
			).toBe(true);
		});

		it("shows the newest release notes on the page, not only a link", () => {
			const newest = source
				.replace(/\r\n/g, "\n")
				.match(/^### New in (v\d+\.\d+\.\d+-community\.\d+)$/m)?.[1] as string;
			expect(newest).toBeDefined();
			expect(page).toContain(`\n## New in ${newest}\n`);
			expect(page).toContain(`Latest version: **${newest}**`);
			// real notes, not a stub: the newest release carries its own bullet list
			const section = page.split(`## New in ${newest}\n`)[1] as string;
			expect(section.split("\n## ")[0]?.length).toBeGreaterThan(300);
			expect(page.length).toBeGreaterThan(20_000);
		});

		it("has no Liquid delimiters, so Jekyll cannot execute or drop any of it", () => {
			expect(page).not.toMatch(/\{\{|\{%|\{#/);
			// ... while CHANGELOG.md itself does document them, which is why the
			// site cannot include it as it is.
			expect(source).toMatch(/\{\{/);
		});

		it("has exactly one H1 and demotes nothing below the release headings", () => {
			const lines = withoutCodeFences(page).split("\n");
			expect(lines.filter((line) => /^# \S/.test(line))).toHaveLength(1);
			expect(lines.filter((line) => /^### New in /.test(line))).toHaveLength(0);
			expect(lines.filter((line) => /^## New in /.test(line)).length).toBe(
				MAX_RELEASES,
			);
		});

		it("has the /changelog/ permalink, is in the sitemap and keeps CHANGELOG.md off the site", () => {
			const { frontMatter } = parseMarkdown(CHANGELOG_PAGE.file);
			expect(frontMatter.permalink).toBe(CHANGELOG_PAGE.permalink);
			expect(frontMatter.sitemap).not.toBe(false);
			const description = String(frontMatter.description);
			expect(description).toContain("Dokploy Community Edition");
			expect(description).toMatch(/changelog/i);
			expect(description).toMatch(/release notes/i);
			expect(description).toMatch(/versions?/i);
			expect(description).toMatch(/latest version/i);
			const exclude = ((
				parseYaml(read("_config.yml")) as Record<string, unknown>
			).exclude ?? []) as string[];
			expect(exclude).toContain("CHANGELOG.md");
			expect(exclude).not.toContain(CHANGELOG_PAGE.file);
		});

		it("escapes Liquid delimiters in prose and code spans and tag-like words", () => {
			const out = generateChangelogPage(sample);
			expect(out).not.toMatch(/\{\{|\{%|\{#/);
			expect(out).toContain(
				"<code>$&#123;{vault.&lt;name&gt;.&lt;env&gt;:KEY}}</code>",
			);
			expect(out).toContain("$&#123;{project.X}}");
			expect(out).toContain("&#123;% raw %}");
			expect(out).toContain("&lt;name> here");
			expect(out).toContain("`<keep>` and `plain` stay");
		});

		it("promotes release headings to H2 under a single H1 and names the latest version", () => {
			const out = generateChangelogPage(sample);
			const lines = out.split("\n");
			expect(lines.filter((line) => /^# \S/.test(line))).toHaveLength(1);
			expect(lines).toContain("## New in v1.2.3-community.4");
			expect(lines.some((line) => line.startsWith("### "))).toBe(false);
			expect(out).toContain("Latest version: **v1.2.3-community.4**");
			expect(out).toContain("Intro with a [link](https://example.com).");
		});

		it("keeps only the newest releases and points to the rest on GitHub", () => {
			const out = generateChangelogPage(sample, { maxReleases: 2 });
			expect(out).toContain("## New in v1.2.3-community.3");
			expect(out).not.toContain("v1.2.3-community.2");
			expect(out).toContain("## Older releases");
			expect(out).toContain(`${REPO_URL}/blob/canary/CHANGELOG.md`);
			expect(generateChangelogPage(sample, { maxReleases: 3 })).not.toContain(
				"## Older releases",
			);
		});

		it("skips an Unreleased section and accepts CRLF input", () => {
			const withUnreleased = sample.replace(
				"### New in v1.2.3-community.4",
				"### Unreleased\n\n### New in v1.2.3-community.4",
			);
			expect(generateChangelogPage(withUnreleased)).toBe(
				generateChangelogPage(sample),
			);
			expect(generateChangelogPage(sample.replace(/\n/g, "\r\n"))).toBe(
				generateChangelogPage(sample),
			);
		});

		it("refuses a Liquid delimiter it cannot escape (inside a fenced code block)", () => {
			const fenced = sample.replace("- Older.", "```\n${{vault.x:KEY}}\n```");
			expect(() => generateChangelogPage(fenced, { maxReleases: 5 })).toThrow(
				/fenced code block/,
			);
		});
	});

	describe("IndexNow key file", () => {
		it("is a single root file named after a 32-character hex key", () => {
			expect(indexNowKeyFiles()).toHaveLength(1);
		});

		it("contains exactly its own basename and nothing else", () => {
			const [file] = indexNowKeyFiles() as [string];
			const key = path.basename(file, ".txt");
			expect(read(file)).toBe(key);
		});
	});
});

describe.skipIf(!process.env.SITE_LIVE_TESTS)(
	"pages site: live (https://dokploy-community.devino.ca)",
	{ timeout: 60_000 },
	() => {
		const get = async (pathname: string) => {
			const response = await fetch(`${SITE}${pathname}`, {
				headers: { "user-agent": "dokploy-community-site-test" },
			});
			return {
				status: response.status,
				text: await response.text(),
				robotsHeader: response.headers.get("x-robots-tag") ?? "",
				contentType: response.headers.get("content-type") ?? "",
			};
		};

		const PAGES = [
			"/",
			"/faq/",
			"/integrations/",
			...GUIDE_PAGES.map((page) => page.permalink),
			DOCS_HUB.permalink,
			CHANGELOG_PAGE.permalink,
		];

		/** The same-site hrefs of a page, resolved against the page URL. */
		const sameSiteLinks = (html: string, pathname: string) =>
			[...html.matchAll(/<a\s[^>]*href="([^"]+)"/gi)]
				.map((match) => new URL(match[1] as string, `${SITE}${pathname}`))
				.filter((url) => url.origin === SITE);

		const idsOf = (html: string) =>
			new Set(
				[...html.matchAll(/\s(?:id|name)="([^"]+)"/g)].map(
					(match) => match[1] as string,
				),
			);

		it("/ answers 200 with an https canonical", async () => {
			const { status, text } = await get("/");
			expect(status).toBe(200);
			expect(text).toMatch(
				/<link rel="canonical" href="https:\/\/dokploy-community\.devino\.ca\/"\s*\/?>/,
			);
		});

		it("/sitemap.xml answers 200 and lists the integrations and FAQ pages", async () => {
			const { status, text } = await get("/sitemap.xml");
			expect(status).toBe(200);
			expect(text).toContain(`<loc>${SITE}/integrations/</loc>`);
			expect(text).toContain(`<loc>${SITE}/faq/</loc>`);
		});

		it("/llms.txt answers 200 and starts with an H1", async () => {
			const { status, text } = await get("/llms.txt");
			expect(status).toBe(200);
			expect(text.startsWith("# ")).toBe(true);
		});

		it("/faq/ answers 200 with a parseable FAQPage JSON-LD", async () => {
			const { status, text } = await get("/faq/");
			expect(status).toBe(200);
			const faqPage = extractFaqPage(text);
			expect(faqPage).toBeDefined();
			expect(faqPage?.mainEntity.length).toBeGreaterThanOrEqual(8);
		});

		it("/faq/ is not blocked from indexing by an x-robots-tag header", async () => {
			const { status, robotsHeader } = await get("/faq/");
			expect(status).toBe(200);
			expect(robotsHeader).not.toMatch(/noindex/i);
		});

		it("/faq/ HTML has no noindex robots meta tag", async () => {
			const { text } = await get("/faq/");
			expect(text).not.toMatch(
				/<meta[^>]+name="robots"[^>]+content="[^"]*noindex/i,
			);
		});

		// The next two assertions compare the live site with this checkout, so
		// they pass only after the change is merged to canary and Pages has
		// rebuilt. Before that they may fail, which is expected.
		it("/faq/ JSON-LD has the MCP question (post-deploy)", async () => {
			const { text } = await get("/faq/");
			const names = (extractFaqPage(text)?.mainEntity ?? []).map(
				(question) => question.name,
			);
			expect(names).toContain(
				"How do I connect Claude Code to Dokploy with MCP?",
			);
		});

		it("/llms.txt names the package.json version (post-deploy)", async () => {
			const { status, text } = await get("/llms.txt");
			expect(status).toBe(200);
			expect(text).toContain(packageVersion);
		});

		it("/integrations/ answers 200", async () => {
			const { status, text } = await get("/integrations/");
			expect(status).toBe(200);
			expect(text).toContain("Uptimely");
		});

		it("/robots.txt answers 200 and declares the sitemap", async () => {
			const { status, text } = await get("/robots.txt");
			expect(status).toBe(200);
			expect(text).toMatch(
				/^Sitemap: https:\/\/dokploy-community\.devino\.ca\/sitemap\.xml\s*$/m,
			);
		});

		it.each(PAGES)("%s has exactly one <h1 (post-deploy)", async (pathname) => {
			const { text } = await get(pathname);
			expect(text.match(/<h1[\s>]/gi) ?? []).toHaveLength(1);
		});

		it("every same-site link on /, /faq/ and /integrations/ answers 200 and every #fragment exists (post-deploy)", async () => {
			const pages = new Map<string, string>();
			const page = async (pathname: string) => {
				if (!pages.has(pathname))
					pages.set(pathname, (await get(pathname)).text);
				return pages.get(pathname) as string;
			};
			const failures: string[] = [];
			const checked = new Set<string>();
			for (const pathname of PAGES) {
				const html = await page(pathname);
				for (const url of sameSiteLinks(html, pathname)) {
					const key = url.pathname + url.search;
					const label = `${pathname} -> ${url.pathname}${url.hash}`;
					if (!checked.has(key)) {
						checked.add(key);
						const { status } = await get(key);
						if (status !== 200) failures.push(`${label} answered ${status}`);
					}
					if (url.hash.length > 1 && url.pathname.endsWith("/")) {
						const ids = idsOf(await page(url.pathname));
						if (!ids.has(decodeURIComponent(url.hash.slice(1)))) {
							failures.push(`${label} has no matching id`);
						}
					}
				}
			}
			expect(failures).toEqual([]);
		});

		it.each(PAGES)(
			"%s has an og:image that answers 200 as image/png (post-deploy)",
			async (pathname) => {
				const { text } = await get(pathname);
				const image = text.match(
					/<meta property="og:image" content="([^"]+)"/,
				)?.[1];
				expect(image).toBeDefined();
				expect(text).toMatch(
					/<meta name="twitter:card" content="summary_large_image"/,
				);
				const response = await fetch(image as string);
				expect(response.status).toBe(200);
				expect(response.headers.get("content-type")).toMatch(/^image\/png/);
			},
		);

		it("a missing page answers 404 with the custom Page not found body (post-deploy)", async () => {
			const { status, text } = await get("/this-page-does-not-exist/");
			expect(status).toBe(404);
			expect(text).toContain("Page not found");
			// GitHub's own default 404 page also says "Page not found" in its title
			expect(text).toContain('aria-label="Site"');
			expect(text).toContain("Dokploy Community Edition");
		});

		it("/sitemap.xml lists exactly the home, FAQ, integrations, guide, docs hub and changelog pages", async () => {
			const { text } = await get("/sitemap.xml");
			const locations = [...text.matchAll(/<loc>([^<]+)<\/loc>/g)]
				.map((match) => match[1])
				.sort();
			expect(locations).toEqual(
				[
					`${SITE}/`,
					`${SITE}/faq/`,
					`${SITE}/integrations/`,
					...GUIDE_PAGES.map((page) => `${SITE}${page.permalink}`),
					`${SITE}${DOCS_HUB.permalink}`,
					`${SITE}${CHANGELOG_PAGE.permalink}`,
				].sort(),
			);
		});

		it("/ has SoftwareApplication JSON-LD with the package version (post-deploy)", async () => {
			const { text } = await get("/");
			const software = [...text.matchAll(JSON_LD_RE)]
				.map(
					(match) => JSON.parse(match[1] as string) as Record<string, unknown>,
				)
				.find((data) => data["@type"] === "SoftwareApplication");
			expect(software).toBeDefined();
			expect(software?.applicationCategory).toBe("DeveloperApplication");
			expect(software?.softwareVersion).toBe(packageVersion);
			expect(software?.isBasedOn).toBe("https://github.com/Dokploy/dokploy");
		});

		it("/faq/ JSON-LD has the move-a-service question (post-deploy)", async () => {
			const { text } = await get("/faq/");
			const names = (extractFaqPage(text)?.mainEntity ?? []).map(
				(question) => question.name,
			);
			expect(names).toContain(
				"How do I move a Dokploy service to another server?",
			);
		});

		const breadcrumbOf = (html: string) =>
			[...html.matchAll(JSON_LD_RE)]
				.map(
					(match) => JSON.parse(match[1] as string) as Record<string, unknown>,
				)
				.find((data) => data["@type"] === "BreadcrumbList") as
				| {
						itemListElement: { position: number; name: string; item: string }[];
				  }
				| undefined;

		it("/docs/ answers 200 and links every guide page, the FAQ, integrations and the changelog (post-deploy)", async () => {
			const { status, text } = await get(DOCS_HUB.permalink);
			expect(status).toBe(200);
			const hrefs = sameSiteLinks(text, DOCS_HUB.permalink).map(
				(url) => url.pathname,
			);
			for (const permalink of [
				...GUIDE_PAGES.map((page) => page.permalink),
				"/faq/",
				"/integrations/",
				CHANGELOG_PAGE.permalink,
			]) {
				expect(hrefs, permalink).toContain(permalink);
			}
		});

		it("/changelog/ shows the newest release notes and does not publish CHANGELOG.md (post-deploy)", async () => {
			const { status, text } = await get(CHANGELOG_PAGE.permalink);
			expect(status).toBe(200);
			expect(text).toContain(`New in ${packageVersion}`);
			expect(text).toContain(
				`Latest version: <strong>${packageVersion}</strong>`,
			);
			expect((await get("/CHANGELOG.md")).status).toBe(404);
		});

		it.each(PAGES)(
			"%s leaks no Liquid delimiter into its HTML (post-deploy)",
			async (pathname) => {
				const { text } = await get(pathname);
				// the layout and pages are rendered by Jekyll, so none may survive
				expect(text).not.toMatch(/\{%|\{\{/);
			},
		);

		it("every page but the home page has a BreadcrumbList Home > Docs > page, and the home page has none (post-deploy)", async () => {
			expect(breadcrumbOf((await get("/")).text)).toBeUndefined();
			for (const pathname of PAGES.filter((p) => p !== "/")) {
				const crumbs = breadcrumbOf((await get(pathname)).text);
				expect(crumbs, pathname).toBeDefined();
				const items = crumbs?.itemListElement ?? [];
				expect(items.map((item) => item.item)).toEqual(
					pathname === DOCS_HUB.permalink
						? [`${SITE}/`, `${SITE}/docs/`]
						: [`${SITE}/`, `${SITE}/docs/`, `${SITE}${pathname}`],
				);
				expect(items.map((item) => item.position)).toEqual(
					items.map((_, index) => index + 1),
				);
				expect(items[0]?.name).toBe("Home");
				expect(items[1]?.name).toBe("Docs");
				if (items[2]) expect(items[2].name.length).toBeGreaterThan(5);
			}
		});

		it("serves the IndexNow key file with its own key", async () => {
			const [file] = indexNowKeyFiles() as [string];
			const { status, text } = await get(`/${file}`);
			expect(status).toBe(200);
			expect(text.trim()).toBe(path.basename(file, ".txt"));
		});
	},
);
