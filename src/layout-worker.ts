/// <reference lib="webworker" />
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type Simulation } from "d3-force";
import type { DragFrame, LayoutCommand, LayoutRequest, LayoutResult, StartLayoutDrag } from "./filtered-layout.ts";

interface LayoutNode {
	x: number;
	y: number;
	radius: number;
	vx: number;
	vy: number;
	fx: number | null;
	fy: number | null;
}

interface LayoutLink {
	source: number | LayoutNode;
	target: number | LayoutNode;
}

type Phase =
	| { kind: "arranging" }
	| { kind: "idle" }
	| { kind: "dragging"; drag: number; node: LayoutNode }
	| { kind: "cooling"; drag: number };

interface LayoutJob {
	id: number;
	nodes: LayoutNode[];
	simulation: Simulation<LayoutNode, LayoutLink>;
	phase: Phase;
	frame: number | null;
	lastTick: number;
	frameBuffer: Float32Array<ArrayBuffer> | null | undefined;
}

const worker = globalThis as unknown as DedicatedWorkerGlobalScope;
let active: LayoutJob | null = null;

function createJob(request: LayoutRequest): LayoutJob {
	const { positions, radii, edges, id } = request;
	const count = radii.length;
	let xSum = 0;
	let ySum = 0;
	let left = Infinity;
	let top = Infinity;
	let right = -Infinity;
	let bottom = -Infinity;
	for (let i = 0; i < positions.length; i += 2) {
		const x = positions[i];
		const y = positions[i + 1];
		xSum += x;
		ySum += y;
		left = Math.min(left, x);
		right = Math.max(right, x);
		top = Math.min(top, y);
		bottom = Math.max(bottom, y);
	}

	const centerX = xSum / count;
	const centerY = ySum / count;
	const span = Math.max(1, right - left, bottom - top);
	const initialScale = Math.min(1, (40 + 18 * Math.sqrt(count)) / span);
	const nodes: LayoutNode[] = Array.from(radii, (radius, i) => ({
		x: centerX + (positions[i * 2] - centerX) * initialScale,
		y: centerY + (positions[i * 2 + 1] - centerY) * initialScale,
		radius: 3 + radius,
		vx: 0, vy: 0, fx: null, fy: null,
	}));
	const links: LayoutLink[] = [];
	for (let i = 0; i < edges.length; i += 2) {
		const source = edges[i];
		const target = edges[i + 1];
		if (source !== target) links.push({ source, target });
	}

	const simulation = forceSimulation<LayoutNode, LayoutLink>(nodes).stop()
		.alphaDecay(0.06)
		.force("links", forceLink<LayoutNode, LayoutLink>(links).distance(30))
		.force("charge", forceManyBody<LayoutNode>().strength(-32).distanceMax(240).theta(1))
		.force("collision", forceCollide<LayoutNode>(node => node.radius))
		.force("x", forceX<LayoutNode>(centerX).strength(0.045))
		.force("y", forceY<LayoutNode>(centerY).strength(0.045));
	return {
		id, nodes, simulation, phase: { kind: "arranging" },
		frame: null, lastTick: -Infinity, frameBuffer: undefined,
	};
}

function writePositions(nodes: readonly LayoutNode[], positions: Float32Array): void {
	for (let i = 0; i < nodes.length; i++) {
		positions[i * 2] = nodes[i].x;
		positions[i * 2 + 1] = nodes[i].y;
	}
}

function arrange(job: LayoutJob, positions: Float32Array<ArrayBuffer>): void {
	let remaining = 64;
	function step(): void {
		if (active !== job || job.phase.kind !== "arranging") return;
		// Yield between batches so a newer filter can stop the old simulation.
		const deadline = performance.now() + 6;
		do {
			job.simulation.tick();
			remaining--;
		} while (remaining > 0 && performance.now() < deadline);

		if (remaining > 0) {
			setTimeout(step, 0);
			return;
		}
		writePositions(job.nodes, positions);
		job.phase = { kind: "idle" };
		const result: LayoutResult = { kind: "arranged", id: job.id, positions };
		worker.postMessage(result, [positions.buffer]);
	}
	step();
}

function pin(node: LayoutNode, x: number, y: number): void {
	node.x = node.fx = x;
	node.y = node.fy = y;
	node.vx = node.vy = 0;
}

function scheduleMotion(job: LayoutJob): void {
	if (job.frame === null) job.frame = worker.requestAnimationFrame(now => motionFrame(job, now));
}

function motionFrame(job: LayoutJob, now: number): void {
	job.frame = null;
	const phase = job.phase;
	if (active !== job || (phase.kind !== "dragging" && phase.kind !== "cooling")) return;

	const interval = job.nodes.length > 2000 ? 30 : 15;
	if (now - job.lastTick < interval) {
		scheduleMotion(job);
		return;
	}

	job.lastTick = now;
	const deadline = performance.now() + 3;
	job.simulation.tick();
	if (performance.now() < deadline) job.simulation.tick();
	const settled = phase.kind === "cooling" && job.simulation.alpha() < 0.035;

	const positions = job.frameBuffer;
	if (positions) {
		writePositions(job.nodes, positions);
		job.frameBuffer = null;
		const result: DragFrame = {
			kind: "drag-frame", id: job.id, drag: phase.drag,
			phase: settled ? "settled" : phase.kind, positions,
		};
		worker.postMessage(result, [positions.buffer]);
		if (settled) job.phase = { kind: "idle" };
	}
	if (!settled) scheduleMotion(job);
}

function startDrag(job: LayoutJob, command: StartLayoutDrag): void {
	// A drag may interrupt the initial transition or catch another node while it cools.
	// Restart from the positions currently on screen so the graph stays under the pointer.
	for (let i = 0; i < job.nodes.length; i++) {
		const node = job.nodes[i];
		node.x = command.positions[i * 2];
		node.y = command.positions[i * 2 + 1];
		node.vx = node.vy = 0;
		node.fx = node.fy = null;
	}
	const node = job.nodes[command.node];
	pin(node, node.x, node.y);
	job.phase = { kind: "dragging", drag: command.drag, node };
	job.simulation.alpha(0.34).alphaTarget(0.28);
	job.lastTick = -Infinity;
	if (job.frameBuffer === undefined) job.frameBuffer = command.positions;
	scheduleMotion(job);
}

worker.addEventListener("message", (event: MessageEvent<LayoutCommand>) => {
	const command = event.data;
	const job = active;
	if (command.kind === "cancel" || command.kind === "layout") {
		if (job && job.frame !== null) worker.cancelAnimationFrame(job.frame);
		active = null;
		if (command.kind === "layout") {
			active = createJob(command);
			arrange(active, command.positions);
		}
		return;
	}
	if (!job || job.id !== command.id) return;

	const phase = job.phase;
	switch (command.kind) {
		case "start-drag":
			startDrag(job, command);
			break;
		case "move-drag":
			if (phase.kind === "dragging" && phase.drag === command.drag) pin(phase.node, command.x, command.y);
			break;
		case "end-drag":
			if (phase.kind === "dragging" && phase.drag === command.drag) {
				phase.node.fx = phase.node.fy = null;
				job.simulation.alphaTarget(0);
				job.phase = { kind: "cooling", drag: phase.drag };
				scheduleMotion(job);
			}
			break;
		case "recycle-frame":
			// At most one position buffer is in flight while the main thread draws.
			job.frameBuffer = command.positions;
			if (phase.kind === "dragging" || phase.kind === "cooling") scheduleMotion(job);
			break;
	}
});
