import type { Graph, GraphHighlight, GraphSelection } from "./graph-data.ts";
import { GraphLabels } from "./graph-labels.ts";
import { copySelectedPositions, createLayoutRequest, type DragFrame, type LayoutCommand, type LayoutResult } from "./filtered-layout.ts";
import { SpatialIndex } from "./spatial.ts";
import { GraphRenderer, prepareGraphics, type Camera, type Graphics, type Viewport } from "./webgl.ts";

interface Point { x: number; y: number }

interface Gesture {
	pointer: number;
	mode: "press" | "pan" | "node";
	node: number | null;
	start: Point;
	last: Point;
}

interface ViewActions {
	select: (id: number) => void;
	focus: (id: number) => void;
	renderStatus: (message: string | null) => void;
}

interface LayoutMotion {
	start: number;
	duration: number;
	from: Float32Array<ArrayBuffer>;
	to: Float32Array<ArrayBuffer>;
}

type LayoutDrag =
	| { kind: "dragging"; id: number; node: number; next: Point | null }
	| { kind: "cooling"; id: number; node: number };

const MIN_SCALE = 0.0125;
const MAX_SCALE = 32;
const MAX_PIXELS = 5_000_000;
const ZOOM_IDLE_MS = 140;
const LAYOUT_TRANSITION_MS = 180;
const MAX_ANIMATED_NODES = 3000;

export class GraphView {
	readonly #canvas: HTMLCanvasElement;
	readonly #labelCanvas: HTMLCanvasElement;
	readonly #controls: HTMLElement;
	readonly #graph: Graph;
	readonly #actions: ViewActions;
	readonly #overviewSpatial: SpatialIndex;
	readonly #labels: GraphLabels;
	readonly #contacts = new Map<number, Point>();
	readonly #maxRadius: number;
	readonly #reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
	#spatial: SpatialIndex;
	#spatialStale = false;
	#positions: Graph["positions"];
	#filteredPositions: Graph["positions"] | undefined;
	#renderer: GraphRenderer;
	#selection: GraphSelection;
	#camera: Camera = { x: 0, y: 0, scale: 1 };
	#viewport: Viewport = { width: 0, height: 0, pixelRatio: 1 };
	#gesture: Gesture | null = null;
	#pointer: Point | null = null;
	#hovered: number | null = null;
	#tag: string | null = null;
	#highlight: GraphHighlight | null = null;
	#lastClick: { id: number; time: number } | null = null;
	#frame: number | null = null;
	#autoFit = true;
	#panelBottom = 0;
	#dirty = true;
	#contextLost = false;
	#zoomTimer: number | null = null;
	#layoutWorker: Worker | undefined;
	#layoutId = 0;
	#pendingLayout: LayoutResult["positions"] | null = null;
	#layoutMotion: LayoutMotion | null = null;
	#dragId = 0;
	#layoutDrag: LayoutDrag | null = null;
	#dragFrame: DragFrame | null = null;

