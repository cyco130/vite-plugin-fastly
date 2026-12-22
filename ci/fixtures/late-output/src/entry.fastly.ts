/// <reference types="@fastly/js-compute" />
// @ts-expect-error: written into the output directory during the build
import late from "./late.js";

addEventListener("fetch", (event) => {
	event.respondWith(new Response(late));
});
