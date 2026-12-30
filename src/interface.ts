import { TAG_COLORS, tagLabel } from "./config.ts";
import type { Graph } from "./graph-data.ts";
import type { UserInfo } from "./user-data.ts";

export function element<T extends HTMLElement>(selector: string, kind: new () => T): T {
	const node = document.querySelector(selector);
	if (!(node instanceof kind)) throw new Error(`页面缺少 ${selector}`);
	return node;
}

export interface TagActions {
	toggle: (tag: string) => void;
	hover: (tag: string | null) => void;
}

export function tagButton(tag: string, className: string, actions: TagActions): HTMLButtonElement {
	const button = document.createElement("button");
	button.className = className;
	button.type = "button";
	button.textContent = tagLabel(tag);
	button.dataset.tag = tag;
	const color = TAG_COLORS.get(tag);
	if (color) button.style.setProperty("--tag-color", color);
	button.addEventListener("click", () => actions.toggle(tag));
	button.addEventListener("pointerenter", event => {
		if (event.pointerType !== "touch") actions.hover(tag);
	});
	button.addEventListener("pointerleave", () => actions.hover(null));
	return button;
}

export function updateTag(button: HTMLButtonElement, selected: ReadonlySet<string>): void {
	const tag = button.dataset.tag!;
	const active = selected.has(tag);
	button.setAttribute("aria-pressed", String(active));
	button.title = `${active ? "移除" : "添加"}标签：${tagLabel(tag)}`;
}

type InfoState =
	| { kind: "idle" }
	| { kind: "ready"; info: UserInfo }
	| { kind: "loading"; previous: UserInfo | null }
	| { kind: "error"; previous: UserInfo | null; message: string };

interface DetailSession {
	name: string;
	abort: AbortController;
	info: InfoState;
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
	year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});
const numberFormat = new Intl.NumberFormat("zh-CN");

function displayDate(value: string): string {
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? value : dateFormat.format(date).replaceAll("/", "-");
}

function infoRow(label: string, value: string): HTMLDivElement {
	const row = document.createElement("div");
	row.className = "info-item";
	const title = document.createElement("strong");
	title.textContent = label;
	row.append(title, " ", value);
	return row;
}

export class DetailPanel {
	readonly #panel = element("#node-detail-panel", HTMLElement);
	readonly #title = element("#node-title", HTMLHeadingElement);
	readonly #incoming = element("#node-incoming", HTMLElement);
	readonly #outgoing = element("#node-outgoing", HTMLElement);
	readonly #qq = element("#node-qq", HTMLElement);
	readonly #qqField = element("#qq-field", HTMLElement);
	readonly #tags = element("#tags", HTMLElement);
	readonly #userInfo = element("#user-info", HTMLElement);
	readonly #notice = element("#user-info-status", HTMLParagraphElement);
	readonly #load = element("#load-user-info-btn", HTMLButtonElement);
	readonly #link = element("#user-page-link", HTMLAnchorElement);
	readonly #actions: TagActions;
	#tagButtons: HTMLButtonElement[] = [];
	#session: DetailSession | null = null;
	#displayed: UserInfo | null = null;

