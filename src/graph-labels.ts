import type { Graph, GraphHighlight, GraphSelection } from "./graph-data.ts";
import type { SpatialIndex } from "./spatial.ts";
import type { Camera, Viewport } from "./webgl.ts";

export class GraphLabels {
	readonly #context: CanvasRenderingContext2D;
	readonly #graph: Graph;
	readonly #lines = new Map<number, string[]>();
	#slots = new Int32Array();
	readonly #cohort: number[] = [];
	#selection: GraphSelection | null = null;
	#highlight: GraphHighlight | null = null;
	#showNames = false;
	#labelScale = 1;

	constructor(canvas: HTMLCanvasElement, graph: Graph) {
		const context = canvas.getContext("2d");
		if (!context) throw new Error("无法创建图谱文字画布");
		this.#context = context;
		this.#graph = graph;
	}

	draw(
		camera: Camera, viewport: Viewport, positions: Float32Array, spatial: () => SpatialIndex,
		highlight: GraphHighlight | null, selection: GraphSelection, hovered: number | null,
		maxRadius: number, holdNames: boolean,
	): void {
		const ctx = this.#context;
		const { width, height, pixelRatio } = viewport;
		ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
		ctx.clearRect(0, 0, width, height);

		const { radii } = this.#graph;
		const { focus } = selection;
		const { x, y, scale } = camera;
		const cellHeight = Math.max(32, Math.sqrt(width * height / 400) / 2);
		const cellWidth = cellHeight * 4;
		if (!holdNames || selection !== this.#selection || highlight !== this.#highlight) {
			this.#collect(camera, viewport, positions, spatial, selection, highlight, hovered, cellWidth, cellHeight);
		}

		if (this.#cohort.length > 0) {
			ctx.fillStyle = "#d8dee9";
			ctx.textAlign = "center";
			ctx.textBaseline = "top";
			for (const id of this.#cohort) {
				const screenX = positions[id * 2] * scale + x;
				const screenY = positions[id * 2 + 1] * scale + y;
				const radius = Math.min(maxRadius, radii[id] * scale);
				const baseline = screenY + radius + 4;
				if (screenX < -cellWidth / 2 || screenX > width + cellWidth / 2 ||
					baseline < -cellHeight || baseline > height) continue;
				const font = Math.round(Math.max(10, Math.min(14, radii[id] * this.#labelScale * 1.2)));
				this.#drawLabel(id, screenX, baseline, font, cellWidth - 8);
			}
		}

		if (focus !== null) {
			const screenX = positions[focus * 2] * scale + x;
			const screenY = positions[focus * 2 + 1] * scale + y;
			const radius = Math.max(5, Math.min(maxRadius, radii[focus] * scale) + 3);
			ctx.strokeStyle = "#bf616a";
			ctx.lineWidth = 2;
			ctx.beginPath();
			ctx.arc(screenX, screenY, radius, 0, Math.PI * 2);
			ctx.stroke();
			if (hovered !== focus) this.#drawTooltip(focus, screenX, screenY + radius + 4, width, height);
		}
		if (hovered !== null) {
			const screenX = positions[hovered * 2] * scale + x;
			const screenY = positions[hovered * 2 + 1] * scale + y;
			const radius = Math.min(maxRadius, radii[hovered] * scale);
			this.#drawTooltip(hovered, screenX, screenY + radius + 6, width, height);
		}
	}

	#collect(
		{ x, y, scale }: Camera, { width, height }: Viewport, positions: Float32Array, spatial: () => SpatialIndex,
		selection: GraphSelection, highlight: GraphHighlight | null, hovered: number | null,
		cellWidth: number, cellHeight: number,
	): void {
		this.#selection = selection;
		this.#highlight = highlight;
		this.#cohort.length = 0;
		this.#labelScale = scale;
		// Hysteresis keeps small wheel or trackpad movements around 1× from toggling all names.
		this.#showNames = scale >= (this.#showNames ? 0.92 : 1.06);
		if ((!this.#showNames && !highlight) || !selection.nodes.length) return;

		const { radii } = this.#graph;
		const { focus, mask } = selection;
		const columns = Math.ceil(width / cellWidth);
		const rows = Math.ceil(height / cellHeight);
		const cells = columns * rows;
		if (this.#slots.length < cells) this.#slots = new Int32Array(cells);
		const slots = this.#slots;
		slots.fill(-1, 0, cells);
		spatial().visit(-x / scale, -y / scale, (width - x) / scale, (height - y) / scale, id => {
			if (id === focus || id === hovered || (mask && !mask[id]) || (highlight && !highlight.mask[id])) return;
			const column = Math.floor((positions[id * 2] * scale + x) / cellWidth);
			const row = Math.floor((positions[id * 2 + 1] * scale + y) / cellHeight);
			if (column < 0 || column >= columns || row < 0 || row >= rows) return;
			const slot = row * columns + column;
			const previous = slots[slot];
			if (previous === -1 || radii[id] > radii[previous]) slots[slot] = id;
		});
		for (let slot = 0; slot < cells; slot++) {
			if (slots[slot] !== -1) this.#cohort.push(slots[slot]);
		}
	}

	#drawLabel(id: number, x: number, y: number, font: number, maxWidth: number): void {
		const ctx = this.#context;
		const name = this.#graph.nodes[id][0];
		let lines = this.#lines.get(id);
		if (!lines) {
			lines = name.length <= 25 ? [name] : (name.match(/.{1,25}/gu) ?? [name]);
			this.#lines.set(id, lines);
		}
		ctx.font = `${font}px ui-sans-serif, sans-serif`;
		for (let line = 0; line < lines.length; line++) {
			ctx.fillText(lines[line], x, y + line * (font + 2), maxWidth);
		}
	}

	#drawTooltip(id: number, x: number, y: number, width: number, height: number): void {
		if (x < 0 || x > width || y < 0 || y > height + 10) return;
		const ctx = this.#context;
		const name = this.#graph.nodes[id][0];
		ctx.font = "12px ui-sans-serif, sans-serif";
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		const textWidth = Math.min(width - 24, ctx.measureText(name).width);
		const boxWidth = textWidth + 12;
		const center = Math.min(width - boxWidth / 2 - 4, Math.max(boxWidth / 2 + 4, x));
		const top = Math.min(height - 26, y);
		ctx.fillStyle = "#3b4252";
		ctx.fillRect(center - boxWidth / 2, top, boxWidth, 22);
		ctx.fillStyle = "#eceff4";
		ctx.fillText(name, center, top + 11, textWidth);
	}
}
