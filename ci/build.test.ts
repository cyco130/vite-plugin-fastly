import { test, expect } from "vitest";
import path from "path";
import fs from "fs";
import { spawn } from "child_process";

const cases: Array<{
	name: string;
	fixture: "late-output" | "single-environment";
	command: string;
	wasmFile: string;
}> = [
	{
		// The fixture's plugin writes a file that the server bundle imports
		// after every environment is built.
		name: "app build with a file written after the server bundle",
		fixture: "late-output",
		command: "pnpm exec vite build --app",
		wasmFile: "dist/ssr/app.wasm",
	},
	{
		name: "build of one environment",
		fixture: "single-environment",
		command: "pnpm exec vite build --ssr",
		wasmFile: "dist/app.wasm",
	},
	{
		// Unlike the command, the function doesn't run the `buildApp` hooks.
		name: "build of one environment with Vite's build function",
		fixture: "single-environment",
		command: "pnpm exec node build.js",
		wasmFile: "dist/app.wasm",
	},
];

test.each(cases)(
	"$name",
	async ({ fixture, command, wasmFile }) => {
		const dir = path.resolve(__dirname, "fixtures", fixture);
		await fs.promises.rm(path.resolve(dir, "dist"), {
			recursive: true,
			force: true,
		});

		const exitCode = await run(command, dir);

		expect(exitCode).toBe(0);
		expect(fs.existsSync(path.resolve(dir, wasmFile))).toBe(true);
	},
	60_000,
);

function run(command: string, cwd: string): Promise<number | null> {
	const cp = spawn(command, {
		shell: true,
		stdio: "inherit",
		cwd,
		env: { ...process.env, NODE_ENV: "production" },
	});

	return new Promise((resolve, reject) => {
		cp.on("error", reject);
		cp.on("exit", resolve);
	});
}
