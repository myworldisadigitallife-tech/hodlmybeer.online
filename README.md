# Trading WebUI deployment

This static site is hosted at `https://hodlmybeer.online` and sends its API
requests directly to Django at `https://paratara.com`. The API origin is set in
`config.js` as `TRADING_API_ORIGIN`; update it there if the Django host changes.

On the Django host, configure the exact frontend origin and enable cross-site
cookies:

```env
DEBUG=False
TRADING_WEBUI_URL=https://hodlmybeer.online/index.html
TRADING_FRONTEND_ORIGINS=https://hodlmybeer.online
TRADING_CROSS_SITE_COOKIES=True
```

The browser must allow third-party cookies for session-based login to work
across these separate sites. Some browsers or privacy settings block them
regardless of CORS and `SameSite=None`; if that occurs, use a same-origin proxy
on this frontend domain instead of direct cross-origin requests.

The landing-page contact form posts to Django's
`/contact/website/send/` endpoint. Django sends the email to `CONTACT_TO_EMAIL`
and records a copy in the website contact activity feed. Device credentials
stay on the Django server and are never included in this static frontend.
Configure `CONTACT_TO_EMAIL` in Django's environment.
