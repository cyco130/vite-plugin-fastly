import type { Plugin, UserConfig } from "vite";
import { fastly } from "vite-plugin-fastly";
import fs from "node:fs";
import path from "node:path";

export default {
	appType: "custom",
	environments: {
		client: {
			build: {
				outDir: "dist/client",
				rolldownOptions: {
					input: "src/entry.client.ts",
				},
			},
		},
		ssr: {
			build: {
				outDir: "dist/ssr",
				rolldownOptions: {
					input: "src/entry.fastly.ts",
				},
			},
		},
	},
	plugins: [fastly(), lateOutput()],
} satisfies UserConfig;

// Stands in for a framework that finishes the server's output after the
// server bundle is written: the server entry imports "./late.js", which
// only exists once every environment has been built.
function lateOutput(): Plugin {
	return {
		name: "late-output",

		resolveId: {
			filter: { id: /^\.\/late\.js$/ },
			handler(id) {
				return { id, external: true };
			},
		},

		async buildApp(builder) {
			const ssr = builder.environments.ssr!;
			await builder.build(ssr);
			await builder.build(builder.environments.client!);
			await fs.promises.writeFile(
				path.resolve(ssr.config.root, ssr.config.build.outDir, "late.js"),
				`export default "late";\n`,
			);
		},
	};
}
