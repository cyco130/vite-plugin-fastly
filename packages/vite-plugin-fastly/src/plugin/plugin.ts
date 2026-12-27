import {
	createFetchableDevEnvironment,
	createIdResolver,
	type BuildEnvironment,
	type ConfigPluginContext,
	type Connect,
	type Environment,
	type HttpServer,
	type Plugin,
	type ResolvedConfig,
	type ViteBuilder,
} from "vite";
import { createProxy, type ServerOptions } from "http-proxy-3";
import type { IncomingMessage } from "node:http";
import fs from "node:fs";
import { ChildProcess, execSync, spawn } from "node:child_process";
import { launchAndTest, type LaunchAndTestCleanupFunction } from "kill-em-all";
import exposeEnvironment from "./expose-environment.ts";

const BROWSER_CONDITION_PACKAGES = /^@smithy\//;

export interface FastlyPluginOptions {
	/**
	 * A unique key to identify the plugin instance. This is required if you
	 * have multiple Fastly plugin instances in the same Vite configuration.
	 *
	 * @default "vite-plugin-fastly"
	 */
	uniqueName?: string;

	/**
	 * Vite environment name that the Fastly plugin should configure.
	 *
	 * @default "ssr"
	 */
	viteEnvironmentName?: string;

	/**
	 * Function that returns the command to build the Fastly Module Runner.
	 * The callback receives the input and output file paths.
	 *
	 * @default (input, output) => `js-compute-runtime ${input} ${output}`
	 */
	getRunnerBuildCommand?: (input: string, output: string) => string;

	/**
	 * IPv4 address of the Fastly Dev Server to proxy requests to during development.
	 * If you have multiple Fastly plugin instances, make sure each instance uses
	 * a unique address.
	 *
	 * @default "127.0.0.1:7676"
	 */
	fastlyDevServerAddress?: string;

	/**
	 * Function that returns the command to launch the Fastly Dev Server.
	 * The callback receives the compiled wasm file path and the address to bind to.
	 *
	 * @default (wasmFile, address) => `fastly compute serve --file=${wasmFile} --addr=${address}`
	 */
	getLaunchDevServerCommand?: (wasmFile: string, address: string) => string;

	/**
	 * Options to pass to the HTTP proxy server.
	 *
	 * @default {}
	 */
	proxyOptions?: ServerOptions;
}

// Map of uniqueName to Fastly Dev Server child processes
const fastlyProcesses = new Map<string, LaunchAndTestCleanupFunction>();

// The two collections below are keyed by build environment and live outside
// the plugin's closure: in an app build, Vite resolves the config once per
// environment, so the instance whose `writeBundle` and `closeBundle` hooks
// run for an environment is not the one whose `buildApp` hooks run. The
// environment object is the same for all of them.

// Command that compiles an environment's written bundle into a Wasm module
const compileCommands = new WeakMap<Environment, string>();

// Environments whose compilation is left to the `buildApp` hook
const deferredCompilations = new WeakSet<Environment>();

