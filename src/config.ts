const tagLabels = new Map<string, string>([
	["staff", "STAFF"],
	["bureaucrat", "行政员"],
	["checkuser", "用户查核员"],
	["suppress", "监督员"],
	["sysop", "管理员"],
	["interface-admin", "界面管理员"],
	["patroller", "维护姬"],
	["honoredmaintainer", "荣誉维护人员"],
	["techeditor", "技术编辑员"],
	["file-maintainer", "文件维护员"],
	["bot", "机器人"],
	["flood", "机器用户"],
	["ipblock-exempt", "IP封禁豁免者"],
	["extendedconfirmed", "延伸确认用户"],
	["manually-confirmed", "手动确认用户"],
	["goodeditor", "优质编辑者"],
	["special-contributor", "特殊贡献者"],
	["autoconfirmed", "自动确认用户"],
	["push-subscription-manager", "推送订阅管理员"],
	["user", "用户"],
	["abuse", "永久封禁"],
]);

export const TAG_COLORS: ReadonlyMap<string, string> = new Map([
	["staff", "#198754"],
	["bureaucrat", "#6610F2"],
	["checkuser", "#673AB7"],
	["suppress", "#9C27B0"],
	["sysop", "#EC407A"],
	["interface-admin", "#F55B42"],
	["patroller", "#F77F38"],
	["honoredmaintainer", "#FEBD45"],
	["techeditor", "#3F51B5"],
	["file-maintainer", "#039BE5"],
	["bot", "#1E88E5"],
	["flood", "#1E88E5"],
	["goodeditor", "#1AA179"],
	["special-contributor", "#595C5F"],
	["abuse", "#808080"],
]);

// The order is part of graph.json's on-disk format. Append new colors.
export const NODE_COLORS: readonly string[] = [
	"#eceff4", "#198754", "#6610F2", "#673AB7", "#9C27B0",
	"#EC407A", "#F55B42", "#F77F38", "#FEBD45", "#3F51B5",
	"#039BE5", "#1E88E5", "#1AA179", "#595C5F", "#808080",
];

export function tagLabel(tag: string): string {
	return tagLabels.get(tag) ?? tag;
}
