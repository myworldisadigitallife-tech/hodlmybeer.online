const TRADING_PREFIX = "/trading/";
const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST"]);
const HOP_BY_HOP_HEADERS = [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "host",
    "x-forwarded-host",
];

export default {
    async fetch(request, env) {
        const incomingUrl = new URL(request.url);
        if (!incomingUrl.pathname.startsWith(TRADING_PREFIX)) {
            return new Response("Not found", { status: 404 });
        }
        if (!ALLOWED_METHODS.has(request.method)) {
            return new Response("Method not allowed", {
                status: 405,
                headers: { Allow: "GET, HEAD, POST" },
            });
        }
        if (incomingUrl.protocol !== "https:") {
            return new Response("HTTPS required", { status: 400 });
        }

        let djangoOrigin;
        try {
            djangoOrigin = new URL(env.DJANGO_ORIGIN);
        } catch (error) {
            return new Response("Worker origin is not configured", { status: 500 });
        }
        if (djangoOrigin.protocol !== "https:" || djangoOrigin.pathname !== "/"
                || djangoOrigin.search || djangoOrigin.hash || djangoOrigin.username
                || djangoOrigin.password) {
            return new Response("Worker origin must be an HTTPS origin", { status: 500 });
        }

        const upstreamUrl = new URL(
            incomingUrl.pathname + incomingUrl.search,
            djangoOrigin.origin,
        );
        const headers = new Headers(request.headers);
        HOP_BY_HOP_HEADERS.forEach((header) => headers.delete(header));
        headers.set("X-Forwarded-Proto", "https");

        const init = {
            method: request.method,
            headers,
            redirect: "manual",
        };
        if (request.method !== "GET" && request.method !== "HEAD") {
            init.body = request.body;
            init.duplex = "half";
        }

        return fetch(new Request(upstreamUrl, init));
    },
};