export function fastly(options: FastlyPluginOptions = {}): Plugin[] {
	const {
		uniqueName = "vite-plugin-fastly",
		viteEnvironmentName = "ssr",
		fastlyDevServerAddress = "127.0.0.1:7676",
		getRunnerBuildCommand = (input: string, output: string) =>
			`js-compute-runtime ${input} ${output}`,
		getLaunchDevServerCommand = (wasmFile, address) =>
			`fastly compute serve --file=${wasmFile} --addr=${address}`,
		proxyOptions = {},
	} = options;

	let command: "serve" | "build";
	let handlerEntry: string | undefined;
	let fastlyProcessKilled = false;
	let clientConfigured = false;
	let resolvedConfig: ResolvedConfig | undefined;
	let devEnvironment: Environment | undefined;
	let browserResolver: ReturnType<typeof createIdResolver> | undefined;

	// Packages matched by BROWSER_CONDITION_PACKAGES default to Node builds
	// that import `node:*` modules, which Fastly Compute doesn't have. Resolve
	// them with the "browser" condition added, without changing how any other
	// package resolves.
	async function resolveWithBrowserCondition(
		environment: Environment,
		id: string,
		importer: string | undefined,
	) {
		if (!resolvedConfig) return;
		browserResolver ??= createIdResolver(resolvedConfig, {
			conditions: [...environment.config.resolve.conditions, "browser"],
		});
		return browserResolver(environment, id, importer);
	}

	return [
		exposeEnvironment(),
		{
			name: uniqueName,

			config(_, env) {
				const hasRoldown = this.meta.rolldownVersion !== undefined;

				return {
					environments: {
						[viteEnvironmentName]: {
							define: {
								"process.env.NODE_ENV": JSON.stringify(env.mode),
							},
							optimizeDeps: {
								noDiscovery: false,
								exclude: [
									"fastly:acl",
									"fastly:backend",
									"fastly:cache",
									"fastly:cache-override",
									"fastly:compute",
									"fastly:config-store",
									"fastly:device",
									"fastly:dictionary",
									"fastly:edge-rate-limiter",
									"fastly:env",
									"fastly:experimental",
									"fastly:fanout",
									"fastly:geolocation",
									"fastly:html-rewriter",
									"fastly:image-optimizer",
									"fastly:kv-store",
									"fastly:logger",
									"fastly:secret-store",
									"fastly:websocket",
								],
								rolldownOptions: {
									platform: "neutral",
									treeshake: true,
									// The main plugin's hooks don't run inside the
									// dependency optimizer, so repeat the resolver here.
									plugins: [
										{
											name: `${uniqueName}:browser-condition`,
											resolveId: {
												filter: { id: BROWSER_CONDITION_PACKAGES },
												async handler(id, importer) {
													if (!devEnvironment) return;
													return resolveWithBrowserCondition(
														devEnvironment,
														id,
														importer,
													);
												},
											},
										},
									],
								},
								// oxlint-disable-next-line typescript/no-deprecated -- Vite 7 fallback
								esbuildOptions: hasRoldown
									? undefined
									: {
											platform: "neutral",
											minify: true,
											define: {
												"process.env.NODE_ENV": JSON.stringify(env.mode),
											},
											// Same as the Rolldown plugin above, for Vite 7's
											// esbuild-based optimizer.
											plugins: [
												{
													name: `${uniqueName}:browser-condition`,
													setup(build) {
														build.onResolve(
															{ filter: BROWSER_CONDITION_PACKAGES },
															async (args) => {
																if (!devEnvironment) return;
																const path = await resolveWithBrowserCondition(
																	devEnvironment,
																	args.path,
																	args.importer || undefined,
																);
																return path ? { path } : undefined;
															},
														);
													},
												},
											],
										},
							},
							resolve: {
								builtins: [/^fastly:/],
								noExternal: true,
								conditions: ["fastly", "workerd"],
							},
							build: {
								rolldownOptions: hasRoldown
									? {
											platform: "neutral",
											output: {
												codeSplitting: false,
											},
										}
									: undefined,
								// oxlint-disable-next-line typescript/no-deprecated -- Vite 7 fallback
								rollupOptions: hasRoldown
									? undefined
									: {
											platform: "neutral",
											output: {
												// oxlint-disable-next-line typescript/no-deprecated -- Vite 7 fallback
												inlineDynamicImports: true,
											},
										},
							},
							dev: {
								createEnvironment(name, config) {
									devEnvironment = createFetchableDevEnvironment(name, config, {
										hot: false,
										handleRequest(request) {
											// TODO: Create a full fetchable environment
											void request;
											throw new Error("Not implemented");
										},
									});
									return devEnvironment as ReturnType<
										typeof createFetchableDevEnvironment
									>;
								},
							},
						},
					},
				};
			},

			api: {
				fastly: {
					address: fastlyDevServerAddress,
				},
			},

			resolveId: {
				// Vite's own resolver runs before normal plugins
				order: "pre",
				filter: { id: BROWSER_CONDITION_PACKAGES },
				async handler(id, importer) {
					if (this.environment.name !== viteEnvironmentName) return;
					return resolveWithBrowserCondition(this.environment, id, importer);
				},
			},

			configResolved(config) {
				resolvedConfig = config;
				command = config.command;
				if (command !== "serve") return;

				// Scan plugins for multiple instances with the same uniqueName
				let sameNameInstanceCount = 0;
				let sameAddressInstanceCount = 0;
				for (const plugin of config.plugins) {
					if (plugin.name === uniqueName) {
						sameNameInstanceCount++;
					}
					if (plugin.api?.fastly?.address === fastlyDevServerAddress) {
						sameAddressInstanceCount++;
					}
				}

				if (sameNameInstanceCount > 1) {
					console.error(
						`[vite-plugin-fastly] Multiple Fastly plugin instances with the same uniqueName "${uniqueName}" detected.`,
					);
					console.error(
						`[vite-plugin-fastly] If you really need multiple instances, give each instance a unique "uniqueName".`,
					);
				}

				if (sameAddressInstanceCount > 1) {
					console.error(
						`[vite-plugin-fastly] Multiple Fastly plugin instances configured to use the same Fastly Dev Server address "${fastlyDevServerAddress}".`,
					);
					console.error(
						`[vite-plugin-fastly] If you really need multiple instances, give each instance a unique "fastlyDevServerAddress"`,
					);
				}

				if (sameNameInstanceCount > 1 || sameAddressInstanceCount > 1) {
					// This is a fatal error, we cannot continue
					process.exit(1);
				}

				const hasRoldown = this.meta.rolldownVersion !== undefined;
				const optionsKey = hasRoldown
					? ("rolldownOptions" as const)
					: ("rollupOptions" as const);

				const clientInput =
					config.environments.client?.build?.[optionsKey]?.input;
				if (typeof clientInput === "string") {
					clientConfigured = true;
				} else if (Array.isArray(clientInput) && clientInput.length > 0) {
					clientConfigured = true;
				} else if (
					typeof clientInput === "object" &&
					clientInput !== null &&
					Object.keys(clientInput).length > 0
				) {
					clientConfigured = true;
				}
			},

			async configEnvironment(name, config, env) {
				if (name !== viteEnvironmentName || env.command !== "serve") {
					return;
				}

				const hasRoldown = this.meta.rolldownVersion !== undefined;
				const optionsKey = hasRoldown
					? ("rolldownOptions" as const)
					: ("rollupOptions" as const);

				const input = config.build?.[optionsKey]?.input;
				if (typeof input === "string") {
					handlerEntry = input;
				} else if (Array.isArray(input)) {
					handlerEntry = input[0];
				} else if (typeof input === "object" && input !== null) {
					const values = Object.values(input);
					handlerEntry = values[0];
				}

				if (!handlerEntry) {
					return this.error(
						`[${uniqueName}] No entry point found in ${optionsKey}. Please specify an input in environments.${viteEnvironmentName}.build.${optionsKey}.input.`,
					);
				}

				// Kill previous Fastly Dev Server process if any
				fastlyProcessKilled = true;
				await doKillProcesses(this, uniqueName);

				const wasmFile = buildDevRunnerIfNecessary(
					this,
					uniqueName,
					getRunnerBuildCommand,
				);

				const launchCommand = getLaunchDevServerCommand(
					wasmFile,
					fastlyDevServerAddress,
				);

				this.info(`[${uniqueName}] Launching Fastly Dev Server with command:`);
				this.info(`[${uniqueName}] ${launchCommand}`);
				const fastlyDevServerProcess = await spawnCommand(launchCommand);

				const kill = await launchAndTest(
					fastlyDevServerProcess,
					`http://${fastlyDevServerAddress}/@vite-plugin-fastly/ready`,
				);

				fastlyProcesses.set(uniqueName, kill);

				this.info(
					`[${uniqueName}] Fastly Dev Server is running at http://${fastlyDevServerAddress}`,
				);
			},

			async writeBundle(outputOptions, bundle) {
				if (
					command !== "build" ||
					this.environment.name !== viteEnvironmentName
				) {
					return;
				}

				const jsFile = Object.values(bundle).find(
					(file) => file.type === "chunk" && file.isEntry,
				);
				if (!jsFile) {
					throw new Error(`[${uniqueName}] No JS entry chunk found in bundle.`);
				}

				const input = outputOptions.dir + "/" + jsFile.fileName;
				const output = outputOptions.dir + "/app.wasm";

				compileCommands.set(
					this.environment,
					`js-compute-runtime ${input} ${output}`,
				);
			},

			// In an app build, other plugins may add to the server's output
			// after its bundle is written, so compiling waits for the
			// `buildApp` hook of the plugin below. This hook runs before
			// anything is built.
			buildApp: {
				order: "pre",
				async handler(builder) {
					const environment = builder.environments[viteEnvironmentName];
					if (environment) deferredCompilations.add(environment);
				},
			},

			async closeBundle(error) {
				if (
					error ||
					command !== "build" ||
					this.environment.name !== viteEnvironmentName ||
					deferredCompilations.has(this.environment)
				) {
					return;
				}

				compileService(this, this.environment);
			},

			async buildEnd() {
				if (command === "build" || fastlyProcessKilled) return;
				fastlyProcessKilled = true;
				await doKillProcesses(this, uniqueName);
			},

			configureServer(server) {
				const environment = server.environments[viteEnvironmentName]!;
				let address: string | null = null;

				server.httpServer?.on("listening", () => {
					address = getServerAddress(server.httpServer);
				});

				server.httpServer?.on("close", () => {
					address = null;
				});

				// Transport endpoint for the runner
				server.middlewares.use((req, res, next) => {
					if (
						req.method !== "POST" ||
						req.url !== "/@vite-plugin-fastly/transport"
					) {
						return next();
					}

					void (async () => {
						try {
							// Read the body
							const body = await readyBody(req);
							const data = JSON.parse(body);

							const result = await environment.hot.handleInvoke(data);

							res.setHeader("Content-Type", "application/json");
							res.end(JSON.stringify(result));
						} catch (error) {
							return next(error);
						}
					})();
				});

				const proxy = createProxy(proxyOptions);

				const proxyMiddleware: Connect.NextHandleFunction = (
					req,
					res,
					next,
				) => {
					if (!address) {
						return next(
							new Error(
								`[${uniqueName}] Vite server address is not available for proxying`,
							),
						);
					}

					try {
						proxy.web(
							req,
							res,
							{
								target: `http://${fastlyDevServerAddress}`,
								headers: {
									"Vite-Plugin-Fastly-Vite-Server-Address": address,
									"Vite-Plugin-Fastly-Handler-Entry": handlerEntry,
								},
							},
							(error) => {
								next(error);
							},
						);
					} catch (error) {
						next(error);
					}
				};

				// If a client build is configured, add the proxy middleware after Vite's own middlewares.
				// Otherwise, assume a pure server-side setup and add the proxy as the first middleware.
				if (clientConfigured) {
					return () => {
						server.middlewares.use(proxyMiddleware);
					};
				} else {
					server.middlewares.use(proxyMiddleware);
				}
			},
		},
		{
			name: `${uniqueName}:compile`,

			// With a "post" hook in a "post" plugin, this runs after
			// `builder.buildApp` from the config and after the `buildApp`
			// hooks of other plugins. It's a separate plugin because `enforce`
			// would move the other hooks too.
			enforce: "post",

			buildApp: {
				order: "post",
				async handler(builder) {
					const environment = builder.environments[viteEnvironmentName];
					if (!environment) return;

					// When no hook builds anything, Vite builds every
					// environment after the last hook, which is too late for
					// us. Do the same thing here.
					await buildAllIfNoneIsBuilt(builder);

					// What is built from now on, like the rebuilds of a watch
					// build, is compiled in `closeBundle`.
					deferredCompilations.delete(environment);
					compileService(this, environment);
				},
			},
		},
	];
}

