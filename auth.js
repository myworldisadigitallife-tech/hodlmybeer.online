(function () {
    "use strict";

    const form = document.querySelector("[data-auth-form]");
    if (!form) return;

    const message = document.querySelector("[data-auth-message]");
    const submit = form.querySelector('button[type="submit"]');

    function showError(text) {
        message.textContent = text || "";
        message.hidden = !text;
    }

    async function getCsrfToken() {
        const apiOrigin = window.TRADING_API_ORIGIN || "https://paratara.com";
        const base = window.TRADING_API_BASE || apiOrigin + "/trading/api/";
        const response = await fetch(base + "csrf/", {
            credentials: window.TRADING_CREDENTIALS || "include",
            headers: { "X-Requested-With": "XMLHttpRequest" },
        });
        const payload = await response.json();
        if (!response.ok || !payload.csrf_token) {
            throw new Error(payload.error || "Could not start a secure session.");
        }
        return payload.csrf_token;
    }

    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        showError("");
        submit.disabled = true;

        try {
            const csrfToken = await getCsrfToken();
            const body = new URLSearchParams(new FormData(form));
            const query = new URLSearchParams(window.location.search);
            const apiOrigin = window.TRADING_API_ORIGIN || "https://paratara.com";
            body.set("next", query.get("next") || window.TRADING_DASHBOARD_URL ||
                apiOrigin + "/trading/dashboard/");

            const endpoint = form.dataset.authForm === "register"
                ? (window.TRADING_REGISTER_ENDPOINT || apiOrigin + "/trading/register/")
                : (window.TRADING_LOGIN_ENDPOINT || apiOrigin + "/trading/login/");
            const response = await fetch(endpoint, {
                method: "POST",
                credentials: window.TRADING_CREDENTIALS || "include",
                headers: {
                    "Accept": "application/json",
                    "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                    "X-CSRFToken": csrfToken,
                    "X-Requested-With": "XMLHttpRequest",
                },
                body: body.toString(),
            });
            let payload;
            try {
                payload = await response.json();
            } catch (error) {
                throw new Error("The server returned an invalid response.");
            }
            if (!response.ok || payload.ok !== true) {
                throw new Error(payload.error || "Authentication failed.");
            }
            window.location.assign(payload.next_url || window.TRADING_DASHBOARD_URL ||
                (window.TRADING_API_ORIGIN || "https://paratara.com") +
                    "/trading/dashboard/");
        } catch (error) {
            showError(error.message);
            submit.disabled = false;
        }
    });

    const next = new URLSearchParams(window.location.search).get("next");
    if (next) {
        document.querySelectorAll("[data-preserve-next]").forEach((link) => {
            const url = new URL(link.href, window.location.href);
            url.searchParams.set("next", next);
            link.href = url.toString();
        });
    }
})();
