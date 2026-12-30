import { tagLabel } from "./config.ts";
import { isRecord, isStringArray } from "./graph-format.ts";

export interface UserInfo {
	username: string;
	editcount: number;
	registration: string;
	groups: string[];
	gender: string | null;
	blockinfo: {
		blockedby: string;
		blockreason: string;
		blockexpiry: string;
	} | null;
	timestamp: number;
}

const CACHE_AGE = 7 * 24 * 60 * 60 * 1000;
const STORE = "users";
const WIKI_API = "https://mzh.moegirl.org.cn/api.php";
const QQ_URL = "https://testingcf.jsdelivr.net/gh/gui-ying233/QQHash@main/QQHash.json";
const genderLabels = new Map([["male", "男"], ["female", "女"], ["unknown", "未知"]]);
let cache: Promise<IDBDatabase> | undefined;
let qqData: Promise<unknown> | undefined;

function database(): Promise<IDBDatabase> {
	cache ??= new Promise<IDBDatabase>((resolve, reject) => {
		const open = indexedDB.open("MGPUsersGraph", 1);
		open.onupgradeneeded = () => {
			if (!open.result.objectStoreNames.contains(STORE)) {
				open.result.createObjectStore(STORE, { keyPath: "username" });
			}
		};
		open.onsuccess = () => {
			const db = open.result;
			db.onversionchange = () => {
				db.close();
				cache = undefined;
			};
			resolve(db);
		};
		open.onerror = () => reject(open.error);
	}).catch((error: unknown) => {
		cache = undefined;
		throw error;
	});
	return cache;
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function blockInfo(value: Record<string, unknown>): UserInfo["blockinfo"] {
	const blockedby = text(value.blockedby);
	return blockedby ? {
		blockedby, blockreason: text(value.blockreason), blockexpiry: text(value.blockexpiry),
	} : null;
}

export async function cachedUser(username: string): Promise<UserInfo | null> {
	try {
		const db = await database();
		return await new Promise<UserInfo | null>((resolve, reject) => {
			const request = db.transaction(STORE).objectStore(STORE).get(username);
			request.onerror = () => reject(request.error);
			request.onsuccess = () => {
				const value: unknown = request.result;
				if (!isRecord(value) || typeof value.timestamp !== "number" || Date.now() - value.timestamp >= CACHE_AGE ||
					typeof value.editcount !== "number" || !isStringArray(value.groups)) {
					resolve(null);
					return;
				}

				resolve({
					username, timestamp: value.timestamp, editcount: value.editcount, groups: value.groups,
					registration: text(value.registration), gender: text(value.gender) || null,
					blockinfo: isRecord(value.blockinfo) ? blockInfo(value.blockinfo) : null,
				});
			};
		});
	} catch {
		return null;
	}
}

async function storeUser(user: UserInfo): Promise<void> {
	try {
		const db = await database();
		const transaction = db.transaction(STORE, "readwrite");
		transaction.objectStore(STORE).put(user);
	} catch {
		// The panel remains usable when IndexedDB is unavailable.
	}
}

export async function fetchUser(username: string, signal: AbortSignal): Promise<UserInfo> {
	const response = await fetch(WIKI_API, {
		method: "POST",
		body: new URLSearchParams({
			action: "query",
			format: "json",
			list: "users",
			utf8: "1",
			formatversion: "2",
			usprop: "blockinfo|editcount|registration|groups|gender",
			ususers: username,
			origin: "*",
		}),
		signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
	});
	if (!response.ok) throw new Error(`萌娘百科请求失败（HTTP ${response.status}）`);

	const value: unknown = await response.json();
	const query = isRecord(value) ? value.query : null;
	const entry: unknown = isRecord(query) && Array.isArray(query.users) ? query.users[0] : null;
	if (!isRecord(entry) || typeof entry.name !== "string" || Object.hasOwn(entry, "missing") || Object.hasOwn(entry, "invalid")) {
		throw new Error("萌娘百科没有返回该用户的资料");
	}

	const gender = text(entry.gender);
	const user: UserInfo = {
		username,
		editcount: typeof entry.editcount === "number" ? entry.editcount : 0,
		registration: text(entry.registration),
		gender: gender ? genderLabels.get(gender) ?? gender : null,
		groups: isStringArray(entry.groups) ? entry.groups.filter(group => group !== "*").map(tagLabel) : [],
		blockinfo: blockInfo(entry),
		timestamp: Date.now(),
	};
	void storeUser(user);
	return user;
}

export async function qqNumber(username: string): Promise<number | null> {
	try {
		qqData ??= (async (): Promise<unknown> => {
			const response = await fetch(QQ_URL, { priority: "low", signal: AbortSignal.timeout(12_000) });
			if (!response.ok) throw new Error(`QQ 数据请求失败（HTTP ${response.status}）`);
			const result: unknown = await response.json();
			if (!isRecord(result)) throw new Error("QQ 数据格式错误");
			return result;
		})().catch((error: unknown) => {
			qqData = undefined;
			throw error;
		});
		const table = await qqData;
		const entry = isRecord(table) && Object.hasOwn(table, username) ? table[username] : null;
		return isRecord(entry) && typeof entry.Q === "number" && Number.isSafeInteger(entry.Q) && entry.Q > 0 ? entry.Q : null;
	} catch {
		return null;
	}
}