async function buildAllIfNoneIsBuilt(builder: ViteBuilder) {
	const environments: BuildEnvironment[] = Object.values(builder.environments);
	if (environments.some((environment) => environment.isBuilt)) return;

	for (const environment of environments) {
		await builder.build(environment);
	}
}

// Does nothing if the environment has no bundle that isn't compiled yet
function compileService(
	ctx: { info: (msg: string) => void },
	environment: Environment,
) {
	const compileCommand = compileCommands.get(environment);
	if (!compileCommand) return;
	compileCommands.delete(environment);

	ctx.info(`Building Fastly WASM module with command:`);
	ctx.info(compileCommand);
	execSync(compileCommand, { stdio: "inherit" });
}

async function readyBody(req: IncomingMessage): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});

		req.on("end", () => {
			resolve(body);
		});

		req.on("error", (err) => {
			reject(err);
		});
	});
}

function getServerAddress(server: HttpServer | null): string | null {
	const address = server?.address();
	if (!address) {
		return null;
	}

	let host: string;

	if (typeof address === "string") {
		host = address;
	} else {
		switch (address.address) {
			case "127.0.0.1":
			case "::":
			case "::1":
			case "0000:0000:0000:0000:0000:0000:0000:0001":
				host = "localhost";
				break;
			default:
				host = address.address;
		}

		host = `http://${host}:${address.port}`;
	}

	return host;
}