	constructor(actions: TagActions) {
		this.#actions = actions;
		element("#close-detail", HTMLButtonElement).addEventListener("click", () => this.close());
		this.#load.addEventListener("click", () => void this.#loadUser());
		this.#panel.addEventListener("keydown", event => {
			if (event.key === "Escape") this.close();
		});
	}

	show(graph: Graph, id: number, selected: ReadonlySet<string>): void {
		const [name, , tags] = graph.nodes[id];
		this.#session?.abort.abort();
		this.#actions.hover(null);
		const session: DetailSession = { name, abort: new AbortController(), info: { kind: "idle" } };
		this.#session = session;

		this.#title.textContent = name;
		this.#incoming.textContent = numberFormat.format(graph.incoming[id]);
		this.#outgoing.textContent = numberFormat.format(graph.outgoing[id]);
		this.#qqField.hidden = true;
		this.#tagButtons = (tags ?? []).map(tag => tagButton(tag, "tag", this.#actions));
		this.#tags.replaceChildren(...(this.#tagButtons.length ? this.#tagButtons : ["没有标签"]));
		this.updateTags(selected);
		const userPage = new URL(`https://mzh.moegirl.org.cn/User:${encodeURIComponent(name)}`);
		userPage.search = new URLSearchParams({
			utm_medium: "referral", utm_source: "萌娘百科用户连接图", utm_content: location.href,
		}).toString();
		this.#link.href = userPage.href;
		this.#panel.hidden = false;
		this.#renderInfo(session.info);
		void this.#readDetails(session);
	}

	close(): void {
		this.#session?.abort.abort();
		this.#session = null;
		this.#panel.hidden = true;
		this.#actions.hover(null);
	}

	updateTags(selected: ReadonlySet<string>): void {
		for (const button of this.#tagButtons) updateTag(button, selected);
	}

	async #readDetails(session: DetailSession): Promise<void> {
		try {
			const data = await import("./user-data.ts");
			if (session !== this.#session) return;
			void data.qqNumber(session.name).then(qq => {
				if (session !== this.#session || qq === null) return;
				this.#qq.textContent = String(qq);
				this.#qqField.hidden = false;
			});
			const info = await data.cachedUser(session.name);
			if (session !== this.#session || session.info.kind !== "idle" || !info) return;
			session.info = { kind: "ready", info };
			this.#renderInfo(session.info);
		} catch {
			// The explicit refresh action can retry loading the module and API.
		}
	}

	async #loadUser(): Promise<void> {
		const session = this.#session;
		if (!session || session.info.kind === "loading") return;
		const previous = session.info.kind === "ready" ? session.info.info
			: session.info.kind === "error" ? session.info.previous : null;
		session.info = { kind: "loading", previous };
		this.#renderInfo(session.info);
		try {
			const data = await import("./user-data.ts");
			if (session !== this.#session) return;
			const info = await data.fetchUser(session.name, session.abort.signal);
			if (session !== this.#session) return;
			session.info = { kind: "ready", info };
		} catch (error) {
			if (session !== this.#session) return;
			let message = "加载用户信息失败，请重试。";
			if (error instanceof DOMException && error.name === "TimeoutError") message = "获取用户信息超时，请重试。";
			else if (error instanceof Error && error.message.startsWith("萌娘百科")) message = error.message;
			session.info = { kind: "error", previous, message };
		}
		this.#renderInfo(session.info);
	}

	#renderInfo(state: InfoState): void {
		const info = state.kind === "ready" ? state.info : state.kind === "idle" ? null : state.previous;
		const loading = state.kind === "loading";
		this.#load.disabled = loading;
		this.#load.setAttribute("aria-busy", String(loading));
		this.#load.textContent = loading ? "正在加载…" : info ? "获取最新信息" : "加载更多信息";
		this.#notice.hidden = state.kind !== "error";
		this.#notice.textContent = state.kind === "error" ? state.message : "";
		if (info === this.#displayed) return;
		this.#displayed = info;
		this.#userInfo.hidden = !info;
		if (!info) {
			this.#userInfo.replaceChildren();
			return;
		}

		const rows = [infoRow("编辑数：", numberFormat.format(info.editcount))];
		if (info.registration) rows.push(infoRow("注册时间：", displayDate(info.registration)));
		if (info.gender) rows.push(infoRow("性别：", info.gender));
		if (info.groups.length > 0) {
			const row = infoRow("用户组：", "");
			const groups = document.createElement("div");
			groups.className = "user-groups";
			for (const group of info.groups) {
				const badge = document.createElement("span");
				badge.className = "user-group";
				badge.textContent = group;
				groups.append(badge);
			}
			row.append(groups);
			rows.push(row);
		}
		if (info.blockinfo) {
			const block = infoRow("被封禁", "");
			block.classList.add("blocked");
			const explanation = document.createElement("div");
			explanation.className = "block-info";
			const { blockedby, blockreason, blockexpiry } = info.blockinfo;
			explanation.append(
				infoRow("封禁者：", blockedby),
				infoRow("原因：", blockreason),
				infoRow("到期：", ["infinite", "indefinite", "infinity"].includes(blockexpiry) ? "无期限" : displayDate(blockexpiry)),
			);
			block.append(explanation);
			rows.push(block);
		}
		this.#userInfo.replaceChildren(...rows);
	}
}
