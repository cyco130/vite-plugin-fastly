// Vite's `build` function builds one environment without running the
// `buildApp` hooks, unlike the `vite build` command.
import { build } from "vite";

await build({ build: { ssr: true } });