function buildDevRunnerIfNecessary(
	ctx: ConfigPluginContext,
	uniqueName: string,
	getCommand: (input: string, output: string) => string,
): string {
	const jsComputeRuntimeVersion = getJsComputeRuntimeVersion(uniqueName);
	const input = "node_modules/vite-plugin-fastly/dist/runner.js";
	const output = `node_modules/.vite-plugin-fastly/runner.${jsComputeRuntimeVersion}.wasm`;

	const inputStat = fs.statSync(input);
	const outputStat = statOrNull(output);

	if (
		outputStat &&
		outputStat.isFile() &&
		outputStat.mtimeMs >= inputStat.mtimeMs
	) {
		// Up to date
		return output;
	}

	ctx.info(`[${uniqueName}] Building Fastly Module Runner for dev server...`);

	execSync(getCommand(input, output), { stdio: "inherit" });

	return output;
}

function getJsComputeRuntimeVersion(uniqueName: string): string {
	const output = execSync("js-compute-runtime --version").toString();

	// Parse version from something like "js-compute-runtime-cli.js 3.38.2\n"
	const lastSpaceIndex = output.lastIndexOf(" ");
	if (lastSpaceIndex === -1) {
		throw new Error(
			`[${uniqueName}] Unexpected js-compute-runtime version output: ${output}`,
		);
	}

	return output.slice(lastSpaceIndex + 1).trim();
}

