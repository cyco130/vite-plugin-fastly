import { defineConfig } from "tsdown";

export default defineConfig([
	{
		entry: { plugin: "./src/plugin/plugin.ts" },
		fixedExtension: false,
		format: ["esm"],
		platform: "node",
		target: "node22",
		sourcemap: true,
		dts: { tsc: { build: true } },
	},
	{
		entry: { runner: "./src/runner/runner.ts" },
		fixedExtension: false,
		deps: {
			neverBundle: [/^fastly:/],
		},
		format: ["esm"],
		platform: "neutral",
		target: "node22",
		sourcemap: true,
		dts: false,
	},
]);
