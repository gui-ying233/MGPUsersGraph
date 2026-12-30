import { HEADER_BYTES, SHORT_INDEX_LIMIT, SNAPSHOT_MAGIC, type NodeMetadata } from "./graph-format.ts";

export type Indices = Uint32Array<ArrayBuffer>;
type EdgeIndices = Uint16Array<ArrayBuffer> | Indices;

export interface GraphSelection {
	readonly nodes: Indices;
	readonly edges: EdgeIndices;
	readonly mask: Uint8Array<ArrayBuffer> | null;
	readonly focus: number | null;
}

export type Highlight = { kind: "node"; id: number } | { kind: "tag"; name: string };
export interface GraphHighlight {
	readonly mask: Uint8Array<ArrayBuffer>;
	readonly edges: Indices;
}

const EMPTY_SELECTION: GraphSelection = {
	nodes: new Uint32Array(), edges: new Uint32Array(), mask: new Uint8Array(), focus: null,
};

export class Graph {
	readonly nodes: readonly NodeMetadata[];
	readonly positions: Float32Array<ArrayBuffer>;
	readonly radii: Float32Array<ArrayBuffer>;
	readonly incoming: Indices;
	readonly outgoing: Indices;
	readonly byName = new Map<string, number>();
	readonly byTag = new Map<string, number[]>();
	readonly full: GraphSelection;

	readonly #endpoints: EdgeIndices;
	readonly #offsets: Indices;
	readonly #incident: Indices;

	constructor(nodes: NodeMetadata[], positions: Float32Array<ArrayBuffer>, edges: EdgeIndices) {
		this.nodes = nodes;
		this.positions = positions;
		this.#endpoints = edges;
		const count = nodes.length;
		this.incoming = new Uint32Array(count);
		this.outgoing = new Uint32Array(count);
		this.radii = new Float32Array(count);

		const offsets = new Uint32Array(count + 1);
		for (let edge = 0; edge < edges.length; edge += 2) {
			const page = edges[edge];
			const linkingPage = edges[edge + 1];
			this.incoming[page]++;
			this.outgoing[linkingPage]++;
			offsets[page + 1]++;
			if (linkingPage !== page) offsets[linkingPage + 1]++;
		}
		for (let i = 1; i <= count; i++) offsets[i] += offsets[i - 1];

		const incident = new Uint32Array(offsets[count]);
		const cursor = offsets.slice(0, count);
		for (let edge = 0; edge < edges.length; edge += 2) {
			const page = edges[edge];
			const linkingPage = edges[edge + 1];
			incident[cursor[page]++] = edge;
			if (linkingPage !== page) incident[cursor[linkingPage]++] = edge;
		}
		this.#offsets = offsets;
		this.#incident = incident;

		const ids = new Uint32Array(count);
		for (let id = 0; id < count; id++) {
			const [name, , tags] = nodes[id];
			ids[id] = id;
			this.byName.set(name, id);
			for (const tag of tags ?? []) {
				const tagged = this.byTag.get(tag);
				if (tagged) tagged.push(id);
				else this.byTag.set(tag, [id]);
			}
			this.radii[id] = Math.sqrt(Math.max(1, this.incoming[id] + this.outgoing[id])) * 0.25;
		}
		this.full = { nodes: ids, edges, mask: null, focus: null };
	}

	select(query: string, tags: ReadonlySet<string>): GraphSelection {
		if (!query && tags.size === 0) return this.full;
		const focus = query ? this.byName.get(query) ?? null : null;
		if (query && focus === null) return EMPTY_SELECTION;

		const mask = new Uint8Array(this.nodes.length);
		const ids: number[] = [];
		const add = (id: number): void => {
			if (mask[id]) return;
			mask[id] = 1;
			ids.push(id);
		};

		if (focus !== null) {
			add(focus);
			const matchesTag = (tag: string): boolean => tags.has(tag);
			for (let i = this.#offsets[focus]; i < this.#offsets[focus + 1]; i++) {
				const edge = this.#incident[i];
				const page = this.#endpoints[edge];
				const neighbor = page === focus ? this.#endpoints[edge + 1] : page;
				if (tags.size === 0 || this.nodes[neighbor][2]?.some(matchesTag)) add(neighbor);
			}
		} else {
			for (const tag of tags) {
				for (const id of this.byTag.get(tag) ?? []) add(id);
			}
		}
		ids.sort((a, b) => a - b);
		return { nodes: Uint32Array.from(ids), edges: this.#edgesAmong(ids, mask), mask, focus };
	}

	highlight(selection: GraphSelection, highlight: Highlight): GraphHighlight {
		const mask = new Uint8Array(this.nodes.length);
		if (highlight.kind === "tag") {
			const ids: number[] = [];
			for (const id of this.byTag.get(highlight.name) ?? []) {
				if (selection.mask && !selection.mask[id]) continue;
				mask[id] = 1;
				ids.push(id);
			}
			return { mask, edges: this.#edgesAmong(ids, mask) };
		}

		const id = highlight.id;
		mask[id] = 1;
		const edges: number[] = [];
		for (let i = this.#offsets[id]; i < this.#offsets[id + 1]; i++) {
			const edge = this.#incident[i];
			const page = this.#endpoints[edge];
			const linkingPage = this.#endpoints[edge + 1];
			const neighbor = page === id ? linkingPage : page;
			if (selection.mask && !selection.mask[neighbor]) continue;
			mask[neighbor] = 1;
			edges.push(page, linkingPage);
		}
		return { mask, edges: Uint32Array.from(edges) };
	}

	#edgesAmong(ids: ReadonlyArray<number>, mask: Uint8Array): Indices {
		const edges: number[] = [];
		for (const id of ids) {
			for (let i = this.#offsets[id]; i < this.#offsets[id + 1]; i++) {
				const edge = this.#incident[i];
				const target = this.#endpoints[edge + 1];
				if (this.#endpoints[edge] === id && mask[target]) edges.push(id, target);
			}
		}
		return Uint32Array.from(edges);
	}
}

export function readGraph(buffer: ArrayBuffer): Graph {
	if (buffer.byteLength < HEADER_BYTES) throw new Error("图谱数据不完整");
	const header = new DataView(buffer);
	if (header.getUint32(0, true) !== SNAPSHOT_MAGIC) throw new Error("图谱数据版本不匹配");

	const nodeCount = header.getUint32(4, true);
	const edgeCount = header.getUint32(8, true);
	const scale = header.getFloat32(12, true);
	const IndexArray = nodeCount <= SHORT_INDEX_LIMIT ? Uint16Array : Uint32Array;
	const indexOffset = HEADER_BYTES + nodeCount * 4;
	const metadataOffset = indexOffset + edgeCount * 2 * IndexArray.BYTES_PER_ELEMENT;
	if (metadataOffset >= buffer.byteLength || !Number.isFinite(scale) || scale <= 0) {
		throw new Error("图谱数据不完整");
	}

	const packed = new Int16Array(buffer, HEADER_BYTES, nodeCount * 2);
	const positions = new Float32Array(nodeCount * 2);
	for (let i = 0; i < packed.length; i++) positions[i] = packed[i] * scale;
	const edges = new IndexArray(buffer, indexOffset, edgeCount * 2);
	// The versioned snapshot is emitted by the build after validating names, colors, tags and endpoints.
	const nodes = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, metadataOffset))) as NodeMetadata[];
	if (!Array.isArray(nodes) || nodes.length !== nodeCount) throw new Error("图谱节点数量不匹配");
	return new Graph(nodes, positions, edges);
}
