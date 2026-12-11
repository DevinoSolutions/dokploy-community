#!/usr/bin/env node
// Generates releases.md, the /changelog/ page of the public site, from
// CHANGELOG.md. (The file is not called changelog.md: on Windows and macOS that
// name is the same file as CHANGELOG.md, so the two could not be checked out.)
//
//   node scripts/generate-changelog-page.mjs            write releases.md
//   node scripts/generate-changelog-page.mjs --check    exit 1 if releases.md is stale
//
// GitHub Pages runs every page through Liquid, and CHANGELOG.md documents
// `${{vault.<name>.<env>:KEY}}`-style references that Liquid would execute and
// drop, so the site cannot include CHANGELOG.md as it is. This script copies the
// newest releases into releases.md with those delimiters escaped, and promotes
// the release headings one level so the page has a single H1. CHANGELOG.md stays
// the source of truth and stays out of the published site (_config.yml exclude).
// A release bump that prepends to CHANGELOG.md must regenerate releases.md; a
// test in apps/dokploy/__test__/site/pages-site.test.ts fails until it does.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** How many of the newest releases the page shows. Older ones stay on GitHub. */
export const MAX_RELEASES = 20;

export const SITE = "https://dokploy-community.devino.ca";
export const REPO_URL = "https://github.com/DevinoSolutions/dokploy-community";

/** The command that regenerates the page, named in the failure messages. */
export const GENERATE_COMMAND = "node scripts/generate-changelog-page.mjs";

const FRONT_MATTER = `---
title: "Dokploy Changelog and Releases"
description: "Dokploy Community Edition changelog and release notes: the latest version first, with fixes, new features and upgrade notes for recent versions."
permalink: /changelog/
generated_by: "${GENERATE_COMMAND}"
---`;

const VERSION_RE = /v\d+\.\d+\.\d+-community\.\d+/;
const HAZARD_RE = /\{\{|\{%|\{#/;
const HAZARD_GLOBAL_RE = /\{\{|\{%|\{#/g;

/** @param {string} text */
const escapeHtml = (text) =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** `{{`, `{%` and `{#` as character references, so Liquid does not see them. */
const escapeLiquid = (/** @type {string} */ text) =>
	text.replace(HAZARD_GLOBAL_RE, (match) => `&#123;${match.slice(1)}`);

/**
 * Escapes one line of Markdown outside a fenced code block.
 *
 * - A code span that holds a Liquid delimiter becomes `<code>` with HTML
 *   escapes: character references stay literal inside a Markdown code span, but
 *   they render as the character inside raw `<code>`.
 * - Outside code spans, Liquid delimiters become character references and a `<`
 *   that starts a tag-like word (such as `<name>`) becomes `&lt;`, because
 *   kramdown would otherwise read it as an HTML tag and drop the text.
 *
 * @param {string} line
 */
export const escapeLine = (line) => {
	let out = "";
	let last = 0;
	for (const span of line.matchAll(/(`+)(?!`)(.+?)(?<!`)\1(?!`)/g)) {
		out += escapeProse(line.slice(last, span.index));
		out += HAZARD_RE.test(span[2] ?? "")
			? `<code>${escapeLiquid(escapeHtml(span[2] ?? ""))}</code>`
			: span[0];
		last = (span.index ?? 0) + span[0].length;
	}
	return out + escapeProse(line.slice(last));
};

/** @param {string} text */
const escapeProse = (text) =>
	escapeLiquid(text).replace(/<(?=\/?[A-Za-z])(?!https?:|mailto:)/g, "&lt;");

/**
 * Builds the text of releases.md from the text of CHANGELOG.md.
 *
 * @param {string} source CHANGELOG.md
 * @param {{ maxReleases?: number }} [options]
 * @returns {string}
 */
export const generateChangelogPage = (source, options = {}) => {
	const maxReleases = options.maxReleases ?? MAX_RELEASES;
	const lines = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
	if (!/^# \S/.test(lines[0] ?? "")) {
		throw new Error("CHANGELOG.md must start with a single `# ` heading");
	}

	// Split into the intro and the `### ` sections. An `### Unreleased` section
	// (the release routine keeps one on release branches) is not a release.
	/** @type {string[][]} */
	const sections = [];
	/** @type {string[]} */
	const intro = [];
	let inFence = false;
	for (const line of lines.slice(1)) {
		if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
		if (!inFence && /^### /.test(line)) sections.push([]);
		(sections.at(-1) ?? intro).push(line);
	}
	const releases = sections.filter(
		(section) => !/^### Unreleased\s*$/i.test(section[0] ?? ""),
	);
	const shown = releases.slice(0, maxReleases);
	const latest = VERSION_RE.exec(shown[0]?.[0] ?? "")?.[0];
	if (!latest) {
		throw new Error(
			"The first release heading of CHANGELOG.md must name a version such as `### New in v0.31.4-community.6`",
		);
	}

	/** @param {string[]} block */
	const render = (block) => {
		let fenced = false;
		return block.map((line) => {
			if (/^\s*(```|~~~)/.test(line)) {
				fenced = !fenced;
				return line;
			}
			if (fenced) {
				if (HAZARD_RE.test(line)) {
					throw new Error(
						`CHANGELOG.md has a Liquid delimiter inside a fenced code block, which cannot be escaped for the site: ${line.trim().slice(0, 80)}`,
					);
				}
				return line;
			}
			// One level up: the page owns the H1, each release becomes an H2.
			const heading = /^(#{3,6}) /.exec(line);
			const promoted = heading
				? line.replace(/^#{3,6}/, "#".repeat((heading[1] ?? "").length - 1))
				: line;
			return escapeLine(promoted);
		});
	};

	const body = [
		"# Dokploy Community Edition changelog and releases",
		"",
		...render(intro).join("\n").trim().split("\n"),
		"",
		`Latest version: **${latest}**. To move an existing Dokploy over, see [Switching from official Dokploy](${SITE}/#switching-from-official-dokploy). The install and update commands are under [Fresh install](${SITE}/#fresh-install). All pages are listed in the [documentation](${SITE}/docs/).`,
		"",
		...shown.flatMap((section) => [
			...render(section).join("\n").trim().split("\n"),
			"",
		]),
	];
	if (releases.length > shown.length) {
		body.push(
			"## Older releases",
			"",
			`This page shows the newest ${shown.length} releases. Every earlier release is in the [full CHANGELOG.md](${REPO_URL}/blob/canary/CHANGELOG.md) and on [GitHub Releases](${REPO_URL}/releases).`,
			"",
		);
	}
	return `${FRONT_MATTER}\n\n${body.join("\n").trimEnd()}\n`;
};

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const main = () => {
	const page = generateChangelogPage(
		readFileSync(join(root, "CHANGELOG.md"), "utf8"),
	);
	const target = join(root, "releases.md");
	if (process.argv.includes("--check")) {
		let current = "";
		try {
			current = readFileSync(target, "utf8").replace(/\r\n/g, "\n");
		} catch {}
		if (current !== page) {
			console.error(
				`releases.md is out of date with CHANGELOG.md. Run \`${GENERATE_COMMAND}\` and commit the result.`,
			);
			process.exit(1);
		}
		return;
	}
	writeFileSync(target, page);
	console.log(`wrote releases.md (${page.length} bytes)`);
};

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	main();
}
