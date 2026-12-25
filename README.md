# Trading WebUI

The WebUI is a static frontend; Django owns authentication and the trading API.
Local development uses one origin. In production, Cloudflare Worker routes
the frontend's `/trading/*` requests to Django, so the static frontend and API
remain same-origin in the browser even when Django runs on another server.

## Run locally

From the repository root:

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
```

Create a local `.env` from `.env.example` if one does not already exist. For
local development, set `DEBUG=True` and include `localhost` and `127.0.0.1` in
`ALLOWED_HOSTS`. Keep production credentials and databases out of local test
config; the default local database is SQLite.

Apply migrations and start Django:

```bash
python manage.py migrate
python manage.py runserver 127.0.0.1:8000
```

Open the landing page at <http://127.0.0.1:8000/trading/>. Django redirects it
to the static landing page. The static files are also directly available at
<http://127.0.0.1:8000/static/trading_webui/index.html>.

Do not open the HTML files with `file://`: the API paths are same-origin
relative paths and authentication relies on Django session cookies and CSRF.
With the local server above, the API base resolves to
`http://127.0.0.1:8000/trading/api/`. If `DEBUG=False` is needed for local
testing, Django may redirect HTTP to HTTPS; use local HTTPS or turn off
`SECURE_SSL_REDIRECT` in local settings only. `runserver --insecure` can force
development static-file serving, but it does not bypass an HTTPS redirect.

## Django endpoints

Endpoint paths are in [`config.js`](./config.js):

```js
window.TRADING_API_BASE = "/trading/api/";
window.TRADING_LOGIN_ENDPOINT = "/trading/login/";
window.TRADING_REGISTER_ENDPOINT = "/trading/register/";
```

The browser calls the Worker on the frontend's own origin. The Worker forwards
`/trading/*` to the Django server, so the browser uses same-origin cookies and
does not need CORS.

`TRADING_LOGIN_URL`, `TRADING_REGISTER_URL`, and `TRADING_LANDING_URL` are
static page paths derived from the directory containing the WebUI. The
dashboard route is `/trading/dashboard/` through the Worker and redirects back
to the configured static dashboard URL.

## Deploy the Cloudflare Worker

Deploy [`cloudflare-worker.js`](./cloudflare-worker.js) as a Cloudflare Worker
and attach its route to the frontend host at `/trading/*`. Set the Worker
variable `DJANGO_ORIGIN` to the HTTPS origin of Django, for example
`https://paratara.com`. The Worker forwards the request path, query, cookies,
CSRF headers, and Django response cookies; it does not accept arbitrary target
hosts or enable CORS.

On the Django server, set:

```env
DEBUG=False
ALLOWED_HOSTS=paratara.com
TRADING_WEBUI_URL=https://your-frontend.example/index.html
TRADING_FRONTEND_ORIGINS=https://your-frontend.example
```

`TRADING_FRONTEND_ORIGINS` is used only to trust the frontend Origin in
Django's CSRF checks. It is not a CORS allowlist. Django deliberately emits no
CORS headers for trading routes; the Worker is same-origin with the frontend.
The session cookie remains host-only and is scoped to the frontend origin from
the browser's perspective, then forwarded to Django by the Worker.

The frontend can use an unrelated domain because browser cookies stay on that
frontend origin and are proxied to Django. Do not set `SESSION_COOKIE_DOMAIN`
to a parent domain. The device-notification example is server-to-server and
uses a private device secret; do not copy that credential pattern into browser
code. Never put exchange secrets in the static package.