	constructor(canvas: HTMLCanvasElement, labels: HTMLCanvasElement, controls: HTMLElement, graph: Graph, graphics: Graphics, actions: ViewActions) {
		this.#canvas = canvas;
		this.#labelCanvas = labels;
		this.#controls = controls;
		this.#graph = graph;
		this.#actions = actions;
		this.#selection = graph.full;
		this.#renderer = new GraphRenderer(graphics, graph);
		this.#labels = new GraphLabels(labels, graph);
		this.#positions = graph.positions;
		this.#overviewSpatial = new SpatialIndex(graph.positions, graph.full.nodes);
		this.#spatial = this.#overviewSpatial;
		let maxRadius = 0;
		for (const radius of graph.radii) maxRadius = Math.max(maxRadius, radius);
		this.#maxRadius = maxRadius;

		canvas.addEventListener("pointerdown", this.#pointerDown);
		canvas.addEventListener("pointermove", this.#pointerMove, { passive: true });
		canvas.addEventListener("pointerup", event => this.#pointerEnd(event, false));
		canvas.addEventListener("pointercancel", event => this.#pointerEnd(event, true));
		canvas.addEventListener("lostpointercapture", event => this.#pointerEnd(event, true));
		canvas.addEventListener("pointerleave", () => {
			this.#pointer = null;
			this.#schedule();
		});
		canvas.addEventListener("wheel", this.#wheel, { passive: false });
		canvas.addEventListener("dblclick", event => {
			const point = { x: event.clientX, y: event.clientY };
			if (this.#pick(point) === null) this.#zoom(point, point, 1.8);
		});
		canvas.addEventListener("webglcontextlost", event => {
			event.preventDefault();
			this.#contextLost = true;
			actions.renderStatus("图谱画布中断，正在恢复…");
		});
		canvas.addEventListener("webglcontextrestored", () => void this.#restore());

		const resize = new ResizeObserver(() => this.#resize());
		resize.observe(canvas);
		resize.observe(controls);
		this.#resize();
	}

	async #restore(): Promise<void> {
		try {
			const graphics = await prepareGraphics(this.#canvas);
			this.#renderer = new GraphRenderer(graphics, this.#graph);
			this.#renderer.setSelection(this.#selection);
			this.#renderer.setPositions(this.#positions);
			this.#renderer.setHighlight(this.#highlight);
			this.#renderer.resize(this.#canvas.width, this.#canvas.height);
			this.#contextLost = false;
			this.#actions.renderStatus(null);
			this.#invalidate();
		} catch (error) {
			this.#actions.renderStatus(error instanceof Error ? error.message : "图谱画布恢复失败");
		}
	}

	setSelection(selection: GraphSelection): void {
		if (selection === this.#selection) {
			this.fit();
			return;
		}
		const previous = this.#selection;
		this.#discardLayout();
		this.#gesture = null;
		this.#selection = selection;
		if (selection.mask && selection.nodes.length > 0) {
			const overview = this.#graph.positions;
			const positions = this.#filteredPositions ??= new Float32Array(overview.length);
			for (const id of selection.nodes) {
				// Reuse positions for users present in both filters while the new layout runs.
				if (previous.mask?.[id]) continue;
				positions[id * 2] = overview[id * 2];
				positions[id * 2 + 1] = overview[id * 2 + 1];
			}
			this.#positions = positions;
			this.#spatialStale = true;
		} else {
			this.#positions = this.#graph.positions;
			this.#spatial = this.#overviewSpatial;
			this.#spatialStale = false;
		}
		this.#renderer.setSelection(selection);
		this.#renderer.setPositions(this.#positions);
		this.#hovered = null;
		this.#refreshHighlight();
		this.fit();
		if (selection.mask && selection.nodes.length > 1) this.#requestLayout();
	}

	#requestLayout(): void {
		if (!this.#layoutWorker) {
			try {
				const worker = new Worker(new URL("./layout-worker.ts", import.meta.url), { type: "module" });
				worker.addEventListener("message", (event: MessageEvent<LayoutResult>) => {
					const result = event.data;
					if (result.id !== this.#layoutId) return;
					if (result.kind === "arranged") {
						if (this.#layoutDrag) return;
						this.#pendingLayout = result.positions;
					} else if (result.drag === this.#layoutDrag?.id) {
						this.#dragFrame = result;
					} else {
						this.#recycleDragFrame(result);
						return;
					}
					this.#invalidate();
				});
				worker.addEventListener("error", () => {
					worker.terminate();
					this.#layoutWorker = undefined;
					this.#layoutDrag = null;
					this.#dragFrame = null;
					this.#invalidate();
				});
				this.#layoutWorker = worker;
			} catch {
				// The filter is already usable at its initial positions.
				return;
			}
		}
		const request = createLayoutRequest(this.#layoutId, this.#selection, this.#positions, this.#graph.radii);
		this.#layoutWorker.postMessage(request, [request.positions.buffer, request.radii.buffer, request.edges.buffer]);
	}

	#discardLayout(): void {
		this.#layoutId++;
		this.#pendingLayout = null;
		this.#layoutMotion = null;
		this.#layoutDrag = null;
		this.#dragFrame = null;
		this.#layoutWorker?.postMessage({ kind: "cancel" } satisfies LayoutCommand);
	}

	#startLayoutDrag(node: number): void {
		const worker = this.#layoutWorker;
		const { mask, nodes } = this.#selection;
		if (!worker || !mask || nodes.length < 2) return;
		const local = nodes.indexOf(node);
		if (local === -1) return;

		if (this.#dragFrame) this.#recycleDragFrame(this.#dragFrame);
		this.#dragFrame = null;
		this.#pendingLayout = null;
		this.#layoutMotion = null;
		const drag = ++this.#dragId;
		this.#layoutDrag = { kind: "dragging", id: drag, node, next: null };
		const positions = copySelectedPositions(nodes, this.#positions);
		const command: LayoutCommand = { kind: "start-drag", id: this.#layoutId, drag, node: local, positions };
		worker.postMessage(command, [positions.buffer]);
	}

	#sendDragMove(): void {
		const drag = this.#layoutDrag;
		if (drag?.kind !== "dragging" || !drag.next) return;
		const { x, y } = drag.next;
		drag.next = null;
		this.#layoutWorker?.postMessage({
			kind: "move-drag", id: this.#layoutId, drag: drag.id, x, y,
		} satisfies LayoutCommand);
	}

	#endLayoutDrag(): void {
		const drag = this.#layoutDrag;
		if (drag?.kind !== "dragging") return;
		this.#sendDragMove();
		this.#layoutDrag = { kind: "cooling", id: drag.id, node: drag.node };
		this.#layoutWorker?.postMessage({
			kind: "end-drag", id: this.#layoutId, drag: drag.id,
		} satisfies LayoutCommand);
	}

	#recycleDragFrame(frame: DragFrame): void {
		const command: LayoutCommand = { kind: "recycle-frame", id: frame.id, positions: frame.positions };
		this.#layoutWorker?.postMessage(command, [frame.positions.buffer]);
	}

	#applyDragFrame(): void {
		const frame = this.#dragFrame;
		const drag = this.#layoutDrag;
		if (!frame || !drag || (this.#gesture?.mode === "press" && this.#gesture.node !== null)) return;
		this.#dragFrame = null;

		const nodes = this.#selection.nodes;
		const positions = this.#positions;
		// Draw the grabbed node at the most recent pointer position, independent of worker lag.
		const pinned = frame.phase === "dragging" ? drag.node : null;
		for (let i = 0; i < nodes.length; i++) {
			const node = nodes[i];
			if (node === pinned) continue;
			positions[node * 2] = frame.positions[i * 2];
			positions[node * 2 + 1] = frame.positions[i * 2 + 1];
		}
		this.#recycleDragFrame(frame);
		this.#spatialStale = true;
		this.#renderer.setPositions(positions);
		if (frame.phase === "settled") {
			this.#layoutDrag = null;
			if (this.#autoFit) this.#fitCamera();
		}
		this.#dirty = true;
	}

	#pauseLayout(): void {
		if (!this.#layoutMotion) return;
		this.#pendingLayout = this.#layoutMotion.to;
		this.#layoutMotion = null;
	}

	#advanceLayout(now: number): void {
		if (this.#zoomTimer !== null || this.#contacts.size > 0) return;
		const nodes = this.#selection.nodes;
		const positions = this.#positions;
		if (this.#pendingLayout) {
			const to = this.#pendingLayout;
			this.#pendingLayout = null;
			const from = copySelectedPositions(nodes, positions);
			const duration = this.#reducedMotion.matches || nodes.length > MAX_ANIMATED_NODES ? 0 : LAYOUT_TRANSITION_MS;
			this.#layoutMotion = { start: now, duration, from, to };
		}
		const motion = this.#layoutMotion;
		if (!motion) return;
		const fraction = motion.duration === 0 ? 1 : Math.min(1, (now - motion.start) / motion.duration);
		const progress = fraction * fraction * (3 - 2 * fraction);
		if (fraction > 0) {
			for (let i = 0; i < nodes.length; i++) {
				const offset = nodes[i] * 2;
				positions[offset] = motion.from[i * 2] + (motion.to[i * 2] - motion.from[i * 2]) * progress;
				positions[offset + 1] = motion.from[i * 2 + 1] + (motion.to[i * 2 + 1] - motion.from[i * 2 + 1]) * progress;
			}
			this.#spatialStale = true;
			this.#renderer.setPositions(positions);
			if (this.#autoFit) this.#fitCamera();
			this.#dirty = true;
		}
		if (fraction === 1) this.#layoutMotion = null;
	}

	highlightTag(tag: string | null): void {
		if (tag === this.#tag) return;
		this.#tag = tag;
		this.#refreshHighlight();
		this.#schedule();
	}

	fit(): void {
		this.#autoFit = true;
		this.#panelBottom = this.#controls.getBoundingClientRect().bottom;
		this.#fitCamera();
		this.#invalidate();
	}

	#fitCamera(): void {
		const { nodes } = this.#selection;
		const { width, height } = this.#viewport;
		if (!nodes.length || !width || !height) return;

		const positions = this.#positions;
		const { radii } = this.#graph;
		let left = Infinity;
		let right = -Infinity;
		let top = Infinity;
		let bottom = -Infinity;
		for (const id of nodes) {
			const x = positions[id * 2];
			const y = positions[id * 2 + 1];
			const radius = radii[id];
			left = Math.min(left, x - radius);
			right = Math.max(right, x + radius);
			top = Math.min(top, y - radius);
			bottom = Math.max(bottom, y + radius);
		}

		const panelInset = Math.min(height * 0.45, this.#panelBottom);
		const padding = Math.min(48, width * 0.10, height * 0.06);
		const scale = Math.max(MIN_SCALE, Math.min(3,
			(width - 2 * padding) / (right - left),
			(height - panelInset - 2 * padding) / (bottom - top),
		));
		this.#camera = {
			scale,
			x: (width - (left + right) * scale) / 2,
			y: (height + panelInset - (top + bottom) * scale) / 2,
		};
	}

	#resize(): void {
		const width = this.#canvas.clientWidth;
		const height = this.#canvas.clientHeight;
		if (!width || !height) return;
		const pixelRatio = Math.min(devicePixelRatio || 1, 2, Math.sqrt(MAX_PIXELS / (width * height)));
		if (width !== this.#viewport.width || height !== this.#viewport.height || pixelRatio !== this.#viewport.pixelRatio) {
			this.#camera.x += (width - this.#viewport.width) / 2;
			this.#camera.y += (height - this.#viewport.height) / 2;
			this.#viewport = { width, height, pixelRatio };
			const pixelsWide = Math.round(width * pixelRatio);
			const pixelsHigh = Math.round(height * pixelRatio);
			this.#canvas.width = this.#labelCanvas.width = pixelsWide;
			this.#canvas.height = this.#labelCanvas.height = pixelsHigh;
			this.#renderer.resize(pixelsWide, pixelsHigh);
		}
		if (this.#autoFit) this.fit();
		else this.#invalidate();
	}

	#zoom(oldAnchor: Point, anchor: Point, multiplier: number): void {
		this.#pauseLayout();
		if (this.#zoomTimer !== null) clearTimeout(this.#zoomTimer);
		this.#zoomTimer = window.setTimeout(() => {
			this.#zoomTimer = null;
			this.#invalidate();
		}, ZOOM_IDLE_MS);
		const camera = this.#camera;
		const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, camera.scale * multiplier));
		const ratio = scale / camera.scale;
		camera.x = anchor.x - (oldAnchor.x - camera.x) * ratio;
		camera.y = anchor.y - (oldAnchor.y - camera.y) * ratio;
		camera.scale = scale;
		this.#autoFit = false;
		this.#invalidate();
	}

	#currentSpatial = (): SpatialIndex => {
		if (this.#spatialStale) {
			this.#spatial = new SpatialIndex(this.#positions, this.#selection.nodes);
			this.#spatialStale = false;
		}
		return this.#spatial;
	};

	#pick(point: Point, targetSize = 5): number | null {
		if (!this.#selection.nodes.length) return null;
		const { x, y, scale } = this.#camera;
		const worldX = (point.x - x) / scale;
		const worldY = (point.y - y) / scale;
		const limit = this.#renderer.maxPointSize / (2 * this.#viewport.pixelRatio);
		const radius = Math.max(targetSize / scale, Math.min(limit / scale, this.#maxRadius) + 2 / scale);
		const positions = this.#positions;
		const { radii } = this.#graph;
		const { mask } = this.#selection;
		let hit: number | null = null;
		let nearest = Infinity;
		this.#currentSpatial().visit(worldX - radius, worldY - radius, worldX + radius, worldY + radius, id => {
			if (mask && !mask[id]) return;
			const dx = (positions[id * 2] - worldX) * scale;
			const dy = (positions[id * 2 + 1] - worldY) * scale;
			const distance = dx * dx + dy * dy;
			const allowed = Math.max(targetSize, Math.min(limit, radii[id] * scale) + 2);
			if (distance <= allowed * allowed && distance < nearest) {
				hit = id;
				nearest = distance;
			}
		});
		return hit;
	}

	#pointerDown = (event: PointerEvent): void => {
		if (event.button !== 0 || !this.#selection.nodes.length) return;
		this.#pauseLayout();
		const point = { x: event.clientX, y: event.clientY };
		this.#contacts.set(event.pointerId, point);
		this.#canvas.setPointerCapture(event.pointerId);
		this.#pointer = null;
		if (this.#contacts.size === 1) {
			this.#gesture = {
				pointer: event.pointerId, mode: "press", node: event.shiftKey ? null : this.#pick(point, 3),
				start: point, last: point,
			};
		} else {
			this.#endLayoutDrag();
			this.#gesture = null;
			this.#lastClick = null;
		}
		this.#schedule();
	};

	#pointerMove = (event: PointerEvent): void => {
		const point = { x: event.clientX, y: event.clientY };
		if (!this.#contacts.has(event.pointerId)) {
			if (event.pointerType !== "touch" && this.#contacts.size === 0) {
				this.#pointer = point;
				this.#schedule();
			}
			return;
		}

		if (this.#contacts.size > 1) {
			const previous = this.#pinch();
			this.#contacts.set(event.pointerId, point);
			const current = this.#pinch();
			this.#zoom(previous.center, current.center, current.distance / previous.distance);
			return;
		}
		this.#contacts.set(event.pointerId, point);
		const gesture = this.#gesture;
		if (!gesture || gesture.pointer !== event.pointerId) return;
		const starting = gesture.mode === "press";
		if (starting) {
			if (Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y) < 4) return;
			gesture.mode = gesture.node === null ? "pan" : "node";
			this.#lastClick = null;
		}

		const dx = point.x - gesture.last.x;
		const dy = point.y - gesture.last.y;
		const camera = this.#camera;
		if (gesture.mode === "node" && gesture.node !== null) {
			const id = gesture.node;
			const positions = this.#positions;
			const x = positions[id * 2] + dx / camera.scale;
			const y = positions[id * 2 + 1] + dy / camera.scale;
			if (this.#selection.mask) {
				positions[id * 2] = x;
				positions[id * 2 + 1] = y;
				this.#spatialStale = true;
			} else {
				this.#overviewSpatial.move(id, x, y);
			}
			this.#renderer.moveNode(id, positions);
			if (starting) this.#startLayoutDrag(id);
			else if (this.#layoutDrag?.kind === "dragging") {
				this.#layoutDrag.next = { x: positions[id * 2], y: positions[id * 2 + 1] };
			}
		} else {
			camera.x += dx;
			camera.y += dy;
		}
		gesture.last = point;
		this.#autoFit = false;
		this.#invalidate();
	};

