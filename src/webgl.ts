import { NODE_COLORS } from "./config.ts";
import type { Graph, GraphHighlight, GraphSelection } from "./graph-data.ts";

export interface Camera {
	x: number;
	y: number;
	scale: number;
}

export interface Viewport {
	width: number;
	height: number;
	pixelRatio: number;
}

const cameraShader = `
	uniform vec2 u_viewport;
	uniform vec3 u_camera;
	layout(location = 0) in vec2 a_position;
	vec4 project() {
		vec2 screen = a_position * u_camera.z + u_camera.xy;
		return vec4(screen / u_viewport * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
	}
`;

const edgeVertex = `#version 300 es
	${cameraShader}
	void main() { gl_Position = project(); }
`;
const edgeFragment = `#version 300 es
	precision mediump float;
	uniform float u_opacity;
	out vec4 color;
	void main() { color = vec4(1.0, 1.0, 1.0, u_opacity); }
`;

const pointVertex = `#version 300 es
	${cameraShader}
	layout(location = 1) in vec3 a_color;
	layout(location = 2) in float a_radius;
	layout(location = 3) in float a_highlight;
	uniform float u_pixelRatio;
	uniform float u_maxPointSize;
	uniform bool u_dim;
	out vec3 v_color;
	out float v_opacity;
	out float v_softness;
	void main() {
		gl_Position = project();
		float size = 2.0 * a_radius * u_camera.z * u_pixelRatio;
		gl_PointSize = clamp(size, 2.0, u_maxPointSize);
		v_softness = min(0.8, 1.4 / gl_PointSize);
		v_opacity = clamp(size / 2.0, 0.42, 1.0) * (u_dim && a_highlight == 0.0 ? 0.1 : 1.0);
		v_color = a_color;
	}
`;
const pointFragment = `#version 300 es
	precision mediump float;
	in vec3 v_color;
	in float v_opacity;
	in float v_softness;
	out vec4 color;
	void main() {
		float distance = 2.0 * length(gl_PointCoord - vec2(0.5));
		float coverage = 1.0 - smoothstep(1.0 - v_softness, 1.0, distance);
		color = vec4(v_color, v_opacity * coverage);
	}
`;

function program(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
	const compile = (stage: GLenum, source: string): WebGLShader => {
		const shader = gl.createShader(stage);
		if (!shader) throw new Error("无法创建图谱着色器");
		gl.shaderSource(shader, source);
		gl.compileShader(shader);
		return shader;
	};

	const vertexShader = compile(gl.VERTEX_SHADER, vertex);
	const fragmentShader = compile(gl.FRAGMENT_SHADER, fragment);
	const result = gl.createProgram();
	if (!result) throw new Error("无法创建图谱渲染程序");
	gl.attachShader(result, vertexShader);
	gl.attachShader(result, fragmentShader);
	gl.linkProgram(result);
	gl.deleteShader(vertexShader);
	gl.deleteShader(fragmentShader);
	return result;
}

export interface Graphics {
	gl: WebGL2RenderingContext;
	edge: WebGLProgram;
	point: WebGLProgram;
}

export async function prepareGraphics(canvas: HTMLCanvasElement): Promise<Graphics> {
	const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false });
	if (!gl) throw new Error("无法初始化 WebGL 2 图谱画布");
	const parallel = gl.getExtension("KHR_parallel_shader_compile");
	const edge = program(gl, edgeVertex, edgeFragment);
	const point = program(gl, pointVertex, pointFragment);
	if (parallel) {
		while (!gl.isContextLost() && (!gl.getProgramParameter(edge, parallel.COMPLETION_STATUS_KHR) ||
			!gl.getProgramParameter(point, parallel.COMPLETION_STATUS_KHR))) {
			await new Promise<number>(requestAnimationFrame);
		}
	}
	if (!gl.getProgramParameter(edge, gl.LINK_STATUS) || !gl.getProgramParameter(point, gl.LINK_STATUS)) {
		throw new Error("图谱渲染程序链接失败");
	}
	return { gl, edge, point };
}

