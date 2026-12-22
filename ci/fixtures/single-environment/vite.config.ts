import type { UserConfig } from "vite";
import { fastly } from "vite-plugin-fastly";

export default {
	appType: "custom",
	environments: {
		ssr: {
			build: {
				rolldownOptions: {
					input: "src/entry.fastly.ts",
				},
			},
		},
	},
	plugins: [fastly()],
} satisfies UserConfig;
