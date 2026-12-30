// MGP1 (inside gzip): a little-endian header, XY int16 pairs scaled by the
// header's float32, uint16/uint32 link endpoints, then UTF-8 JSON metadata.
export const SNAPSHOT_MAGIC = 0x3150474d;
export const HEADER_BYTES = 16;
export const SHORT_INDEX_LIMIT = 0x10000;

export interface SourceNode {
	n: string;
	e?: number;
	t?: string[];
	k?: number;
}

// graph.json lists the page receiving a backlink first and the linking page second.
export type Backlink = [page: number, linkingPage: number];

export interface GraphSource {
	d: SourceNode[];
	l: Backlink[];
}

export type NodeMetadata = [name: string, color: number, tags?: string[]];

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}
