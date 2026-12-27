import { defineConfig } from "oxlint";
import config from "@cyco130/oxlint-config/node";

export default defineConfig({
	extends: [config],
	ignorePatterns: ["tsdown.config.ts", "lint-staged.config.mjs", "types.d.ts"],
});
