(function () {
    "use strict";

    const form = document.querySelector("[data-contact-form]");
    if (!form) return;

    const question = document.getElementById("contact-question");
    const status = document.getElementById("contact-status");
    const submit = form.querySelector('button[type="submit"]');

    function showStatus(message, state) {
        status.textContent = message;
        status.dataset.state = state || "";
    }

    async function readJson(response) {
        let payload;
        try {
            payload = await response.json();
        } catch (error) {
            throw new Error("The server returned an invalid response.");
        }
        if (!response.ok) {
            throw new Error(payload.error || `Request failed (${response.status}).`);
        }
        return payload;
    }

    async function loadChallenge() {
        question.textContent = "Loading verification question…";
        const response = await fetch(window.CONTACT_CHALLENGE_ENDPOINT, {
            credentials: "include",
        });
        const payload = await readJson(response);
        if (!payload.question) {
            throw new Error("The verification question could not be loaded.");
        }
        question.textContent = payload.question;
    }

    async function getCsrfToken() {
        const response = await fetch(window.CONTACT_CSRF_ENDPOINT, {
            credentials: "include",
        });
        const payload = await readJson(response);
        if (!payload.csrf_token) {
            throw new Error("Could not start a secure session.");
        }
        return payload.csrf_token;
    }

    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (!form.reportValidity()) return;

        submit.disabled = true;
        showStatus("Sending message…");

        try {
            const csrfToken = await getCsrfToken();
            const response = await fetch(window.CONTACT_SUBMIT_ENDPOINT, {
                method: "POST",
                credentials: "include",
                headers: {
                    Accept: "application/json",
                    "X-CSRFToken": csrfToken,
                    "X-Requested-With": "XMLHttpRequest",
                },
                body: new FormData(form),
            });
            const payload = await readJson(response);
            if (!payload.success) {
                throw new Error(payload.error || "The message could not be sent.");
            }

            form.reset();
            showStatus(
                payload.notification_copy === false
                    ? "Your message was emailed, but its activity-feed copy failed. Please do not resubmit."
                    : "Message sent. We’ll follow up by email.",
                payload.notification_copy === false ? "warning" : "success",
            );
        } catch (error) {
            showStatus(error.message || "The message could not be sent.", "error");
        } finally {
            try {
                await loadChallenge();
            } catch (error) {
                question.textContent = "Verification unavailable. Reload the page to try again.";
            }
            submit.disabled = false;
        }
    });

    loadChallenge().catch((error) => {
        question.textContent = "Verification unavailable. Reload the page to try again.";
        showStatus(error.message || "Contact form could not be initialized.", "error");
    });
})();
