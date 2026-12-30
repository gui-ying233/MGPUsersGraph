import { TAG_COLORS } from "./config.ts";
import { readGraph, type Graph } from "./graph-data.ts";
import { GraphView } from "./graph-view.ts";
import { DetailPanel, element, tagButton, updateTag, type TagActions } from "./interface.ts";
import { prepareGraphics, type Graphics } from "./webgl.ts";
import "./index.css";

type AppState =
	| { kind: "loading" }
	| { kind: "error"; message: string }
	| { kind: "ready"; graph: Graph; view: GraphView };

const canvas = element("#graph-canvas", HTMLCanvasElement);
const labels = element(".graph-labels", HTMLCanvasElement);
const controls = element("#search-panel", HTMLElement);
const search = element(".search-input", HTMLInputElement);
const filters = element(".tag-filters", HTMLElement);
const clear = element(".clear-filters-btn", HTMLButtonElement);
const center = element("#center-graph", HTMLButtonElement);
const status = element("#graph-status", HTMLParagraphElement);
const retry = element("#retry-graph", HTMLButtonElement);
const snapshot = element("#graph-snapshot", HTMLLinkElement);

let state: AppState = { kind: "loading" };
let selectedTags = new Set<string>();
let tagButtons: HTMLButtonElement[] = [];
let frame: number | null = null;
let appliedKey: string | null = null;
let visible = 0;
let graphicsNotice: string | null = null;
let graphics: Promise<Graphics> | undefined;

const tagActions: TagActions = {
	toggle(tag) {
		if (!selectedTags.delete(tag)) selectedTags.add(tag);
		scheduleFilter();
	},
	hover(tag) {
		if (state.kind === "ready") state.view.highlightTag(tag);
	},
};
const detail = new DetailPanel(tagActions);

function readUrl(): void {
	const params = new URLSearchParams(location.search);
	search.value = params.get("search") ?? "";
	selectedTags = new Set((params.get("tags") ?? "").split(",").filter(Boolean));
	if (state.kind === "ready") validateTags(state.graph);
}

function validateTags(graph: Graph): void {
	for (const tag of selectedTags) {
		if (!graph.byTag.has(tag)) selectedTags.delete(tag);
	}
}

function writeUrl(query: string): void {
	const url = new URL(location.href);
	if (query) url.searchParams.set("search", query);
	else url.searchParams.delete("search");
	if (selectedTags.size) url.searchParams.set("tags", [...selectedTags].join(","));
	else url.searchParams.delete("tags");
	if (url.href !== location.href) history.replaceState(history.state, "", url);
}

function mountTags(graph: Graph): void {
	const tags = [...TAG_COLORS.keys()].filter(tag => graph.byTag.has(tag));
	for (const tag of graph.byTag.keys()) {
		if (!TAG_COLORS.has(tag)) tags.push(tag);
	}
	tagButtons = tags.map(tag => tagButton(tag, "tag-filter", tagActions));
	filters.replaceChildren(...tagButtons);
	filters.hidden = tagButtons.length === 0;
}

function updateNotice(): void {
	let message = graphicsNotice;
	if (state.kind === "loading") message = "正在加载图表数据…";
	else if (state.kind === "error") message = `图表加载失败：${state.message}`;
	else if (!message && !visible) {
		message = search.value.trim() ? "未找到该用户，请输入完整用户名。" : "没有符合条件的节点。";
	}
	status.hidden = !message;
	status.textContent = message ?? "";
	retry.hidden = state.kind !== "error";
	center.disabled = state.kind !== "ready" || visible === 0;
}

function applyFilter(): void {
	frame = null;
	if (state.kind !== "ready") return;
	const query = search.value.trim();
	const key = JSON.stringify([query, [...selectedTags]]);
	if (appliedKey === key) return;
	appliedKey = key;

	writeUrl(query);
	for (const button of tagButtons) updateTag(button, selectedTags);
	detail.updateTags(selectedTags);
	clear.hidden = selectedTags.size === 0;
	clear.setAttribute("aria-label", `清除筛选（当前选中 ${selectedTags.size} 个标签）`);

	const selection = state.graph.select(query, selectedTags);
	visible = selection.nodes.length;
	state.view.setSelection(selection);
	updateNotice();
}

function scheduleFilter(): void {
	frame ??= requestAnimationFrame(applyFilter);
}

async function fetchGraph(reloading: boolean): Promise<Graph> {
	const response = await fetch(snapshot.href, {
		cache: reloading ? "reload" : "default",
		priority: "high",
		signal: AbortSignal.timeout(import.meta.env.DEV ? 120_000 : 25_000),
	});
	if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
	const stream = response.body.pipeThrough(new DecompressionStream("gzip"));
	return readGraph(await new Response(stream).arrayBuffer());
}

async function loadGraph(reloading = false): Promise<void> {
	state = { kind: "loading" };
	updateNotice();
	try {
		const download = fetchGraph(reloading);
		graphics ??= prepareGraphics(canvas).catch((error: unknown) => {
			graphics = undefined;
			throw error;
		});
		const [graph, prepared] = await Promise.all([download, graphics]);
		const view = new GraphView(canvas, labels, controls, graph, prepared, {
			select: id => detail.show(graph, id, selectedTags),
			focus: id => {
				search.value = graph.nodes[id][0];
				scheduleFilter();
			},
			renderStatus: message => {
				graphicsNotice = message;
				updateNotice();
			},
		});
		state = { kind: "ready", graph, view };
		validateTags(graph);
		mountTags(graph);
		if (frame !== null) cancelAnimationFrame(frame);
		applyFilter();
	} catch (error) {
		state = { kind: "error", message: error instanceof Error ? error.message : String(error) };
		updateNotice();
	}
}

readUrl();
search.addEventListener("input", event => {
	if (!(event instanceof InputEvent) || !event.isComposing) scheduleFilter();
});
search.addEventListener("compositionend", scheduleFilter);
element("#search-form", HTMLFormElement).addEventListener("submit", event => {
	event.preventDefault();
	if (state.kind !== "ready") return;
	const id = state.graph.byName.get(search.value.trim());
	if (id !== undefined) {
		if (frame !== null) cancelAnimationFrame(frame);
		applyFilter();
		detail.show(state.graph, id, selectedTags);
	}
});
clear.addEventListener("click", () => {
	selectedTags.clear();
	scheduleFilter();
});
center.addEventListener("click", () => {
	if (state.kind === "ready") state.view.fit();
});
retry.addEventListener("click", () => void loadGraph(true));
addEventListener("popstate", () => {
	readUrl();
	scheduleFilter();
});

void loadGraph();
