import { quadtree, type Quadtree } from "d3-quadtree";
import type { Indices } from "./graph-data.ts";

export class SpatialIndex {
	readonly #positions: Float32Array;
	readonly #tree: Quadtree<number>;

	constructor(positions: Float32Array, ids: Indices) {
		this.#positions = positions;
		this.#tree = quadtree<number>(Array.from(ids), id => positions[id * 2], id => positions[id * 2 + 1]);
	}

	move(id: number, x: number, y: number): void {
		this.#tree.remove(id);
		this.#positions[id * 2] = x;
		this.#positions[id * 2 + 1] = y;
		this.#tree.add(id);
	}

	visit(left: number, top: number, right: number, bottom: number, found: (id: number) => void): void {
		const positions = this.#positions;
		this.#tree.visit((node, x0, y0, x1, y1) => {
			if (left > x1 || top > y1 || right < x0 || bottom < y0) return true;
			if (!("data" in node)) return false;
			const x = positions[node.data * 2];
			const y = positions[node.data * 2 + 1];
			if (x >= left && x <= right && y >= top && y <= bottom) {
				found(node.data);
				for (let next = node.next; next; next = next.next) found(next.data);
			}
			return true;
		});
	}
}
