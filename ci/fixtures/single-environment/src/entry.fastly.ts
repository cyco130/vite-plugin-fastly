/// <reference types="@fastly/js-compute" />

addEventListener("fetch", (event) => {
	event.respondWith(new Response("single"));
});