export class GraphRenderer {
	readonly maxPointSize: number;
	readonly #gl: WebGL2RenderingContext;
	readonly #graph: Graph;
	readonly #edge: WebGLProgram;
	readonly #point: WebGLProgram;
	readonly #edgeView: WebGLUniformLocation | null;
	readonly #edgeCamera: WebGLUniformLocation | null;
	readonly #opacity: WebGLUniformLocation | null;
	readonly #pointView: WebGLUniformLocation | null;
	readonly #pointCamera: WebGLUniformLocation | null;
	readonly #pixelRatio: WebGLUniformLocation | null;
	readonly #dim: WebGLUniformLocation | null;
	readonly #positionBuffer: WebGLBuffer;
	readonly #highlightMask: WebGLBuffer;
	readonly #fullEdges: WebGLBuffer;
	readonly #visibleEdges: WebGLBuffer;
	readonly #visibleNodes: WebGLBuffer;
	readonly #highlightEdges: WebGLBuffer;
	#selection: GraphSelection;
	#highlightCount = 0;
	#hasHighlight = false;

	constructor({ gl, edge, point }: Graphics, graph: Graph) {
		this.#gl = gl;
		this.#graph = graph;
		this.#selection = graph.full;
		const pointRange = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as Float32Array;
		this.maxPointSize = pointRange[1];
		this.#edge = edge;
		this.#point = point;
		this.#edgeView = gl.getUniformLocation(edge, "u_viewport");
		this.#edgeCamera = gl.getUniformLocation(edge, "u_camera");
		this.#opacity = gl.getUniformLocation(edge, "u_opacity");
		this.#pointView = gl.getUniformLocation(point, "u_viewport");
		this.#pointCamera = gl.getUniformLocation(point, "u_camera");
		this.#pixelRatio = gl.getUniformLocation(point, "u_pixelRatio");
		this.#dim = gl.getUniformLocation(point, "u_dim");

		gl.clearColor(46 / 255, 52 / 255, 64 / 255, 1);
		gl.enable(gl.BLEND);
		gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
		gl.useProgram(point);
		gl.uniform1f(gl.getUniformLocation(point, "u_maxPointSize"), this.maxPointSize);

		const vao = gl.createVertexArray();
		gl.bindVertexArray(vao);

		const palette = NODE_COLORS.map(hex => Number.parseInt(hex.slice(1), 16));
		const colors = new Uint8Array(graph.nodes.length * 3);
		for (let id = 0; id < graph.nodes.length; id++) {
			const value = palette[graph.nodes[id][1]];
			colors[id * 3] = value >> 16;
			colors[id * 3 + 1] = value >> 8;
			colors[id * 3 + 2] = value;
		}

		this.#positionBuffer = this.#attribute(0, 2, gl.FLOAT, false, graph.positions, gl.DYNAMIC_DRAW);
		this.#attribute(1, 3, gl.UNSIGNED_BYTE, true, colors, gl.STATIC_DRAW);
		this.#attribute(2, 1, gl.FLOAT, false, graph.radii, gl.STATIC_DRAW);
		this.#highlightMask = this.#attribute(3, 1, gl.UNSIGNED_BYTE, false, new Uint8Array(graph.nodes.length), gl.DYNAMIC_DRAW);

		this.#fullEdges = this.#buffer();
		this.#visibleEdges = this.#buffer();
		this.#visibleNodes = this.#buffer();
		this.#highlightEdges = this.#buffer();
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.#fullEdges);
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, graph.full.edges, gl.STATIC_DRAW);
	}

	#buffer(): WebGLBuffer {
		const result = this.#gl.createBuffer();
		if (!result) throw new Error("无法创建图谱 GPU 缓冲区");
		return result;
	}

	#attribute(location: number, size: number, type: GLenum, normalized: boolean, data: BufferSource, usage: GLenum): WebGLBuffer {
		const gl = this.#gl;
		const buffer = this.#buffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
		gl.bufferData(gl.ARRAY_BUFFER, data, usage);
		gl.enableVertexAttribArray(location);
		gl.vertexAttribPointer(location, size, type, normalized, 0, 0);
		return buffer;
	}

	resize(width: number, height: number): void {
		this.#gl.viewport(0, 0, width, height);
	}

	setSelection(selection: GraphSelection): void {
		this.#selection = selection;
		if (selection === this.#graph.full) return;
		const gl = this.#gl;
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.#visibleNodes);
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, selection.nodes, gl.DYNAMIC_DRAW);
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.#visibleEdges);
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, selection.edges, gl.DYNAMIC_DRAW);
	}

	setHighlight(highlight: GraphHighlight | null): void {
		this.#hasHighlight = highlight !== null;
		this.#highlightCount = highlight?.edges.length ?? 0;
		if (!highlight) return;
		const gl = this.#gl;
		gl.bindBuffer(gl.ARRAY_BUFFER, this.#highlightMask);
		gl.bufferSubData(gl.ARRAY_BUFFER, 0, highlight.mask);
		if (!this.#highlightCount) return;
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.#highlightEdges);
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, highlight.edges, gl.DYNAMIC_DRAW);
	}

	setPositions(positions: Graph["positions"]): void {
		const gl = this.#gl;
		gl.bindBuffer(gl.ARRAY_BUFFER, this.#positionBuffer);
		gl.bufferSubData(gl.ARRAY_BUFFER, 0, positions);
	}

	moveNode(id: number, positions: Graph["positions"]): void {
		const gl = this.#gl;
		gl.bindBuffer(gl.ARRAY_BUFFER, this.#positionBuffer);
		gl.bufferSubData(gl.ARRAY_BUFFER, id * 8, positions, id * 2, 2);
	}

	draw(camera: Camera, { width, height, pixelRatio }: Viewport): void {
		const gl = this.#gl;
		gl.clear(gl.COLOR_BUFFER_BIT);
		const { nodes, edges } = this.#selection;
		const full = this.#selection === this.#graph.full;

		if (edges.length) {
			gl.useProgram(this.#edge);
			gl.uniform2f(this.#edgeView, width, height);
			gl.uniform3f(this.#edgeCamera, camera.x, camera.y, camera.scale);
			const density = Math.min(1, Math.sqrt(11_000 / edges.length));
			const baseOpacity = Math.min(0.13, 0.009 + 0.025 * camera.scale) * density;
			gl.uniform1f(this.#opacity, this.#hasHighlight ? baseOpacity * 0.6 : baseOpacity);
			gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, full ? this.#fullEdges : this.#visibleEdges);
			gl.drawElements(gl.LINES, edges.length, edges.BYTES_PER_ELEMENT === 2 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, 0);

			if (this.#highlightCount) {
				gl.uniform1f(this.#opacity, Math.min(0.85, 0.20 + 0.22 * camera.scale));
				gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.#highlightEdges);
				gl.drawElements(gl.LINES, this.#highlightCount, gl.UNSIGNED_INT, 0);
			}
		}

		gl.useProgram(this.#point);
		gl.uniform2f(this.#pointView, width, height);
		gl.uniform3f(this.#pointCamera, camera.x, camera.y, camera.scale);
		gl.uniform1f(this.#pixelRatio, pixelRatio);
		gl.uniform1i(this.#dim, Number(this.#hasHighlight));
		if (full) gl.drawArrays(gl.POINTS, 0, nodes.length);
		else if (nodes.length > 0) {
			gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.#visibleNodes);
			gl.drawElements(gl.POINTS, nodes.length, gl.UNSIGNED_INT, 0);
		}
	}
}
