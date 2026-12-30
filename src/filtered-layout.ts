import type { GraphSelection } from "./graph-data.ts";

export interface LayoutRequest {
	kind: "layout";
	id: number;
	positions: Float32Array<ArrayBuffer>;
	radii: Float32Array<ArrayBuffer>;
	edges: Uint32Array<ArrayBuffer>;
}

export interface StartLayoutDrag {
	kind: "start-drag";
	id: number;
	drag: number;
	node: number;
	positions: Float32Array<ArrayBuffer>;
}

export type LayoutCommand =
	| LayoutRequest
	| StartLayoutDrag
	| { kind: "cancel" }
	| { kind: "move-drag"; id: number; drag: number; x: number; y: number }
	| { kind: "end-drag"; id: number; drag: number }
	| { kind: "recycle-frame"; id: number; positions: Float32Array<ArrayBuffer> };

export interface DragFrame {
	kind: "drag-frame";
	id: number;
	drag: number;
	phase: "dragging" | "cooling" | "settled";
	positions: Float32Array<ArrayBuffer>;
}

export type LayoutResult = DragFrame | {
	kind: "arranged";
	id: number;
	positions: Float32Array<ArrayBuffer>;
};

export function copySelectedPositions(nodes: GraphSelection["nodes"], positions: Float32Array): Float32Array<ArrayBuffer> {
	const selected = new Float32Array(nodes.length * 2);
	for (let i = 0; i < nodes.length; i++) {
		selected[i * 2] = positions[nodes[i] * 2];
		selected[i * 2 + 1] = positions[nodes[i] * 2 + 1];
	}
	return selected;
}

export function createLayoutRequest(
	id: number, selection: GraphSelection, positions: Float32Array, radii: Float32Array,
): LayoutRequest {
	const nodes = selection.nodes;
	const localPositions = copySelectedPositions(nodes, positions);
	const localRadii = new Float32Array(nodes.length);
	const localIds = new Uint32Array(radii.length);
	for (let i = 0; i < nodes.length; i++) {
		const node = nodes[i];
		localIds[node] = i;
		localRadii[i] = radii[node];
	}
	const localEdges = new Uint32Array(selection.edges.length);
	for (let i = 0; i < localEdges.length; i++) localEdges[i] = localIds[selection.edges[i]];
	return { kind: "layout", id, positions: localPositions, radii: localRadii, edges: localEdges };
}
