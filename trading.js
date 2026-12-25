/* ==========================================================================
   Automated trading dashboard.

   Vanilla JS, no build step: the project serves static files through
   WhiteNoise, so a single script that talks to the /trading/api/ endpoints is
   the least machinery that can work.

   Design rules for the polling loop, which matter on a shared host:
     * the status/symbols/orders/signals/log cards are re-rendered on each poll,
     * the settings and credentials FORMS are rendered once and never touched by
       the poll (otherwise a value being typed would be wiped every few seconds),
     * polling slows right down when the tab is hidden, so a background tab is
       not hammering the web worker or the database.
   ========================================================================== */
(function () {
    "use strict";

    const POLL_VISIBLE_MS = 15000;
    // Hidden tabs used to poll every 20s; together with a short balance cache
    // that produced a signed /account call roughly every 20 seconds.  A minute
    // is plenty when nobody is looking at the page.
    const POLL_HIDDEN_MS = 60000;
    const RAIL_SEGMENTS = 48;

    const state = {
        settings: null,
        engines: [],
        params: [],
        symbols: [],
        selectedSymbol: "",
        autoPicked: false,
        preview: null,
        timer: null,
        pollCount: 0,
        railIndex: 0,
        busy: false,
        pairs: [],
        isOwner: false,
        canTradeLive: false,
        lastOrderId: null,
        ordersLoaded: false,
        backtest: null,
    };

    /* ------------------------------------------------------------ utils -- */
    const $ = (id) => document.getElementById(id);

    function text(id, value) {
        const node = $(id);
        if (node) node.textContent = value === null || value === undefined ? "—" : String(value);
    }

    function esc(value) {
        return String(value === null || value === undefined ? "" : value)
            .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    }

    function num(value, places) {
        if (value === null || value === undefined || value === "" || isNaN(Number(value))) return "—";
        const n = Number(value);
        const p = places === undefined ? 2 : places;
        return n.toLocaleString(undefined, { minimumFractionDigits: p, maximumFractionDigits: p });
    }

    function compact(value) {
        if (value === null || value === undefined || isNaN(Number(value))) return "—";
        const n = Number(value);
        if (n === 0) return "0";
        const abs = Math.abs(n);
        if (abs >= 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
        if (abs >= 1) return n.toFixed(4);
        return n.toPrecision(4);
    }

    function ago(iso) {
        if (!iso) return "never";
        const then = new Date(iso).getTime();
        if (isNaN(then)) return "—";
        const secs = Math.max(0, Math.round((Date.now() - then) / 1000));
        if (secs < 60) return secs + "s ago";
        if (secs < 3600) return Math.round(secs / 60) + "m ago";
        if (secs < 86400) return Math.round(secs / 3600) + "h ago";
        return Math.round(secs / 86400) + "d ago";
    }

    function clockStamp(iso) {
        if (!iso) return "—";
        const d = new Date(iso);
        return isNaN(d.getTime()) ? "—" : d.toLocaleTimeString();
    }

    function dateTimeStamp(iso) {
        if (!iso) return "—";
        const d = new Date(iso);
        return isNaN(d.getTime()) ? "—" : d.toLocaleString(undefined, {
            year: "numeric",
            month: "short",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit"
        });
    }

    function titleize(key) {
        return String(key).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    }

    function indicatorValue(key, value) {
        if (value === null || value === undefined) return "—";
        if (typeof value === "boolean") return value ? "yes" : "no";
        if (typeof value !== "number") return String(value);
        const lower = String(key).toLowerCase();
        if (lower.includes("prob") || lower === "taker" || lower.includes("ratio")) {
            return (value * 100).toFixed(1) + "%";
        }
        if (lower.includes("gap_atr")) return value.toFixed(2);
        if (lower.includes("pct")) return value.toFixed(2) + "%";
        if (lower === "bars" || lower.includes("confirmations")) return String(Math.round(value));
        return compact(value);
    }

    function toast(message, kind) {
        const host = $("toasts");
        if (!host) return;
        const node = document.createElement("div");
        node.className = "toast is-" + (kind || "info");
        node.textContent = message;
        host.appendChild(node);
        setTimeout(() => node.remove(), kind === "err" ? 12000 : 6000);
    }

    /* -------------------------------------------------------------- api -- */
    let csrfToken = "";

    function apiPath(path) {
        const apiOrigin = window.TRADING_API_ORIGIN || "https://paratara.com";
        const base = window.TRADING_API_BASE || apiOrigin + "/trading/api/";
        const prefix = base.endsWith("/") ? base : base + "/";
        return prefix + String(path).replace(/^\/?api\//, "");
    }

    async function csrf() {
        const input = document.querySelector("input[name=csrfmiddlewaretoken]");
        const meta = document.querySelector("meta[name=csrf-token]");
        const pageToken = (input && input.value) || (meta && meta.content) || "";
        if (pageToken) return pageToken;
        if (csrfToken) return csrfToken;

        const response = await fetch(apiPath("api/csrf/"), {
            credentials: window.TRADING_CREDENTIALS || "include",
            headers: { "X-Requested-With": "XMLHttpRequest" },
        });
        const payload = await response.json();
        if (!response.ok || !payload.csrf_token) {
            throw new Error(payload.error || "Could not obtain a CSRF token.");
        }
        csrfToken = payload.csrf_token;
        return csrfToken;
    }

    async function api(path, options) {
        const opts = options || {};
        const init = {
            method: opts.method || "GET",
            headers: { "X-Requested-With": "XMLHttpRequest" },
            credentials: window.TRADING_CREDENTIALS || "include",
        };
        if (opts.method && opts.method !== "GET") {
            init.headers["X-CSRFToken"] = await csrf();
            if (opts.body !== undefined) {
                init.headers["Content-Type"] = "application/json";
                init.body = JSON.stringify(opts.body || {});
            }
        }
        const response = await fetch(apiPath(path), init);
        let payload = null;
        try {
            payload = await response.json();
        } catch (err) {
            payload = { ok: false, error: "HTTP " + response.status + " (non-JSON reply)" };
        }
        if (response.status === 403 && payload.login_url) {
            const loginUrl = new URL(
                window.TRADING_LOGIN_URL || "./login.html", window.location.href);
            loginUrl.searchParams.set(
                "next", window.location.pathname + window.location.search + window.location.hash);
            window.location.assign(loginUrl.toString());
        }
        if (!response.ok || payload.ok === false) {
            const error = new Error(payload.error || ("HTTP " + response.status));
            error.payload = payload;
            error.status = response.status;
            throw error;
        }
        return payload;
    }

    async function apiQuiet(path, options) {
        try {
            return await api(path, options);
        } catch (err) {
            return null;
        }
    }

    /* ------------------------------------------------------------ dialog -- */
    function ask(question, options) {
        const opts = options || {};
        return new Promise((resolve) => {
            const dialog = $("modal");
            const body = $("modal-body");
            const title = $("modal-title");
            const confirm = $("modal-confirm");
            title.textContent = opts.title || "Confirm";
            let extra = "";
            if (opts.requireText) {
                extra = '<label class="label" for="modal-phrase">Type ' +
                    esc(opts.requireText) + " to proceed</label>" +
                    '<input type="text" id="modal-phrase" autocomplete="off" placeholder="' +
                    esc(opts.requireText) + '">';
            }
            body.innerHTML = "<div>" + question + "</div>" + extra;
            confirm.textContent = opts.confirmLabel || "Confirm";
            confirm.className = "btn " + (opts.danger ? "btn--sell" : "btn--amber");

            const input = $("modal-phrase");
            const sync = () => {
                confirm.disabled = Boolean(opts.requireText) &&
                    (!input || input.value.trim().toUpperCase() !== opts.requireText.toUpperCase());
            };
            if (input) {
                input.addEventListener("input", sync);
                sync();
                setTimeout(() => input.focus(), 30);
            }

            const done = (value) => {
                confirm.removeEventListener("click", onYes);
                $("modal-cancel").removeEventListener("click", onNo);
                dialog.removeEventListener("cancel", onNo);
                dialog.close();
                resolve(value);
            };
            const onYes = () => done(true);
            const onNo = () => done(false);
            confirm.addEventListener("click", onYes);
            $("modal-cancel").addEventListener("click", onNo);
            dialog.addEventListener("cancel", onNo);
            dialog.showModal();
        });
    }

    /* ------------------------------------------------------------- rail --- */
    function buildRail() {
        const rail = $("rail");
        if (!rail) return;
        rail.innerHTML = "";
        for (let i = 0; i < RAIL_SEGMENTS; i++) rail.appendChild(document.createElement("i"));
    }

    function advanceRail(failed) {
        const rail = $("rail");
        if (!rail) return;
        const segments = rail.children;
        state.railIndex = (state.railIndex + 1) % segments.length;
        for (let i = 0; i < segments.length; i++) {
            const distance = (state.railIndex - i + segments.length) % segments.length;
            segments[i].className = distance === 0 ? "on" : (distance < 4 ? "warm" : "");
        }
        rail.classList.toggle("is-err", Boolean(failed));
    }

    /* ------------------------------------------------------- card renders -- */
    function renderStatus(payload) {
        const loop = payload.loop || {};
        const bot = payload.bot || {};
        const symbols = payload.symbols || {};

        const live = bot.mode === "LIVE";
        const lamp = $("mode-lamp");
        lamp.className = "lamp " + (live ? "is-live" : (bot.auto_trade ? "is-test" : "is-off"));
        text("mode-text", live ? "LIVE" : "TEST");

        const heart = $("heart");
        heart.className = "heart " + (loop.alive ? "is-alive" : "is-dead");
        // "Start" switches auto-trade on; it does not launch the background
        // process.  Say that plainly instead of a bare "loop offline", which
        // reads like the button failed.
        text("loop-text", loop.alive
            ? "loop " + (loop.stale ? "stale" : "ok") + " · " + (loop.ticks || 0) + " ticks"
            : (bot.auto_trade ? "auto-trade on · loop not running" : "loop offline"));
        heart.title = bot.auto_trade && !loop.alive
            ? "Auto-trade is on, but no trader process is sending heartbeats. " +
              "Start the supervised process (manage.py run_trader)."
            : "";

        text("engine-name", bot.engine_id || "—");
        text("loop-state", loop.alive ? "RUNNING"
            : (bot.auto_trade ? "AUTO ON · LOOP OFFLINE"
               : (loop.last_tick_at ? "STALE" : "NEVER STARTED")));
        text("loop-pid", loop.pid || "—");
        text("loop-host", loop.host || "—");
        text("loop-last", loop.last_tick_at ? clockStamp(loop.last_tick_at) + " (" + ago(loop.last_tick_at) + ")" : "never");
        text("loop-note", loop.note || "—");
        text("loop-armed", (symbols.armed || 0) + " of " + (symbols.total || 0) +
            " ON · " + (symbols.live || 0) + " effective LIVE");
        text("loop-orders", (payload.orders_today || 0) + " today");

        const err = $("loop-error");
        if (loop.last_error) {
            err.textContent = loop.last_error;
            err.classList.remove("hint");
            err.classList.add("hint", "hint--bad");
        } else {
            err.textContent = "no errors reported";
            err.className = "hint";
        }

        text("auto-text", bot.auto_trade ? "AUTO-TRADE ON" : "AUTO-TRADE OFF");
        const autoBox = $("auto-trade");
        if (autoBox) autoBox.checked = Boolean(bot.auto_trade);
        const dryBox = $("live-dry-run");
        if (dryBox && state.settings) dryBox.checked = Boolean(state.settings.live_dry_run);
        text("paused-note", bot.paused
            ? "paused until " + clockStamp(bot.paused_until)
            : "not paused");
        text("tick-seconds", bot.tick_seconds || 60);
        updateGuide(bot, loop);
    }

    /* ------------------------------------------------------- guided flow -- */
    function setGuideStep(n, done, label, warn) {
        const step = $("guide-step-" + n);
        const chip = $("guide-" + n + "-state");
        if (step) step.className = "step " + (done ? "is-done" : "");
        if (chip) {
            chip.textContent = label;
            chip.className = "chip " + (done ? "chip--ok" : (warn ? "chip--test" : "chip--off"));
        }
    }

    function updateGuide(bot, loop) {
        const engine = (state.settings && state.settings.engine_id) ||
            (bot && bot.engine_id) || "";
        setGuideStep(1, Boolean(engine), engine || "not set");

        const bt = state.backtest;
        setGuideStep(2, Boolean(bt), bt
            ? signed(bt.total_return_pct) + " · " + (bt.trades || 0) + " trades"
            : "not run");

        // auto_trade alone is step 3 "on"; the loop heartbeat is reported
        // separately so "on but waiting for the server" is not mistaken for
        // paper mode.
        const live = Boolean(bot && bot.mode === "LIVE" && bot.auto_trade);
        const running = Boolean(loop && loop.alive);
        setGuideStep(3, live,
            live ? (running ? "LIVE · running" : "LIVE · loop offline") : "paper",
            live && !running);

        const note = $("guide-note");
        if (note) {
            note.textContent = live
                ? (running
                    ? "LIVE trading is on and the server loop is running. You can close this page."
                    : "Auto-trade is on; waiting for the server loop heartbeat " +
                      "(supervised manage.py run_trader process).")
                : "Once started, the trader loop lives on the server — closing this page " +
                  "does not stop it. New trades appear at the top of the page and in " +
                  "the order ledger.";
        }
    }

    async function goLiveFromGuide() {
        if (!state.isOwner) {
            toast("Live trading needs the owner's approval — your orders stay paper.", "err");
            return;
        }
        const enabledPairs = (state.symbols || []).filter((row) => row.armed);
        if (!enabledPairs.length) {
            toast("Turn pair auto-trade ON for at least one pair first.", "err");
            const host = $("symbols-title");
            if (host) host.scrollIntoView({ behavior: "smooth", block: "start" });
            return;
        }
        const ok = await ask("Switch to <b>LIVE</b> and turn auto-trade on?<br>" +
            "Real orders will be sent to the connected exchange for every pair set to ON.", {
            title: "Go live", confirmLabel: "Go live", danger: true,
            requireText: "LIVE",
        });
        if (!ok) return;
        await api("api/settings/save/", {
            method: "POST", body: { mode: "LIVE", auto_trade: true },
        });
        await api("api/control/", { method: "POST", body: { action: "start" } });
        toast("LIVE trading on. The server loop keeps running when this tab closes.", "ok");
        await refreshCore();
        try {
            const status = await api("api/status/");
            if (!(status.loop || {}).alive) {
                toast("Auto-trade is on, but no loop heartbeat yet — start the " +
                    "supervised process (manage.py run_trader).", "err");
            }
        } catch (err) { /* the status poll already reports its own errors */ }
    }

    function renderDecision(decision, meta) {
        const action = (decision && decision.action) || "HOLD";
        const word = $("decision-action");
        word.textContent = action;
        word.className = "action-word is-" + action.toLowerCase();
        $("decision-lamp").className = "action-lamp is-" + action.toLowerCase();

        const confidence = Number((decision && decision.confidence) || 0);
        const meter = $("decision-meter");
        meter.className = "meter is-" + action.toLowerCase();
        meter.firstElementChild.style.width = Math.max(2, Math.min(100, confidence)) + "%";
        text("decision-conf", confidence + "%");

        text("decision-reason", (decision && decision.reason) || "no verdict yet — press Check now");
        const when = (meta && meta.bar_time) || "";
        text("decision-bar", decision && decision.bar_ts
            ? when + " · bar " + decision.bar_ts
            : "no bar yet");

        const kv = $("decision-kv");
        const indicators = (decision && decision.indicators) || {};
        const keys = Object.keys(indicators);
        kv.innerHTML = keys.length
            ? keys.map((key) =>
                '<div class="kv__row"><span class="kv__k">' + esc(titleize(key)) +
                '</span><span class="kv__v">' + esc(indicatorValue(key, indicators[key])) +
                "</span></div>").join("")
            : '<div class="kv__row"><span class="kv__k">indicators</span><span class="kv__v">none</span></div>';

        const row = state.symbols.find((r) => r.symbol === ($("decision-symbol").value || ""));
        const timeframe = $("decision-timeframe").value || (row && row.timeframe) || "";
        const engineLabel = (state.engines.find((e) => e.id === ((decision && decision.engine_id) ||
            $("engine-select").value)) || {}).label || "";
        text("decision-foot", engineLabel || "—");
        text("decision-cadence", "pair auto-trade " + (row && row.armed ? "ON" : "OFF") +
            " · auto-checks every " + (timeframe || "—") +
            (state.settings ? " · " + state.settings.mode : ""));

        renderSpark(meta && meta.candles, timeframe + " closes");
    }

    function renderParams(values) {
        const host = $("engine-params");
        if (!host) return;
        const current = values || {};
        if (!state.params.length) {
            host.innerHTML = '<p class="hint">No tunable parameters.</p>';
            return;
        }
        const groups = {};
        state.params.forEach((spec) => {
            const group = spec.group || "Strategy";
            (groups[group] = groups[group] || []).push(spec);
        });
        host.innerHTML = Object.keys(groups).map((group) => {
            const fields = groups[group].map((spec) => {
                const value = Object.prototype.hasOwnProperty.call(current, spec.key)
                    ? current[spec.key] : spec.default;
                const common = 'id="p-' + esc(spec.key) + '" data-param="' + esc(spec.key) +
                    '" title="' + esc(spec.help || "") + '"';
                let control;
                if (spec.type === "bool") {
                    control = '<label class="switch"><input type="checkbox" ' + common +
                        (value ? " checked" : "") + '><span class="switch__track"></span>' +
                        '<span class="switch__text">' + (value ? "on" : "off") + "</span></label>";
                } else {
                    const step = spec.step !== null && spec.step !== undefined ? spec.step
                        : (spec.type === "int" ? 1 : "any");
                    control = '<input type="number" ' + common + ' value="' + esc(value) +
                        '" step="' + esc(step) + '"' +
                        (spec.min !== null && spec.min !== undefined ? ' min="' + esc(spec.min) + '"' : "") +
                        (spec.max !== null && spec.max !== undefined ? ' max="' + esc(spec.max) + '"' : "") + ">";
                }
                return '<div class="field"><label for="p-' + esc(spec.key) + '">' + esc(spec.label) +
                    "</label>" + control + "</div>";
            }).join("");
            return '<div class="grid-2"><div style="grid-column:1/-1" class="label">' + esc(group) +
                "</div>" + fields + "</div>";
        }).join("");

        host.querySelectorAll("input[data-param]").forEach((input) => {
            if (input.type === "checkbox") {
                input.addEventListener("change", () => {
                    const label = input.parentElement.querySelector(".switch__text");
                    if (label) label.textContent = input.checked ? "on" : "off";
                });
            }
        });
    }

    function collectParams() {
        const out = {};
        document.querySelectorAll("#engine-params input[data-param]").forEach((input) => {
            const key = input.getAttribute("data-param");
            out[key] = input.type === "checkbox" ? input.checked
                : (input.value === "" ? null : Number(input.value));
        });
        return out;
    }

    /* Draw a sparkline into `host`. `values` is a plain array of numbers. */
    function drawSpark(host, values, options) {
        const o = options || {};
        if (!host) return;
        const clean = (values || []).filter((v) => typeof v === "number" && !isNaN(v));
        if (clean.length < 2) {
            host.innerHTML = '<div class="spark__tag spark__tag--tl">' + esc(o.label || "") +
                '</div><div class="spark__tag spark__tag--br">not enough data</div>';
            return;
        }

        const high = o.high !== undefined && o.high !== null ? o.high : Math.max(...clean);
        const low = o.low !== undefined && o.low !== null ? o.low : Math.min(...clean);
        const span = (high - low) || Math.max(1e-9, Math.abs(high) * 1e-6);
        const W = 100;
        const H = 100;
        const px = (i) => (i / (clean.length - 1)) * W;
        const py = (value) => H - (H * 0.92) * ((value - low) / span) - H * 0.04;
        const line = clean.map((value, i) => px(i).toFixed(2) + "," + py(value).toFixed(2)).join(" ");
        const area = "0," + H + " " + line + " " + W + "," + H;
        const up = clean[clean.length - 1] >= clean[0];
        const stroke = o.stroke || (up ? "var(--buy)" : "var(--sell)");
        const show = o.format || compact;

        host.innerHTML =
            '<svg viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="none" role="img" ' +
            'aria-label="' + esc(o.label || "series") + '">' +
            '<polygon points="' + area + '" fill="' + stroke + '" opacity="0.10"></polygon>' +
            '<polyline points="' + line + '" fill="none" stroke="' + stroke +
            '" stroke-width="1" vector-effect="non-scaling-stroke"></polyline>' +
            "</svg>" +
            '<div class="spark__tag spark__tag--tl">' + esc(o.label || "series") + "</div>" +
            (o.highLabel || o.lowLabel
                ? '<div class="spark__tag spark__tag--tr">' + esc(o.highLabel || "") + "</div>" +
                  '<div class="spark__tag spark__tag--bl">' + esc(o.lowLabel || "") + "</div>"
                : '<div class="spark__tag spark__tag--tr">' + esc(show(high)) + " high</div>" +
                  '<div class="spark__tag spark__tag--bl">' + esc(show(low)) + " low</div>") +
            '<div class="spark__tag spark__tag--br">' + esc(show(clean[clean.length - 1])) +
            (up ? " ▲" : " ▼") + "</div>";
    }

    function renderSpark(candles, label) {
        const rows = (candles || []).filter((c) => c && typeof c.c === "number");
        if (!rows.length) {
            drawSpark($("decision-spark"), [], { label: "recent closes" });
            return;
        }
        drawSpark($("decision-spark"), rows.map((c) => c.c), {
            label: label || "recent closes",
            high: Math.max(...rows.map((c) => (typeof c.h === "number" ? c.h : c.c))),
            low: Math.min(...rows.map((c) => (typeof c.l === "number" ? c.l : c.c))),
        });
    }

    function signed(value, places) {
        if (value === null || value === undefined || isNaN(Number(value))) return "—";
        const n = Number(value);
        return (n > 0 ? "+" : "") + n.toFixed(places === undefined ? 2 : places) + "%";
    }

    function money(value) {
        if (value === null || value === undefined || isNaN(Number(value))) return "—";
        return Number(value).toLocaleString(undefined, {
            minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function renderSymbols(rows) {
        const body = $("symbols-body");
        if (!body) return;
        if (!rows.length) {
            body.innerHTML = '<tr><td colspan="9" class="empty">No pairs yet — add one below.</td></tr>';
            return;
        }
        body.innerHTML = rows.map((row) => {
            const action = (row.last_action || "").toLowerCase();
            const position = row.position || {};
            const held = position.has_position
                ? (position.mode === "LIVE"
                    ? num(position.base_free, 6) + " " + (position.base_asset || "")
                    : num(position.paper_qty, 6) + " paper")
                : "flat";
            const armCell = state.isOwner
                ? '<td><button class="btn btn--tiny ' + (row.armed ? "btn--amber" : "btn--ghost") +
                  '" data-act="arm" data-symbol="' + esc(row.symbol) +
                  '" aria-pressed="' + Boolean(row.armed) + '" aria-label="Turn pair auto-trade ' +
                  (row.armed ? "off" : "on") + ' for ' + esc(row.symbol) + '">' +
                  (row.armed ? "ON" : "OFF") + "</button></td>"
                : '<td class="hint">' + (row.armed ? "ON" : "OFF") + "</td>";
            return "<tr>" + armCell +
                '<td><b>' + esc(row.symbol) + "</b><div class=\"hint\">" + esc(held) + "</div></td>" +
                "<td>" + esc(row.timeframe) + "</td>" +
                "<td>" + esc(row.engine_id) + "</td>" +
                '<td><span class="chip ' + (row.effective_mode === "LIVE" ? "chip--live" : "chip--test") +
                    '">' + esc(row.effective_mode) + "</span></td>" +
                '<td class="num">' + num(row.amount_per_trade_php, 2) + "</td>" +
                '<td><span class="chip chip--' + esc(action || "off") + '">' +
                    esc(row.last_action || "—") + "</span>" +
                    (row.last_confidence ? ' <span class="hint">' + row.last_confidence + "%</span>" : "") + "</td>" +
                '<td class="hint" title="' + esc(row.last_reason || row.last_error || "") + '">' +
                    esc(truncate(row.last_reason || row.last_error || "—", 62)) + "</td>" +
                "<td>" + esc(row.last_checked ? ago(row.last_checked) : "never") + "</td>" +
                (state.isOwner
                    ? '<td class="num"><button class="btn btn--tiny" data-act="edit" data-symbol="' +
                      esc(row.symbol) + '">edit</button> ' +
                      '<button class="btn btn--tiny btn--ghost" data-act="remove" data-symbol="' +
                      esc(row.symbol) + '">×</button></td>'
                    : '<td class="hint">—</td>') +
                "</tr>";
        }).join("");
    }

    function truncate(value, max) {
        const s = String(value === null || value === undefined ? "" : value);
        return s.length > max ? s.slice(0, max - 1) + "…" : s;
    }

    function renderAccount(payload) {
        const account = payload.paper_wallet || payload.account || {};
        const paperWallet = payload.paper_wallet || account;
        const sourceChip = $("wallet-source");
        if (sourceChip) {
            sourceChip.textContent = "USER wallet";
            sourceChip.className = "chip chip--test";
        }
        const note = $("wallet-note");
        if (note) {
            note.textContent = paperWallet
                ? "cash " + num(paperWallet.cash_php, 2) + " PHP · equity " +
                  num(paperWallet.equity_php, 2) + " PHP"
                : "paper wallet balance unavailable";
        }

        const body = $("balances-body");
        const rows = account.balances || [];
        body.innerHTML = rows.length
            ? rows.map((row) => "<tr><td>" + esc(row.asset) + '</td><td class="num">' + num(row.free, 8) +
                '</td><td class="num">' + num(row.locked, 8) + '</td><td class="num">' +
                (row.php_value === null || row.php_value === undefined ? "—" : num(row.php_value, 2)) +
                "</td></tr>").join("")
            : '<tr><td colspan="4" class="empty">No balances yet — top up to start paper trading.</td></tr>';

    }

    function renderOrders(payload) {
        const body = $("orders-body");
        const rows = payload.orders || [];
        const walletFlow = (entries) => Array.isArray(entries) && entries.length
            ? entries.map((entry) => esc(entry.asset) + " " +
                esc(Number(entry.quantity).toLocaleString(undefined, {
                    maximumFractionDigits: 12
                }))).join("<br>")
            : "—";
        body.innerHTML = rows.length
            ? rows.map((row) => {
                const side = (row.side || "").toLowerCase();
                const status = (row.status || "").toLowerCase();
                const chip = status === "live" ? "chip--ok"
                    : (status === "rejected" ? "chip--bad" : (status === "skipped" ? "chip--off" : "chip--test"));
                const pnl = row.realized_pnl_php;
                const pnlText = pnl === null || pnl === undefined
                    ? "—"
                    : (Number(pnl) > 0 ? "+" : "") + num(pnl, 2) + " PHP";
                const pnlTitle = row.realized_pnl_php !== null && row.realized_pnl_php !== undefined
                    ? "FIFO proceeds: " + num(row.fifo_proceeds_php, 2) +
                      " PHP; FIFO cost basis: " + num(row.fifo_cost_basis_php, 2) +
                      " PHP; estimated fees: " + num(row.fee_php, 2) + " PHP"
                    : "Estimated at 0.35% round-trip fee";
                return "<tr>" +
                    "<td>" + esc(dateTimeStamp(row.created_at)) + "</td>" +
                    "<td>" + esc(row.symbol) + "</td>" +
                    '<td><span class="chip chip--' + esc(side) + '">' + esc(row.side) + "</span></td>" +
                    '<td><span class="chip ' + chip + '">' + esc(row.status) + "</span></td>" +
                    "<td>" + esc(row.source) + "</td>" +
                    '<td class="num">' + (row.quote_qty ? num(row.quote_qty, 2) : "—") + "</td>" +
                    '<td class="num">' + (row.quantity ? compact(row.quantity) : "—") + "</td>" +
                    '<td class="num">' + walletFlow(row.wallet_debited) + "</td>" +
                    '<td class="num">' + walletFlow(row.wallet_credited) + "</td>" +
                    '<td class="num" title="' + esc(pnlTitle) + '" style="color:' +
                    (pnl === null || pnl === undefined ? "inherit" : (Number(pnl) >= 0 ? "var(--buy)" : "var(--sell)")) +
                    '">' + esc(pnlText) + "</td>" +
                    '<td class="hint" title="' + esc(row.error || row.reason || "") + '">' +
                    esc(truncate(row.error || row.reason || "—", 46)) + "</td>" +
                    "</tr>";
            }).join("")
            : '<tr><td colspan="11" class="empty">No orders yet.</td></tr>';
        text("orders-note", (payload.orders_today || 0) + " orders today");
        renderLastTrade(rows);
    }

    /* A trade has to be obvious, not buried in the ledger. */
    function renderLastTrade(rows) {
        const node = $("last-trade");
        const newest = (rows || [])[0];
        if (!node) return;
        if (!newest) {
            node.textContent = "no trades yet";
            node.className = "last-trade";
            return;
        }
        const status = (newest.status || "").toUpperCase();
        const notable = status === "LOCAL" || status === "LIVE" || status === "REJECTED";
        const size = newest.quantity ? compact(newest.quantity) + " " +
            String(newest.symbol || "").replace("PHP", "") :
            (newest.quote_qty ? num(newest.quote_qty, 2) + " PHP" : "");
        const label = newest.side + " " + newest.symbol + (size ? " · " + size : "") +
            " · " + status;
        node.textContent = label;
        node.className = "last-trade " + (status === "LIVE" ? "is-live"
            : (status === "REJECTED" ? "is-bad" : (status === "LOCAL" ? "is-paper" : "")));

        if (state.ordersLoaded && newest.id !== state.lastOrderId && notable) {
            toast("Trade: " + label, status === "REJECTED" ? "err" : "ok");
            node.classList.add("is-new");
            setTimeout(() => node.classList.remove("is-new"), 4000);
        }
        state.lastOrderId = newest.id;
        state.ordersLoaded = true;
    }

    function renderSignals(payload) {
        const body = $("signals-body");
        const rows = payload.signals || [];
        body.innerHTML = rows.length
            ? rows.map((row) =>
                "<tr><td>" + esc(clockStamp(row.created_at)) + "</td><td>" + esc(row.symbol) +
                '</td><td><span class="chip chip--' + esc((row.action || "").toLowerCase()) + '">' +
                esc(row.action) + '</span></td><td class="num">' + (row.confidence || 0) +
                '</td><td class="hint" title="' + esc(row.reason) + '">' +
                esc(truncate(row.reason, 70)) + "</td></tr>").join("")
            : '<tr><td colspan="5" class="empty">No verdicts recorded yet.</td></tr>';
    }

    function renderLog(payload) {
        const box = $("log-box");
        if (!box) return;
        const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 24;
        const lines = payload.lines || [];
        box.innerHTML = lines.length
            ? lines.map((line) => {
                const isErr = /ERROR|Traceback|rejected/i.test(line);
                return '<span class="' + (isErr ? "err" : "") + '">' + esc(line) + "</span>";
            }).join("\n")
            : esc(payload.note || "no log output yet");
        if (atBottom) box.scrollTop = box.scrollHeight;
        text("log-path", payload.path || "");
    }

    function fillSymbolSelectors() {
        const rows = state.symbols || [];
        const options = rows.map((row) => '<option value="' + esc(row.symbol) + '">' +
            esc(row.symbol) + " · " + esc(row.timeframe) + " · " + esc(row.engine_id) + "</option>").join("");
        ["decision-symbol", "manual-symbol"].forEach((id) => {
            const select = $(id);
            if (!select) return;
            const previous = select.value || state.selectedSymbol;
            select.innerHTML = options || '<option value="">no pairs configured</option>';
            const wanted = rows.some((r) => r.symbol === previous)
                ? previous : (rows[0] && rows[0].symbol) || "";
            select.value = wanted;
        });

        if (!state.autoPicked && rows.length) {
            state.autoPicked = true;
            state.selectedSymbol = rows[0].symbol;
        }
        if (!state.selectedSymbol && rows.length) state.selectedSymbol = rows[0].symbol;
    }

    /* ---------------------------------------------------------- loaders --- */
    async function loadSettings() {
        const payload = await api("api/settings/");
        state.settings = payload.settings;
        state.engines = payload.engines || [];
        state.params = payload.engine_params || [];
        window.TRADING_TIMEFRAMES = payload.timeframes || [];
        window.TRADING_TICK_URL = payload.settings.tick_url || "";

        const engineSelect = $("engine-select");
        engineSelect.innerHTML = state.engines.map((engine) =>
            '<option value="' + esc(engine.id) + '">' + esc(engine.label) + "</option>").join("");
        engineSelect.value = payload.settings.engine_id;
        text("engine-blurb", (state.engines.find((e) => e.id === payload.settings.engine_id) || {}).description || "");

        $("set-auto").checked = Boolean(payload.settings.auto_trade);
        $("set-amount").value = payload.settings.amount_per_trade_php;
        if (!$("sym-amount").value) {
            $("sym-amount").value = payload.settings.amount_per_trade_php;
        }
        $("set-max-order").value = payload.settings.max_order_php;
        $("set-max-orders").value = payload.settings.max_orders_per_day;
        $("set-dry-run").checked = Boolean(payload.settings.live_dry_run);
        $("set-default-symbol").value = payload.settings.default_symbol;
        $("set-default-timeframe").value = payload.settings.default_timeframe;
        setModeSegments(payload.settings.mode);
        renderParams(payload.settings.engine_params);

        state.isOwner = Boolean(payload.settings.is_owner);
        state.canTradeLive = Boolean(payload.settings.can_trade_live);
        applyAccess();
        $("tick-url").textContent = window.TRADING_TICK_URL ||
            "(optional endpoint disabled — no TRADING_TICK_TOKEN)";
        updateGuide(payload.settings, null);
    }

    /* ---------------------------------------------------- guest access --- */
    function applyAccess() {
        const owner = !!state.isOwner;
        const canLive = !!state.canTradeLive;
        ["btn-save-settings", "btn-disarm", "btn-reset-engine",
         "btn-start", "btn-pause", "btn-stop", "btn-check", "btn-save-symbol",
         "btn-clear-symbol", "btn-save-all-pairs", "btn-reset-params"].forEach((id) => {
            const el = $(id);
            if (el) el.style.display = owner ? "" : "none";
        });
        const note = $("manual-live-note");
        if (note) {
            note.textContent = owner || canLive
                ? ""
                : "Paper only — live orders need the owner's approval.";
        }
        const badge = $("guest-badge");
        if (badge) badge.style.display = owner ? "none" : "";
        const adminLink = $("admin-users-link");
        if (adminLink) {
            adminLink.href = window.TRADING_ADMIN_USERS_URL || "/trading/admin/users/";
            adminLink.style.display = owner ? "" : "none";
        }
    }

    async function loadSymbols() {
        const payload = await api("api/symbols/?positions=1");
        state.symbols = payload.symbols || [];
        renderSymbols(state.symbols);
        fillSymbolSelectors();
    }

    function renderAvailablePairs(pairs) {
        state.pairs = pairs || [];
        $("pair-list").innerHTML = state.pairs.slice(0, 400).map((pair) =>
            '<option value="' + esc(pair.symbol) + '">' + esc(pair.base) + " / " +
            esc(pair.quote) + "</option>").join("");
        text("available-pairs-note", state.pairs.length
            ? state.pairs.length + " active PHP pairs fetched."
            : "No active PHP pairs were returned.");
        $("available-pairs-summary").textContent =
            "Show fetched pairs (" + state.pairs.length + ")";
        $("available-pairs-list").textContent =
            state.pairs.map((pair) => pair.symbol).join(" · ");
    }

    async function fetchAvailablePairs() {
        const payload = await api("api/exchange/?quote=PHP");
        renderAvailablePairs(payload.pairs || []);
        toast("Fetched " + state.pairs.length + " active PHP pairs.", "ok");
    }

    async function saveAllPairs() {
        if (!state.pairs.length) {
            toast("Fetch available PHP pairs first.", "err");
            return;
        }
        const ok = await ask("Save all <b>" + state.pairs.length +
            "</b> active PHP pairs? New pairs will have pair auto-trade OFF.", {
                title: "Save all PHP pairs", confirmLabel: "Save all",
            });
        if (!ok) return;
        const payload = await api("api/symbols/save-all/", {
            method: "POST", body: {},
        });
        toast(payload.added + " pair(s) added; " +
            payload.already_tracked + " already tracked. New pairs are OFF.", "ok");
        await loadSymbols();
    }

    async function loadOrders() {
        renderOrders(await api("api/orders/?limit=60"));
    }

    async function loadSignals() {
        renderSignals(await api("api/signals/?limit=40"));
    }

    async function loadAccount() {
        try {
            const payload = await api("api/account/");
            renderAccount(payload);
            return true;
        } catch (err) {
            // A failed account call is usually the IP allowlist (or a network
            // blip), not a bug: say so in the card instead of leaving stale rows.
            const payload = err.payload || {};
            const message = payload.ip_whitelist
                ? "The exchange refused the account call: this IP is not on the API key's " +
                  "allowlist. Turn IP restriction off for the key, or add this IP."
                : err.message;
            renderAccountError(message);
            return false;
        }
    }

    function renderAccountError(message) {
        const body = $("balances-body");
        if (body) {
            body.innerHTML = '<tr><td colspan="4" class="empty">' + esc(message) + "</td></tr>";
        }
        text("wallet-note", "paper wallet balance could not be refreshed");
    }

    async function loadLog() {
        renderLog(await api("api/log/?lines=140"));
    }

    async function previewSignal(symbolOverride) {
        const symbol = symbolOverride || ($("decision-symbol").value || state.selectedSymbol);
        if (!symbol) {
            toast("Add a pair first.", "err");
            return;
        }
        state.selectedSymbol = symbol;
        const engine = $("engine-select").value;
        const timeframe = $("decision-timeframe").value;
        try {
            const payload = await api("api/signal/?symbol=" + encodeURIComponent(symbol) +
                "&timeframe=" + encodeURIComponent(timeframe) +
                "&engine=" + encodeURIComponent(engine));
            state.preview = payload;
            renderDecision(payload.decision, payload);
            $("decision-symbol").value = symbol;
        } catch (err) {
            renderDecision({ action: "HOLD", reason: err.message, confidence: 0 }, null);
            toast(err.message, "err");
        }
    }

    /* ---------------------------------------------------------- actions -- */
    function setModeSegments(mode) {
        document.querySelectorAll("#mode-segmented button").forEach((button) => {
            const isActive = button.getAttribute("data-mode") === mode;
            button.classList.toggle("is-active", isActive);
            button.classList.toggle("is-live", isActive && mode === "LIVE");
        });
    }

    async function saveSettings() {
        const body = {
            mode: (document.querySelector("#mode-segmented button.is-active") || {}).dataset?.mode || "TEST",
            auto_trade: $("set-auto").checked,
            engine_id: $("engine-select").value,
            engine_params: collectParams(),
            default_symbol: $("set-default-symbol").value,
            default_timeframe: $("set-default-timeframe").value,
            amount_per_trade_php: Number($("set-amount").value),
            max_order_php: Number($("set-max-order").value),
            max_orders_per_day: Number($("set-max-orders").value),
            live_dry_run: $("set-dry-run").checked,
        };
        if (body.mode === "LIVE" && body.auto_trade) {
            const ok = await ask("Switch to <b>LIVE</b> with auto-trade ON?<br>" +
                "Real orders will be sent to the connected exchange for every pair set to ON.", {
                title: "Enable live trading", confirmLabel: "Go live", danger: true,
                requireText: "LIVE",
            });
            if (!ok) return;
        }
        await api("api/settings/save/", { method: "POST", body });
        state.settings = Object.assign({}, state.settings, body);
        toast("Settings saved.", "ok");
        await refreshCore();
    }

    async function topUpWallet() {
        const amount = parseFloat($("wallet-topup-amount").value);
        if (!amount || amount <= 0) {
            toast("Enter a top-up amount above zero.", "err");
            return;
        }
        const payload = await api("api/wallet/topup/", {
            method: "POST", body: { amount_php: amount },
        });
        toast("Topped up. Wallet cash: " + num(payload.topup, 2) + " PHP.", "ok");
        await loadAccount();
        await loadOrders();
    }

    async function loadEngineParams(engineId, values) {
        const payload = await api("api/engines/?engine=" + encodeURIComponent(engineId));
        state.params = payload.params || [];
        renderParams(values || payload.defaults);
        text("engine-blurb", (state.engines.find((e) => e.id === engineId) || {}).description || "");
    }

    async function saveSymbol() {
        const body = {
            symbol: $("sym-symbol").value.trim().toUpperCase(),
            timeframe: $("sym-timeframe").value,
            engine_id: $("sym-engine").value,
            amount_per_trade_php: Number($("sym-amount").value),
            order_cooldown_bars: Number($("sym-cooldown").value),
            one_position_only: $("sym-oneonly").checked,
            armed: $("sym-armed").checked,
            mode: $("sym-mode").value,
        };
        if (!body.symbol) { toast("Enter a pair, e.g. BTCPHP.", "err"); return; }
        if (body.armed) {
            const ok = await ask("Turn pair auto-trade ON for <b>" + esc(body.symbol) +
                "</b> in <b>LIVE</b> mode? This also switches the global mode to LIVE. " +
                "Any pair set to ON may place real orders when global auto-trade is on.", {
                title: "Enable pair auto-trade", confirmLabel: "Turn on", danger: true,
            });
            if (!ok) return;
            body.mode = "LIVE";
        }
        const payload = await api("api/symbols/save/", { method: "POST", body });
        toast(payload.created ? "Pair added." : "Pair updated.", "ok");
        $("sym-symbol").value = "";
        await loadSettings();
        await loadSymbols();
    }

    async function editSymbol(symbol) {
        const row = state.symbols.find((r) => r.symbol === symbol);
        if (!row) return;
        $("sym-symbol").value = row.symbol;
        $("sym-timeframe").value = row.timeframe;
        const engineSelect = $("sym-engine");
        if (!Array.from(engineSelect.options).some((o) => o.value === row.engine_id)) {
            engineSelect.innerHTML = state.engines.map((e) =>
                '<option value="' + esc(e.id) + '">' + esc(e.label) + "</option>").join("");
        }
        engineSelect.value = row.engine_id;
        $("sym-amount").value = row.amount_per_trade_php;
        $("sym-cooldown").value = row.order_cooldown_bars;
        $("sym-oneonly").checked = Boolean(row.one_position_only);
        $("sym-armed").checked = Boolean(row.armed);
        $("sym-mode").value = row.mode;
        $("sym-symbol").focus();
        toast("Loaded " + symbol + " into the form — change what you need and press Save.", "info");
    }

    async function toggleArm(symbol) {
        const row = state.symbols.find((r) => r.symbol === symbol);
        if (!row) return;
        const armed = !row.armed;
        if (armed) {
            const ok = await ask("Turn pair auto-trade ON for <b>" + esc(symbol) +
                "</b> in <b>LIVE</b> mode? This also switches the global mode to LIVE. " +
                "Any pair set to ON may place real orders when global auto-trade is on.", {
                title: "Enable pair auto-trade", confirmLabel: "Turn on", danger: true,
            });
            if (!ok) return;
        }
        const body = armed
            ? { symbol, armed: true, mode: "LIVE" }
            : { symbol, armed: false };
        await api("api/symbols/save/", { method: "POST", body });
        if (armed) await loadSettings();
        await loadSymbols();
    }

    async function removeSymbol(symbol) {
        const ok = await ask("Stop tracking <b>" + esc(symbol) + "</b>? Existing orders stay in the ledger.", {
            title: "Remove pair", confirmLabel: "Remove", danger: true,
        });
        if (!ok) return;
        await api("api/symbols/delete/", { method: "POST", body: { symbol } });
        toast("Removed " + symbol + ".", "ok");
        await loadSymbols();
    }

    async function manualOrder(side) {
        const symbol = $("manual-symbol").value;
        if (!symbol) { toast("Add a pair first.", "err"); return; }
        const amount = Number($("manual-amount").value);
        const mode = state.settings ? state.settings.mode : "TEST";
        if (!amount || amount <= 0) { toast("Enter an amount in PHP.", "err"); return; }

        const live = mode === "LIVE";
        const ok = await ask("Place a <b>" + side + '</b> MARKET order on <b>' + esc(symbol) +
            "</b> for about <b>" + num(amount, 2) + " PHP</b>?" +
            (live ? "<br><span class=\"hint hint--bad\">LIVE — this spends real money.</span>"
                  : "<br><span class=\"hint\">TEST — recorded locally only.</span>"), {
            title: side + " order", confirmLabel: side, danger: live,
            requireText: live ? "LIVE" : "",
        });
        if (!ok) return;

        try {
            const payload = await api("api/order/", {
                method: "POST",
                body: { symbol, side, amount_php: amount, mode },
            });
            toast(payload.status + " · " + symbol + " " + side +
                (payload.status === "SKIPPED" ? " — " + (payload.error || "") : ""),
                payload.status === "LIVE" ? "ok" : (payload.status === "SKIPPED" ? "info" : "ok"));
        } catch (err) {
            toast("Order not placed: " + err.message, "err");
        }
        await Promise.all([loadOrders(), loadAccount(), loadSymbols(), loadSignals()]);
    }

    async function control(action, minutes) {
        const body = { action };
        if (minutes) body.minutes = minutes;
        if (action === "stop") {
            const ok = await ask("Turn auto-trade OFF? Signals keep being recorded, nothing is sent.", {
                title: "Stop trading", confirmLabel: "Stop", danger: true,
            });
            if (!ok) return;
        }
        try {
            const payload = await api("api/control/", { method: "POST", body });
            toast(payload.note || action, "ok");
            if (payload.result) {
                toast(payload.result.orders_placed + " order(s), " +
                    payload.result.symbols_checked + " symbol(s) checked.", "info");
            }
        } catch (err) {
            toast(err.message, "err");
        }
        await refreshCore();
    }

    /* --------------------------------------------------------------- lab -- */
    function currentSymbol() {
        return ($("decision-symbol") && $("decision-symbol").value) || state.selectedSymbol || "";
    }

    /* Which parameter set is actually in force for the selected pair?
       Per-symbol params win over the global ones (the trader merges them that
       way), so the lab must start from the same place or it would be testing
       something the bot never runs. */
    function effectiveParams() {
        const row = state.symbols.find((r) => r.symbol === currentSymbol());
        if (row && row.engine_params && Object.keys(row.engine_params).length) {
            return row.engine_params;
        }
        return (state.settings && state.settings.engine_params) || {};
    }

    function applyScope() {
        const row = state.symbols.find((r) => r.symbol === currentSymbol());
        return (row && row.engine_params && Object.keys(row.engine_params).length)
            ? { symbol: row.symbol } : {};
    }

    function scopeLabel(scope) {
        return scope && scope.symbol ? "for " + scope.symbol : "for every pair";
    }

    async function runBacktest() {
        const symbol = currentSymbol();
        if (!symbol) { toast("Add a traded pair first.", "err"); return; }
        const button = $("btn-backtest");
        button.disabled = true;
        button.textContent = "Running…";
        setGuideStep(2, false, "training…", true);
        $("lab-status").textContent = "backtesting " + symbol + "…";
        try {
            const payload = await api("api/backtest/", {
                method: "POST",
                body: {
                    symbol,
                    timeframe: $("decision-timeframe").value,
                    engine_id: $("engine-select").value,
                    params: effectiveParams(),
                    bars: Number($("bt-bars").value),
                    max_hold_bars: Number($("bt-maxhold").value) || 0,
                    save: true,
                },
            });
            state.backtest = payload;
            renderBacktest(payload);
            updateGuide(state.settings, null);
            const result = $("bt-result");
            if (result) result.scrollIntoView({ behavior: "smooth", block: "start" });
            toast("Backtest: " + signed(payload.total_return_pct) + " over " +
                payload.bars + " candles, " + payload.trades + " trades.",
                payload.total_return_pct > 0 ? "ok" : "info");
        } catch (err) {
            $("bt-result").innerHTML = '<p class="hint hint--bad">' + esc(err.message) + "</p>";
            updateGuide(state.settings, null);
            toast(err.message, "err");
        } finally {
            button.disabled = false;
            button.textContent = "Run";
            $("lab-status").textContent = "";
        }
    }

    function renderBacktest(r) {
        const host = $("bt-result");
        if (!host) return;
        const up = r.total_return_pct > 0;
        const cls = r.total_return_pct === 0 ? "is-flat" : (up ? "is-up" : "is-down");
        const quality = { ok: "chip--ok", thin: "chip--test", insufficient: "chip--bad" }[r.sample_quality]
            || "chip--off";

        const metrics = [
            ["Return", signed(r.total_return_pct)],
            ["Buy &amp; hold", signed(r.buy_hold_return_pct)],
            ["Trades", r.trades + " (W" + r.wins + "/L" + r.losses + ")"],
            ["Win rate", num(r.win_rate_pct, 1) + "%"],
            ["Profit factor", r.profit_factor === null ? "n/a" : num(r.profit_factor, 2)],
            ["Max drawdown", num(r.max_drawdown_pct, 2) + "%"],
            ["Exposure", num(r.exposure_pct, 1) + "%"],
            ["Candles", num(r.bars, 0) + " (warm-up " + r.warmup + ")"],
            ["Method", r.method],
            ["Wall clock", num(r.elapsed, 2) + "s"],
        ].map(([k, v]) =>
            '<div class="kv__row"><span class="kv__k">' + k +
            '</span><span class="kv__v">' + esc(v) + "</span></div>").join("");

        const caveats = (r.caveats || []).length
            ? '<ul class="caveats">' + r.caveats.map((c) => "<li>" + esc(c) + "</li>").join("") + "</ul>"
            : "";

        // A 0.00% headline without context reads like a broken backtest.  Say
        // plainly that the engine never opened a position in this window.
        const zeroNote = (Number(r.trades) === 0)
            ? '<p class="hint hint--warn">No trade was opened in this window — the ' +
              "engine's entry conditions never fired. Try more candles, a lower " +
              "timeframe, or press <b>Train / improve</b> to search for parameters " +
              "that actually trade this pair.</p>"
            : "";

        const trades = (r.closed_trades || []).slice(-8).reverse();
        const tradesTable = trades.length
            ? '<div class="scroll" style="max-height:150px"><table class="cand-table">' +
              "<thead><tr><th>Exit</th><th class=\"num\">P/L</th><th class=\"num\">Bars</th>" +
              "<th>Reason</th></tr></thead><tbody>" +
              trades.map((t) =>
                  "<tr><td>" + esc(t.exit_time) + '</td><td class="num" style="color:' +
                  (t.pnl_pct > 0 ? "var(--buy)" : "var(--sell)") + '">' + signed(t.pnl_pct) +
                  '</td><td class="num">' + t.bars_held + "</td><td>" + esc(t.reason || "—") +
                  "</td></tr>").join("") +
              "</tbody></table></div>"
            : "";

        host.innerHTML =
            '<div class="lab__headline">' +
                "<div><span class=\"lab__big " + cls + "\">" + signed(r.total_return_pct) + "</span>" +
                '<div class="mini-note">window ' + esc(r.window_start) + " → " +
                esc(r.window_end) + "</div></div>" +
                '<div style="text-align:right">' +
                    '<span class="chip ' + (up ? "chip--ok" : "chip--bad") + '">' +
                    esc(r.verdict) + "</span><br>" +
                    '<span class="chip ' + quality + '">' + esc(r.sample_quality) + " sample</span><br>" +
                    '<span class="chip ' + (r.beats_buy_hold ? "chip--ok" : "chip--off") + '">' +
                    (r.beats_buy_hold ? "beats holding" : "loses to holding") + "</span>" +
                "</div>" +
            "</div>" +
            '<div class="spark"><div id="bt-spark"></div></div>' +
            '<div class="metric-grid">' + metrics + "</div>" +
            caveats + tradesTable;

        drawSpark($("bt-spark"), (r.equity || []).map((p) => p.c),
                  { label: "equity", format: money });
    }

    /* ------------------------------------------------------ train/tune -- */
    async function trainEngine() {
        const symbol = currentSymbol();
        if (!symbol) { toast("Add a traded pair first.", "err"); return; }
        if (!state.isOwner) {
            toast("Only the owner can apply trained parameters — showing a backtest instead.", "info");
            return runBacktest();
        }
        const button = $("guide-train-btn");
        button.disabled = true;
        button.textContent = "Training…";
        setGuideStep(2, false, "training…", true);
        const iterations = Number(($("tune-iterations") || {}).value) || 8;
        const minTrades = Number(($("tune-min-trades") || {}).value) || 3;
        try {
            const payload = await api("api/tune/", {
                method: "POST",
                body: {
                    symbol,
                    timeframe: $("decision-timeframe").value,
                    engine_id: $("engine-select").value,
                    params: effectiveParams(),
                    bars: Number($("bt-bars").value) || 2000,
                    iterations,
                    min_trades: minTrades,
                    max_seconds: 20,
                    apply_best: true,
                    per_symbol: false,
                },
            });
            state.tune = payload;
            if ($("tune-result")) renderTune(payload);

            const applied = payload.applied || {};
            if (payload.improved && applied.ok !== false) {
                await loadSettings();
                await loadEngineParams(state.settings.engine_id,
                                       state.settings.engine_params);
                toast("Trained on " + payload.iterations_done + " candidates — best " +
                    signed(payload.best.total_return_pct) + " over " +
                    payload.best.trades + " trades. Parameters applied.", "ok");
                await runBacktest();          // show the improved configuration
            } else if (payload.best && payload.best.trades > 0) {
                toast("Training found nothing better than your current settings (" +
                    payload.best.trades + " trades). Try more candles or another engine.", "info");
                updateGuide(state.settings, null);
            } else {
                toast("Training found no parameter set that trades this pair in this " +
                    "window — use more candles, a lower timeframe, or another engine.", "err");
                updateGuide(state.settings, null);
            }
            const host = $("tune-result");
            if (host) host.scrollIntoView({ behavior: "smooth", block: "start" });
        } catch (err) {
            updateGuide(state.settings, null);
            toast(err.message, "err");
        } finally {
            button.disabled = false;
            button.textContent = "Train / improve";
        }
    }

    async function runTune() {
        const symbol = currentSymbol();
        if (!symbol) { toast("Add a traded pair first.", "err"); return; }
        const button = $("btn-tune");
        button.disabled = true;
        button.textContent = "Tuning…";
        const iterations = Number($("tune-iterations").value) || 6;
        $("lab-status").textContent = "tuning " + symbol +
            " (up to " + iterations + " candidates, ~15s)…";
        try {
            const payload = await api("api/tune/", {
                method: "POST",
                body: {
                    symbol,
                    timeframe: $("decision-timeframe").value,
                    engine_id: $("engine-select").value,
                    params: effectiveParams(),
                    bars: Number($("bt-bars").value),
                    iterations,
                    min_trades: Number($("tune-min-trades").value) || 0,
                    max_seconds: 15,
                },
            });
            state.tune = payload;
            renderTune(payload);
            toast("Tuned: " + payload.iterations_done + " candidates, " +
                payload.eligible_candidates + " with enough trades" +
                (payload.stopped_early ? " (stopped early)" : "") + ".",
                payload.improved ? "ok" : "info");
        } catch (err) {
            $("tune-result").innerHTML = '<p class="hint hint--bad">' + esc(err.message) + "</p>";
            toast(err.message, "err");
        } finally {
            button.disabled = false;
            button.textContent = "Tune";
            $("lab-status").textContent = "";
        }
    }

    function renderTune(t) {
        const host = $("tune-result");
        if (!host) return;
        const best = t.best || {};
        const base = t.baseline || {};

        const note = t.note
            ? '<ul class="caveats"><li>' + esc(t.note) + "</li></ul>"
            : "";

        const rows = (t.candidates || []).map((c, index) => {
            const isBase = JSON.stringify(c.params) === JSON.stringify(t.current_params);
            const isBest = index === 0;
            const params = Object.entries(c.params)
                .map(([k, v]) => k + "=" + v).join(" ");
            return '<tr class="' + (isBest ? "is-best" : (isBase ? "is-baseline" : "")) + '">' +
                '<td class="num">' + signed(c.total_return_pct) + "</td>" +
                '<td class="num">' + c.trades + "</td>" +
                '<td class="num">' + num(c.win_rate_pct, 0) + "%</td>" +
                '<td class="num">' + num(c.max_drawdown_pct, 2) + "%</td>" +
                '<td>' + (c.eligible
                    ? '<span class="chip chip--ok">ok</span>'
                    : '<span class="chip chip--off">few trades</span>') + "</td>" +
                '<td class="cand-entry" title="' + esc(params) + '">' + esc(truncate(params, 46)) + "</td>" +
                '<td class="num"><button class="btn btn--tiny" data-apply="' + index +
                '">Apply</button></td>' +
                "</tr>";
        }).join("");

        host.innerHTML =
            '<div class="lab__headline">' +
                '<div><span class="lab__big ' + (best.total_return_pct > 0 ? "is-up" : "is-down") + '">' +
                signed(best.total_return_pct) + '</span><div class="mini-note">best of ' +
                t.iterations_done + ' candidates · now ' + signed(base.total_return_pct) +
                "</div></div>" +
                '<div style="text-align:right">' +
                '<span class="chip ' + (t.improved ? "chip--ok" : "chip--off") + '">' +
                (t.improved ? "improvement found" : "no better config") + "</span><br>" +
                '<span class="chip chip--test">' + t.eligible_candidates + " of " +
                t.iterations_done + " eligible</span><br>" +
                '<span class="chip chip--off">' + num(t.elapsed, 1) + "s" +
                (t.stopped_early ? " · stopped early" : "") + "</span></div>" +
            "</div>" +
            note +
            (rows
                ? '<div class="scroll" style="max-height:240px"><table class="cand-table"><thead><tr>' +
                  '<th class="num">Return</th><th class="num">Trades</th><th class="num">Win</th>' +
                  '<th class="num">MaxDD</th><th>Evidence</th><th>Parameters</th><th></th>' +
                  "</tr></thead><tbody>" + rows + "</tbody></table></div>" +
                  '<div class="row"><button class="btn btn--amber btn--tiny" id="btn-apply-best">' +
                  "Apply best</button>" +
                  '<span class="mini-note">applied ' + esc(scopeLabel(applyScope())) +
                  " · window " + esc(t.window_start) + " → " + esc(t.window_end) + "</span></div>"
                : '<p class="mini-note">No candidates evaluated.</p>');

        const applyBest = $("btn-apply-best");
        if (applyBest) {
            applyBest.addEventListener("click", () => swallow(() => applyParams(best.params)));
        }
        host.querySelectorAll("button[data-apply]").forEach((button) => {
            button.addEventListener("click", () => swallow(() => {
                const candidate = t.candidates[Number(button.getAttribute("data-apply"))];
                return applyParams(candidate.params);
            }));
        });
    }

    async function applyParams(params) {
        const scope = applyScope();
        const payload = await api("api/engines/apply/", {
            method: "POST",
            body: Object.assign({ engine_id: $("engine-select").value, params }, scope),
        });
        toast("Parameters applied " + scopeLabel(scope) + ".", "ok");
        await loadSettings();
        await loadEngineParams($("engine-select").value, payload.params);
        return payload;
    }

    async function resetParams() {
        const scope = applyScope();
        const ok = await ask("Restore <b>" + esc($("engine-select").value) +
            "</b> to its factory parameters " + esc(scopeLabel(scope)) + "?", {
            title: "Reset engine defaults", confirmLabel: "Reset",
        });
        if (!ok) return;
        const payload = await api("api/engines/reset/", {
            method: "POST",
            body: Object.assign({ engine_id: $("engine-select").value }, scope),
        });
        toast("Engine reset to defaults " + scopeLabel(scope) + ".", "ok");
        await loadSettings();
        await loadEngineParams($("engine-select").value, payload.defaults);
    }

    /* ------------------------------------------------------------- poll --- */
    async function refreshCore(force) {
        if (state.busy) return;
        state.busy = true;
        let failed = false;
        state.pollCount = (state.pollCount || 0) + 1;
        const tick = state.pollCount;
        try {
            const status = await api("api/status/");
            renderStatus(status);
        } catch (err) {
            failed = true;
            text("loop-state", "API ERROR");
            text("loop-note", err.message);
        }
        try {
            // Signals and the ledger move on bar timescales, so they do not need
            // the same cadence as the loop status.  The account card is the
            // expensive one: in LIVE mode it is a *signed* exchange call, and
            // polling that every few seconds is how an IP gets rate-limited and
            // then banned.  Once a minute is plenty.
            const jobs = [loadSymbols().catch(() => { failed = true; })];
            if (tick % 3 === 0 || force) {
                jobs.push(loadOrders().catch(() => {}), loadSignals().catch(() => {}));
            }
            if (tick % 15 === 0 || force) {
                jobs.push(loadAccount().catch(() => {}), loadLog().catch(() => {}));
            }
            await Promise.all(jobs);
        } finally {
            state.busy = false;
            advanceRail(failed);
        }
    }

    function pollDelay() {
        return document.hidden ? POLL_HIDDEN_MS : POLL_VISIBLE_MS;
    }

    function schedulePoll() {
        if (state.timer) clearTimeout(state.timer);
        state.timer = setTimeout(async () => {
            await refreshCore();
            schedulePoll();
        }, pollDelay());
    }

    /* ------------------------------------------------------------- wire --- */
    function bind() {
        $("btn-save-settings").addEventListener("click", () => swallow(saveSettings));
        $("engine-select").addEventListener("change", (event) =>
            swallow(() => loadEngineParams(event.target.value, null)));
        document.querySelectorAll("#mode-segmented button").forEach((button) => {
            button.addEventListener("click", () => {
                setModeSegments(button.getAttribute("data-mode"));
                text("mode-hint", button.getAttribute("data-mode") === "LIVE"
                    ? "LIVE sends real orders — the global switch also caps every symbol."
                    : "TEST records orders locally; nothing leaves this server.");
            });
        });
        $("set-auto").addEventListener("change", (event) => {
            if (event.target.checked) {
                toast("Press Save to apply auto-trade.", "info");
            }
        });

        $("btn-wallet-topup").addEventListener("click", () => swallow(topUpWallet));

        $("guide-engine-btn").addEventListener("click", () => {
            if (!state.isOwner) {
                toast("Only the owner can change the engine — ask them to pick one.", "err");
                return;
            }
            const select = $("engine-select");
            if (!select) return;
            const card = select.closest("section");
            if (card) {
                card.classList.add("is-highlight");
                setTimeout(() => card.classList.remove("is-highlight"), 1800);
            }
            select.scrollIntoView({ behavior: "smooth", block: "center" });
            select.focus();
            toast("Pick an engine in the highlighted card, then press Save.", "info");
        });
        $("guide-train-btn").addEventListener("click", () => swallow(trainEngine));
        $("guide-live-btn").addEventListener("click", () => swallow(goLiveFromGuide));

        $("btn-save-symbol").addEventListener("click", () => swallow(saveSymbol));
        $("btn-fetch-pairs").addEventListener("click", () => swallow(fetchAvailablePairs));
        $("btn-save-all-pairs").addEventListener("click", () => swallow(saveAllPairs));
        $("btn-clear-symbol").addEventListener("click", () => {
            $("sym-symbol").value = "";
            $("sym-amount").value = state.settings
                ? state.settings.amount_per_trade_php : 100;
            $("sym-armed").checked = false;
        });

        $("symbols-body").addEventListener("click", (event) => {
            const button = event.target.closest("button[data-act]");
            if (!button) return;
            const symbol = button.getAttribute("data-symbol");
            const act = button.getAttribute("data-act");
            if (act === "arm") swallow(() => toggleArm(symbol));
            if (act === "edit") swallow(() => editSymbol(symbol));
            if (act === "remove") swallow(() => removeSymbol(symbol));
        });

        $("btn-preview").addEventListener("click", () => swallow(() => previewSignal()));
        $("btn-backtest").addEventListener("click", () => swallow(runBacktest));
        $("btn-tune").addEventListener("click", () => swallow(runTune));
        $("btn-reset-params").addEventListener("click", () => swallow(resetParams));
        $("btn-reset-engine").addEventListener("click", () => swallow(resetParams));
        $("decision-symbol").addEventListener("change", (event) => {
            const symbol = event.target.value;
            state.selectedSymbol = symbol;
            $("manual-symbol").value = symbol;
            // Lab results belong to the pair they were computed for, so clear
            // them rather than showing one symbol's numbers next to another's.
            $("bt-result").innerHTML = '<p class="mini-note">Press Run to backtest ' +
                esc(symbol) + " over recent candles.</p>";
            $("tune-result").innerHTML = '<p class="mini-note">Press Tune to search for ' +
                "better parameters for " + esc(symbol) + ".</p>";
            const row = state.symbols.find((s) => s.symbol === symbol);
            if (row) $("manual-amount").value = row.amount_per_trade_php;
            swallow(() => previewSignal(symbol));
        });

        $("btn-manual-buy").addEventListener("click", () => swallow(() => manualOrder("BUY")));
        $("btn-manual-sell").addEventListener("click", () => swallow(() => manualOrder("SELL")));

        $("btn-start").addEventListener("click", () => swallow(() => control("start")));
        $("btn-pause").addEventListener("click", () => swallow(() => control("pause", 60)));
        $("btn-stop").addEventListener("click", () => swallow(() => control("stop")));
        $("btn-check").addEventListener("click", () => swallow(() => control("check_now")));
        $("btn-disarm").addEventListener("click", async () => {
            const ok = await ask("Turn pair auto-trade OFF for <b>every</b> pair? The loop keeps running and keeps " +
                "recording signals.", { title: "Turn off all pairs", confirmLabel: "Turn all off", danger: true });
            if (ok) swallow(() => control("disarm_all"));
        });
        $("btn-refresh").addEventListener("click", () => swallow(() => refreshCore(true)));
        $("btn-copy-tick").addEventListener("click", async () => {
            const url = $("tick-url").textContent;
            if (!url || url.startsWith("(")) {
                toast("Set TRADING_TICK_TOKEN only if you need the optional external tick endpoint.", "err");
                return;
            }
            try {
                await navigator.clipboard.writeText(url);
                toast("Tick URL copied.", "ok");
            } catch (err) {
                toast("Copy failed — select the URL manually.", "err");
            }
        });

        document.addEventListener("visibilitychange", schedulePoll);
    }

    async function swallow(fn) {
        try {
            await fn();
        } catch (err) {
            const payload = err.payload || {};
            if (payload.ip_whitelist) {
                toast("Exchange refused: IP not allowed. Turn IP restriction OFF for the API key.", "err");
            } else {
                toast(err.message || String(err), "err");
            }
        }
    }

    function tickClock() {
        const now = new Date();
        text("clock", now.toLocaleTimeString());
    }

    /* ------------------------------------------------------------- init --- */
    async function init() {
        buildRail();
        bind();
        tickClock();
        setInterval(tickClock, 1000);

        try {
            await loadSettings();
            const timeframes = window.TRADING_TIMEFRAMES;
            ["decision-timeframe", "sym-timeframe", "set-default-timeframe"].forEach((id) => {
                const select = $(id);
                if (!select) return;
                select.innerHTML = timeframes.map((tf) =>
                    '<option value="' + esc(tf) + '">' + esc(tf) + "</option>").join("");
                select.value = id === "set-default-timeframe"
                    ? state.settings.default_timeframe : "15m";
            });
            await loadEngineParams(state.settings.engine_id, state.settings.engine_params);
            $("sym-engine").innerHTML = state.engines.map((engine) =>
                '<option value="' + esc(engine.id) + '">' + esc(engine.label) + "</option>").join("");
            await loadSymbols();
            await refreshCore();
            const first = state.symbols[0];
            if (first) {
                $("manual-amount").value = first.amount_per_trade_php;
                await previewSignal(first.symbol);
            }
            apiQuiet("api/exchange/?quote=PHP").then((payload) => {
                if (payload) renderAvailablePairs(payload.pairs || []);
            });
        } catch (err) {
            toast("Could not load the dashboard: " + err.message, "err");
        }
        schedulePoll();
    }

    document.addEventListener("DOMContentLoaded", init);
})();