	#pointerEnd(event: PointerEvent, cancelled: boolean): void {
		if (!this.#contacts.delete(event.pointerId)) return;
		const gesture = this.#gesture;
		if (gesture?.mode === "node") this.#endLayoutDrag();
		this.#gesture = null;
		const remaining = this.#contacts.entries().next();
		if (!remaining.done && this.#contacts.size === 1) {
			const [pointer, point] = remaining.value;
			this.#gesture = { pointer, mode: "pan", node: null, start: point, last: point };
		}

		if (!cancelled && gesture?.pointer === event.pointerId && gesture.mode === "press" && gesture.node !== null) {
			const id = gesture.node;
			const now = performance.now();
			if (this.#lastClick?.id === id && now - this.#lastClick.time < 320) {
				this.#lastClick = null;
				this.#actions.focus(id);
			} else {
				this.#lastClick = { id, time: now };
				this.#actions.select(id);
			}
		}
		if (!cancelled && event.pointerType !== "touch" && this.#contacts.size === 0) {
			this.#pointer = { x: event.clientX, y: event.clientY };
		}
		this.#schedule();
	}

	#pinch(): { center: Point; distance: number } {
		const points = this.#contacts.values();
		const first = points.next().value!;
		const second = points.next().value!;
		return {
			center: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
			distance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)),
		};
	}

	#wheel = (event: WheelEvent): void => {
		if (!this.#selection.nodes.length) return;
		event.preventDefault();
		const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.#viewport.height : 1;
		const delta = Math.max(-250, Math.min(250, event.deltaY * units));
		const point = { x: event.clientX, y: event.clientY };
		this.#pointer = point;
		this.#zoom(point, point, Math.exp(-delta * (event.ctrlKey ? 0.008 : 0.002)));
	};

	#invalidate(): void {
		this.#dirty = true;
		this.#schedule();
	}

	#refreshHighlight(): void {
		const tag = this.#tag;
		const id = this.#hovered;
		this.#highlight = tag !== null
			? this.#graph.highlight(this.#selection, { kind: "tag", name: tag })
			: id !== null ? this.#graph.highlight(this.#selection, { kind: "node", id }) : null;
		this.#renderer.setHighlight(this.#highlight);
		this.#dirty = true;
	}

	#schedule(): void {
		if (this.#frame === null) this.#frame = requestAnimationFrame(this.#draw);
	}

	#draw = (now: number): void => {
		this.#frame = null;
		if (this.#contextLost || !this.#viewport.width) return;
		this.#sendDragMove();
		this.#applyDragFrame();
		this.#advanceLayout(now);
		if (this.#layoutMotion) this.#schedule();

		const holdNames = this.#zoomTimer !== null || this.#layoutMotion !== null || this.#layoutDrag !== null ||
			this.#contacts.size > 1 || this.#gesture?.mode === "pan";
		const hovered = this.#gesture?.mode === "node" ? this.#gesture.node
			: this.#pointer && this.#contacts.size === 0
				? holdNames ? this.#hovered : this.#pick(this.#pointer)
				: null;
		if (hovered !== this.#hovered) {
			this.#hovered = hovered;
			this.#refreshHighlight();
		}

		const cursor = this.#gesture?.mode === "pan" || this.#gesture?.mode === "node" || this.#contacts.size > 1
			? "grabbing" : hovered !== null ? "pointer" : "grab";
		if (this.#canvas.style.cursor !== cursor) this.#canvas.style.cursor = cursor;
		if (!this.#dirty) return;
		this.#dirty = false;

		this.#renderer.draw(this.#camera, this.#viewport);
		this.#labels.draw(this.#camera, this.#viewport, this.#positions, this.#currentSpatial, this.#highlight, this.#selection,
			this.#hovered, this.#renderer.maxPointSize / (2 * this.#viewport.pixelRatio), holdNames);
	};
}
