import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from "d3-force";
import type { Plugin } from "vite";
import { NODE_COLORS } from "../src/config.ts";
import { HEADER_BYTES, SHORT_INDEX_LIMIT, SNAPSHOT_MAGIC, isRecord, isStringArray, type NodeMetadata } from "../src/graph-format.ts";

interface LayoutNode {
	x: number;
	y: number;
	radius: number;
}

const sourcePath = fileURLToPath(new URL("../graph.json", import.meta.url));
const devAsset = "assets/graph.bin";

async function createSnapshot(source: Uint8Array, yieldBetweenTicks: boolean): Promise<Uint8Array> {
	const graph: unknown = JSON.parse(new TextDecoder().decode(source));
	if (!isRecord(graph) || !Array.isArray(graph.d) || !Array.isArray(graph.l)) {
		throw new Error("graph.json 应包含节点数组 d 和边数组 l");
	}

	const names = new Set<string>();
	const metadata = graph.d.map((node: unknown, index: number): NodeMetadata => {
		if (!isRecord(node) || typeof node.n !== "string" || !node.n || names.has(node.n)) {
			throw new Error(`graph.json 的节点 ${index} 缺少唯一名称`);
		}
		names.add(node.n);
		const color = node.e ?? 0;
		if (typeof color !== "number" || !Number.isInteger(color) || color < 0 || color >= NODE_COLORS.length) {
			throw new Error(`graph.json 的节点 ${index} 颜色无效`);
		}
		if (node.t === undefined) return [node.n, color];
		if (!isStringArray(node.t)) throw new Error(`graph.json 的节点 ${index} 标签无效`);
		return [node.n, color, [...new Set(node.t)]];
	});
	const count = metadata.length;
	const metadataBytes = new TextEncoder().encode(JSON.stringify(metadata));
	const IndexArray = count <= SHORT_INDEX_LIMIT ? Uint16Array : Uint32Array;
	const indicesOffset = HEADER_BYTES + count * 2 * Int16Array.BYTES_PER_ELEMENT;
	const metadataOffset = indicesOffset + graph.l.length * 2 * IndexArray.BYTES_PER_ELEMENT;
	const packet = new Uint8Array(metadataOffset + metadataBytes.byteLength);
	const header = new DataView(packet.buffer);
	header.setUint32(0, SNAPSHOT_MAGIC, true);
	header.setUint32(4, count, true);
	header.setUint32(8, graph.l.length, true);

	const positions = new Int16Array(packet.buffer, HEADER_BYTES, count * 2);
	const indices = new IndexArray(packet.buffer, indicesOffset, graph.l.length * 2);
	const degree = new Uint32Array(count);
	const layoutEdges: { source: number; target: number }[] = [];
	for (const [index, edge] of graph.l.entries()) {
		if (!Array.isArray(edge) || edge.length !== 2) throw new Error(`graph.json 的边 ${index} 无效`);
		const [source, target]: unknown[] = edge;
		if (typeof source !== "number" || !Number.isInteger(source) || source < 0 || source >= count ||
			typeof target !== "number" || !Number.isInteger(target) || target < 0 || target >= count) {
			throw new Error(`graph.json 的边 ${index} 引用了不存在的节点`);
		}
		indices[index * 2] = source;
		indices[index * 2 + 1] = target;
		degree[source]++;
		degree[target]++;
		if (source !== target) layoutEdges.push({ source, target });
	}

	const layoutNodes: LayoutNode[] = Array.from(degree, value => ({
		x: NaN,
		y: NaN,
		radius: 3 + Math.sqrt(value) * 0.32,
	}));
	// Run once at build time. Self-links still contribute to the published topology and degree.
	const simulation = forceSimulation(layoutNodes).stop()
		.alphaDecay(0.035)
		.force("links", forceLink<LayoutNode, (typeof layoutEdges)[number]>(layoutEdges).distance(27))
		.force("charge", forceManyBody<LayoutNode>().strength(-22).distanceMax(200).theta(1))
		.force("collision", forceCollide<LayoutNode>(node => node.radius))
		.force("x", forceX<LayoutNode>().strength(0.015))
		.force("y", forceY<LayoutNode>().strength(0.015));
	if (yieldBetweenTicks) {
		for (let step = 0; step < 110; step += 5) {
			simulation.tick(5);
			await new Promise<void>(resolve => setImmediate(resolve));
		}
	} else {
		simulation.tick(110);
	}
	let extent = 1;
	for (const node of layoutNodes) extent = Math.max(extent, Math.abs(node.x), Math.abs(node.y));
	const positionScale = extent / 32767;
	header.setFloat32(12, positionScale, true);
	for (const [index, node] of layoutNodes.entries()) {
		positions[index * 2] = Math.round(node.x / positionScale);
		positions[index * 2 + 1] = Math.round(node.y / positionScale);
	}
	packet.set(metadataBytes, metadataOffset);
	// Serve a gzip payload even on static hosts that do not compress binary assets.
	return gzipSync(packet, { level: 9 });
}

async function snapshotAsset(outDir: string, development: boolean): Promise<{ filename: string; bytes: Uint8Array }> {
	const [source, layout, format, lockfile] = await Promise.all([
		readFile(sourcePath),
		readFile(new URL("./graphSnapshot.ts", import.meta.url)),
		readFile(new URL("../src/graph-format.ts", import.meta.url)),
		readFile(new URL("../pnpm-lock.yaml", import.meta.url)),
	]);
	const hash = createHash("sha256");
	for (const input of [source, layout, format, lockfile]) hash.update(input).update("\0");
	const filename = `assets/graph-${hash.digest("hex").slice(0, 16)}.bin`;

	// The checked-in Pages build also supplies a warm snapshot to the dev server.
	try {
		const bytes = await readFile(resolve(outDir, filename));
		const raw = gunzipSync(bytes);
		if (raw.length >= HEADER_BYTES && raw.readUInt32LE(0) === SNAPSHOT_MAGIC) return { filename, bytes };
	} catch {
		// A missing or damaged build is regenerated from the source graph.
	}
	return { filename, bytes: await createSnapshot(source, development) };
}

export function graphSnapshot(): Plugin {
	let base: string;
	let outDir: string;
	let asset: string | undefined;
	let development = false;

	return {
		name: "graph-snapshot",
		configResolved(config) {
			base = config.base;
			outDir = resolve(config.root, config.build.outDir);
			development = config.command === "serve";
		},
		async buildStart() {
			if (development) return;
			this.addWatchFile(sourcePath);
			const { filename, bytes } = await snapshotAsset(outDir, false);
			asset = filename;
			this.emitFile({ type: "asset", fileName: filename, source: bytes });
		},
		transformIndexHtml(html) {
			return asset ? html.replace(devAsset, asset) : html;
		},
		configureServer(server) {
			let snapshot: Promise<Uint8Array> | undefined;
			server.watcher.add(sourcePath);
			server.watcher.on("all", (_, path) => {
				if (path === sourcePath) snapshot = undefined;
			});
			server.middlewares.use(async (request, response, next) => {
				if (request.url?.split("?", 1)[0] !== `${base}${devAsset}`) return next();
				const pending = snapshot ??= snapshotAsset(outDir, true).then(asset => asset.bytes);
				try {
					const data = await pending;
					response.setHeader("Content-Type", "application/octet-stream");
					response.setHeader("Cache-Control", "no-store");
					response.end(data);
				} catch (error) {
					if (snapshot === pending) snapshot = undefined;
					next(error);
				}
			});
		},
	};
}