function statOrNull(path: string): fs.Stats | null {
	try {
		return fs.statSync(path);
	} catch {
		return null;
	}
}

async function doKillProcesses(
	ctx: {
		info: (msg: string) => void;
	},
	name: string,
) {
	const kill = fastlyProcesses.get(name);
	if (!kill) return;

	fastlyProcesses.delete(name);

	ctx.info(`[${name}] Shutting down Fastly dev server`);
	await kill();
	ctx.info(`[${name}] Fastly dev server shut down`);
}

async function spawnCommand(command: string): Promise<ChildProcess> {
	const child = spawn(command, {
		shell: true,
		stdio: "inherit",
	});

	return await new Promise((resolve, reject) => {
		child.on("spawn", () => {
			if (!child.pid) {
				return reject(new Error("Failed to spawn process"));
			}

			resolve(child);
		});

		child.on("error", (err) => {
			reject(err);
		});
	});
}

let killAllInProgress = false;

async function killAll() {
	killAllInProgress = true;
	const promises: Promise<void>[] = [];
	for (const name of fastlyProcesses.keys()) {
		promises.push(
			doKillProcesses(
				{
					info: (msg: string) => {
						process.stdout.write(msg + "\n");
					},
				},
				name,
			),
		);
	}
	await Promise.all(promises);
}

function cleanupOnExit() {
	if (!killAllInProgress) {
		void killAll().finally(() => {
			process.exit(0);
		});
	}
}

process.on("SIGINT", cleanupOnExit);
process.on("SIGTERM", cleanupOnExit);
process.on("exit", cleanupOnExit);
