import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { NODE_COLORS, TAG_COLORS } from "../src/config.ts";
import type { Backlink, GraphSource, SourceNode } from "../src/graph-format.ts";

const input = resolve(process.argv[2] ?? join(homedir(), "MGPUsers"));
const output = process.argv[3] ?? new URL("../graph.json", import.meta.url);
const nodes = new Map<string, { tags: string[]; degree: number }>();
const references = new Map<string, Set<string>>();

for (const file of readdirSync(input, { withFileTypes: true })) {
	if ((!file.isFile() && !file.isSymbolicLink()) || !file.name.endsWith(".md") || file.name.startsWith(".")) continue;

	const name = file.name.slice(0, -3);
	const content = readFileSync(join(input, file.name), "utf8");
	const tags = new Set<string>();
	for (const [, tag] of content.matchAll(/#([\w-]+)/g)) {
		tags.add(tag === "interface" ? "interface-admin" : tag === "special" ? "special-contributor" : tag);
	}
	nodes.set(name, { tags: [...tags], degree: 0 });

	const links = new Set<string>();
	for (const [, link] of content.matchAll(/\[\[([^\]]+)\]\]/g)) {
		links.add(link.replaceAll("_", " "));
	}
	if (links.size > 0) references.set(name, links);
}

for (const [name, links] of references) {
	const page = nodes.get(name)!;
	page.degree += links.size;
	for (const link of links) {
		let linkingPage = nodes.get(link);
		if (!linkingPage) {
			linkingPage = { tags: [], degree: 0 };
			nodes.set(link, linkingPage);
		}
		linkingPage.degree++;
	}
}

const ids = new Map<string, number>();
const d: SourceNode[] = [];
for (const [name, { tags, degree }] of nodes) {
	if (degree === 0) continue;
	const node: SourceNode = { n: name };
	const color = TAG_COLORS.get(tags[0]);
	if (color) node.e = NODE_COLORS.indexOf(color);
	if (tags.length > 0) node.t = tags;
	if (degree !== 1) node.k = degree;
	ids.set(name, d.length);
	d.push(node);
}

const l: Backlink[] = [];
for (const [name, links] of references) {
	for (const link of links) l.push([ids.get(name)!, ids.get(link)!]);
}

const graph: GraphSource = { d, l };
writeFileSync(output, JSON.stringify(graph));
console.log(`已生成 ${d.length} 个节点、${l.length} 条边`);
