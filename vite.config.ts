import { defineConfig } from "vite";
import { graphSnapshot } from "./scripts/graphSnapshot.ts";

export default defineConfig({
	base: "/MGPUsersGraph/",
	plugins: [graphSnapshot()],
	worker: { format: "es" },
	build: {
		outDir: "docs",
		target: "esnext",
		sourcemap: true,
		modulePreload: { polyfill: false },
	},
});
