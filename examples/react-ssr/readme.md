# `vite-plugin-fastly` React SSR Example

This example demonstrates how to use the `vite-plugin-fastly` plugin in a full-stack React server-side rendering (SSR) application. You can use it as a starting point for building Fastly Compute applications that serve both client-side assets and server-side logic with React.

The example implements, in essence, a toy React metaframework. A real framework would include more features like a more practical router, injection of module preload and CSS links into the document head, a data loading mechanism, error handling, etc., but this example covers the basics of SSR with React and Fastly.

When a client entry point is specified via `environments.client.build.rolldownOptions.input` in the Vite configuration, the plugin puts the Fastly server proxy _after_ the Vite's client assets server in the middleware stack. This allows the server to handle API requests while still serving client assets efficiently.

In the production build, your server-side code will need access to the client build's manifest file to correctly map entry module names into generated asset file names, e.g. `/entry.client.ts` into something like `/assets/entry.client-DB3Pp835.js`. The Vite config includes a small custom plugin to resolve the client manifest file path during the SSR build.

Check out the Vite configuration file [`vite.config.ts`](./vite.config.ts) for more details.

## Usage

```sh
# Clone the example
npx degit@latest cyco130/vite-plugin-fastly/examples/client-server

# Install dependencies
npm install

# Start the development server
npm run dev

# Build the project for production
npm run build

# Preview the production build locally
npm run preview

# Deploy the build to Fastly
npm run deploy
```

Deploying publishes the client assets with `@fastly/compute-js-static-publish`, which needs a Fastly API token in the `FASTLY_API_TOKEN` environment variable. Being logged in with the Fastly CLI is not enough. If your `fastly.toml` has a `service_id`, the cache of that service is purged after publishing, so the token must also be allowed to purge it.
