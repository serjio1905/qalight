/**
 * Debug mode — run an existing scenario step by step, driven by a human.
 *
 * The scenario is not executed automatically: before every user interaction
 * (click, fill, check, select, setDateTime, setMonth, pressEnter, drag) the run stops, the target
 * element is outlined, and an in-page panel says what the step is about to do. Nothing happens until
 * the human picks an action — run the step, declare they performed it by hand, skip it, or hand
 * control back to the automation.
 *
 * The panel is the only surface: it replaces the transient hint bar for the whole run, so ordinary
 * hints (waits, retries, assertion verdicts) land in the same place as the questions.
 *
 * Debug mode deliberately produces no artifacts — no reporter attachments, no screenshots, no user
 * action recording. A human is watching the browser, so the session's output is what they learn, and
 * a screenshot per step would make the mode too slow to use. Decisions are echoed to stdout only.
 */

/** Page-side function name the panel calls to deliver a decision to Node. */
const DECISION_BINDING = "__qalight__debugDecision";
/** Page-side handle the Node side calls to render state. */
const PANEL_HANDLE = "__qalight__debugPanel";
/** Guard so the panel is built once per document, even though it is installed two ways. */
const PANEL_INSTALL_FLAG = "__qalight__debugPanelInstalled";
/** Marks the element the current step is about to act on. Styled by the panel's stylesheet. */
const TARGET_ATTRIBUTE = "data-qalight-debug-target";

const PANEL_ID = "qalight-debug-panel";
const STYLE_ID = "qalight-debug-style";
/** Panel position and collapsed state survive navigation through here. */
const STORAGE_KEY = "__qalight__debugPanelState";

/** The decisions a gate can return. */
export const DEBUG_DECISION = {
    DO: "do",
    MANUAL: "manual",
    SKIP: "skip",
    RETRY: "retry",
    RUN_TO_END: "runToEnd",
    STOP: "stop",
};

/**
 * Alt-chords rather than bare keys: debug mode exists so a human can type and click in the
 * application by hand, so a bare `Enter`/`S` would fire both the app's handler and the panel's.
 * Alt chords collide with nothing and need no focus-guard logic.
 */
const DECISION_LABELS = {
    [DEBUG_DECISION.DO]: { label: "Do it", chord: "Enter", hint: "run this step" },
    [DEBUG_DECISION.MANUAL]: { label: "I did it myself", chord: "m", hint: "skip — state is advanced" },
    [DEBUG_DECISION.SKIP]: { label: "Skip", chord: "s", hint: "skip — state is NOT advanced" },
    [DEBUG_DECISION.RETRY]: { label: "Retry", chord: "t", hint: "look for the element again" },
    [DEBUG_DECISION.RUN_TO_END]: { label: "Run to end", chord: "r", hint: "leave debug mode" },
    [DEBUG_DECISION.STOP]: { label: "Stop", chord: "x", hint: "abort the run" },
};

/** Decisions offered before a user interaction whose target resolved. */
export const GATE_DECISIONS = [
    DEBUG_DECISION.DO,
    DEBUG_DECISION.MANUAL,
    DEBUG_DECISION.SKIP,
    DEBUG_DECISION.RUN_TO_END,
    DEBUG_DECISION.STOP,
];

/** Decisions offered when the target could not be resolved — Retry is the point of the mode. */
export const RESOLVE_FAILURE_DECISIONS = [
    DEBUG_DECISION.RETRY,
    DEBUG_DECISION.SKIP,
    DEBUG_DECISION.RUN_TO_END,
    DEBUG_DECISION.STOP,
];

/** Decisions offered when re-resolving found a different element than the one that was outlined. */
export const MISMATCH_DECISIONS = [
    DEBUG_DECISION.DO,
    DEBUG_DECISION.MANUAL,
    DEBUG_DECISION.SKIP,
    DEBUG_DECISION.STOP,
];

/**
 * Builds the panel in the page. Serialized to the browser, so it must be self-contained and read
 * everything from `config`.
 * @param {Object} config
 */
function installDebugPanel(config) {
    const { panelId, styleId, installFlag, storageKey, decisionBinding, panelHandle, targetAttribute } = config;

    if (window[installFlag]) return;
    window[installFlag] = true;

    const COLORS = { info: "#2563eb", success: "#16a34a", warning: "#d97706", error: "#dc2626" };

    /** @type {{text: string, type: string, actions: Array, askId: number}} */
    let current = { text: "", type: "info", actions: [], askId: 0 };

    const readState = () => {
        try {
            const raw = window.sessionStorage.getItem(storageKey);
            if (raw) return JSON.parse(raw);
        } catch (error) {}
        return { top: 12, left: null, collapsed: false };
    };
    const writeState = (state) => {
        try {
            window.sessionStorage.setItem(storageKey, JSON.stringify(state));
        } catch (error) {}
    };

    let placement = readState();

    const build = () => {
        if (document.getElementById(panelId)) return;

        if (!document.getElementById(styleId)) {
            const style = document.createElement("style");
            style.id = styleId;
            // `!important` because the application's own stylesheet is not under our control.
            style.textContent = `
                [${targetAttribute}] {
                    outline: 3px solid #ff00ff !important;
                    outline-offset: 2px !important;
                    background-color: rgba(255, 0, 255, 0.15) !important;
                }
                #${panelId} {
                    position: fixed;
                    z-index: 2147483647;
                    width: 340px;
                    max-width: calc(100vw - 24px);
                    font-family: system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif;
                    font-size: 12px;
                    line-height: 1.4;
                    color: #fff;
                    background: #111827;
                    border: 1px solid rgba(255, 255, 255, 0.18);
                    border-radius: 8px;
                    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
                    overflow: hidden;
                }
                #${panelId} * { box-sizing: border-box; }
                #${panelId} .qld-head {
                    display: flex;
                    align-items: center;
                    gap: 8px;
                    padding: 6px 8px;
                    cursor: move;
                    user-select: none;
                    background: #2563eb;
                    font-weight: 700;
                    letter-spacing: 0.02em;
                }
                #${panelId} .qld-title { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
                #${panelId} .qld-toggle {
                    cursor: pointer;
                    border: 0;
                    background: rgba(255, 255, 255, 0.2);
                    color: #fff;
                    border-radius: 4px;
                    width: 22px;
                    height: 20px;
                    font-size: 12px;
                    line-height: 1;
                    font-weight: 700;
                }
                #${panelId} .qld-body { padding: 8px; }
                #${panelId}.qld-collapsed .qld-body { display: none; }
                #${panelId} .qld-text { white-space: pre-wrap; word-break: break-word; margin-bottom: 8px; }
                #${panelId} .qld-actions { display: flex; flex-wrap: wrap; gap: 6px; }
                #${panelId} .qld-actions:empty { display: none; }
                #${panelId} button.qld-act {
                    cursor: pointer;
                    border: 1px solid rgba(255, 255, 255, 0.25);
                    background: #1f2937;
                    color: #fff;
                    border-radius: 5px;
                    padding: 5px 8px;
                    font-size: 11px;
                    font-family: inherit;
                    display: flex;
                    align-items: baseline;
                    gap: 5px;
                }
                #${panelId} button.qld-act:hover { background: #374151; }
                #${panelId} button.qld-act[disabled] { opacity: 0.45; cursor: default; }
                #${panelId} button.qld-act .qld-chord {
                    opacity: 0.7;
                    font-size: 10px;
                    font-variant-numeric: tabular-nums;
                }
                #${panelId} .qld-waiting { color: #fbbf24; font-weight: 700; }
            `;
            (document.head || document.documentElement).appendChild(style);
        }

        const panel = document.createElement("div");
        panel.id = panelId;
        panel.innerHTML = `
            <div class="qld-head">
                <span class="qld-title">qalight · debug</span>
                <button class="qld-toggle" type="button" title="Collapse / expand">–</button>
            </div>
            <div class="qld-body">
                <div class="qld-text"></div>
                <div class="qld-actions"></div>
            </div>
        `;
        (document.body || document.documentElement).appendChild(panel);

        const head = panel.querySelector(".qld-head");
        const toggle = panel.querySelector(".qld-toggle");

        const applyPlacement = () => {
            panel.style.top = `${placement.top}px`;
            if (placement.left === null || placement.left === undefined) {
                panel.style.right = "12px";
                panel.style.left = "auto";
            } else {
                panel.style.left = `${placement.left}px`;
                panel.style.right = "auto";
            }
            panel.classList.toggle("qld-collapsed", !!placement.collapsed);
            toggle.textContent = placement.collapsed ? "+" : "–";
        };
        applyPlacement();

        toggle.addEventListener("click", (event) => {
            event.stopPropagation();
            placement.collapsed = !placement.collapsed;
            writeState(placement);
            applyPlacement();
        });

        // Drag by the header. Listeners live on document so the drag survives the cursor leaving the
        // panel, and are removed on mouseup.
        head.addEventListener("mousedown", (event) => {
            if (event.target === toggle) return;
            event.preventDefault();
            const rect = panel.getBoundingClientRect();
            const offsetX = event.clientX - rect.left;
            const offsetY = event.clientY - rect.top;

            const onMove = (moveEvent) => {
                const left = Math.max(0, Math.min(window.innerWidth - rect.width, moveEvent.clientX - offsetX));
                const top = Math.max(0, Math.min(window.innerHeight - 30, moveEvent.clientY - offsetY));
                placement.left = Math.round(left);
                placement.top = Math.round(top);
                applyPlacement();
            };
            const onUp = () => {
                document.removeEventListener("mousemove", onMove, true);
                document.removeEventListener("mouseup", onUp, true);
                writeState(placement);
            };
            document.addEventListener("mousemove", onMove, true);
            document.addEventListener("mouseup", onUp, true);
        });

        render();
    };

    const send = (action) => {
        const fn = window[decisionBinding];
        if (typeof fn !== "function") return;
        try {
            fn({ askId: current.askId, id: action.id });
        } catch (error) {}
        // Disable immediately: the answer is already on its way, and a second click would be
        // answered against a stale askId and silently dropped.
        setActionsDisabled(true);
    };

    const setActionsDisabled = (disabled) => {
        const panel = document.getElementById(panelId);
        if (!panel) return;
        panel.querySelectorAll("button.qld-act").forEach((button) => {
            if (disabled) button.setAttribute("disabled", "disabled");
            else button.removeAttribute("disabled");
        });
    };

    const render = () => {
        const panel = document.getElementById(panelId);
        if (!panel) return;

        const head = panel.querySelector(".qld-head");
        const textEl = panel.querySelector(".qld-text");
        const actionsEl = panel.querySelector(".qld-actions");
        const color = COLORS[current.type] || COLORS.info;

        head.style.background = color;
        textEl.textContent = current.text || "";

        actionsEl.innerHTML = "";
        for (const action of current.actions) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "qld-act";
            // Stable hook for tests, which answer the panel by id rather than by label text.
            button.setAttribute("data-qld-id", action.id);
            const label = document.createElement("span");
            label.textContent = action.label;
            button.appendChild(label);
            if (action.chord) {
                const chord = document.createElement("span");
                chord.className = "qld-chord";
                chord.textContent = `Alt+${action.chord === "Enter" ? "⏎" : action.chord.toUpperCase()}`;
                button.appendChild(chord);
            }
            if (action.hint) button.title = action.hint;
            button.addEventListener("click", (event) => {
                event.preventDefault();
                event.stopPropagation();
                send(action);
            });
            actionsEl.appendChild(button);
        }

        // A question always shows the panel, otherwise a collapsed panel would hide the fact that
        // the run is waiting for a human.
        if (current.actions.length > 0 && placement.collapsed) {
            placement.collapsed = false;
            writeState(placement);
            panel.classList.remove("qld-collapsed");
            panel.querySelector(".qld-toggle").textContent = "–";
        }
    };

    // Capture phase so the chord is consumed before the application sees it.
    document.addEventListener(
        "keydown",
        (event) => {
            if (!event.altKey || event.ctrlKey || event.metaKey) return;
            if (current.actions.length === 0) return;
            const key = event.key === "Enter" ? "Enter" : String(event.key || "").toLowerCase();
            const action = current.actions.find((candidate) => candidate.chord === key);
            if (!action) return;
            event.preventDefault();
            event.stopPropagation();
            send(action);
        },
        true
    );

    window[panelHandle] = {
        apply(state) {
            current = state;
            build();
            render();
        },
        ping() {
            return !!document.getElementById(panelId);
        },
    };

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", build, { once: true });
    } else {
        build();
    }
}

/**
 * Owns the in-page debug panel and turns button/chord presses into resolved promises on the Node
 * side.
 */
export class DebugModeController {
    /**
     * @param {import('@playwright/test').Page} page
     * @param {Object} [options]
     * @param {(message: string) => void} [options.onLog] - where decisions are echoed
     */
    constructor(page, options = {}) {
        /** @type {import('@playwright/test').Page} */
        this.page = page;
        this._log = typeof options.onLog === "function" ? options.onLog : (message) => console.log(message);
        /**
         * The in-flight (or finished) installation. Memoizing the promise rather than a boolean
         * matters: the constructor kicks installation off without awaiting it, so the first status
         * message can easily arrive while it is still running. A boolean flag would let that caller
         * through early and its message would be rendered into a panel that does not exist yet.
         * @type {Promise<void> | null}
         */
        this._installPromise = null;
        this._askId = 0;
        /** @type {{askId: number, resolve: Function, actions: Array} | null} */
        this._pending = null;
        this._state = { text: "", type: "info", actions: [], askId: 0 };
        this._navigationHandler = null;
        this._disposed = false;
    }

    get config() {
        return {
            panelId: PANEL_ID,
            styleId: STYLE_ID,
            installFlag: PANEL_INSTALL_FLAG,
            storageKey: STORAGE_KEY,
            decisionBinding: DECISION_BINDING,
            panelHandle: PANEL_HANDLE,
            targetAttribute: TARGET_ATTRIBUTE,
        };
    }

    /**
     * Installs the panel for the current document and every future one. `addInitScript` alone would
     * miss the page that is already open; `evaluate` alone would be wiped by the first navigation.
     * The install flag makes running both harmless.
     */
    async install() {
        if (this._disposed) return;
        if (!this._installPromise) this._installPromise = this._install();
        await this._installPromise;
    }

    async _install() {
        try {
            await this.page.exposeBinding(DECISION_BINDING, (source, payload) => this._onDecision(payload));
        } catch (error) {
            // Already exposed on this page (e.g. a second QA instance) — the existing binding works.
        }
        try {
            await this.page.addInitScript(installDebugPanel, this.config);
        } catch (error) {}
        try {
            await this.page.evaluate(installDebugPanel, this.config);
        } catch (error) {}

        // A navigation rebuilds the panel empty, so push the current state back into it. Without
        // this, navigating during a question leaves a panel with no buttons and a stuck run.
        this._navigationHandler = () => {
            this._sync().catch(() => {});
        };
        this.page.on("framenavigated", this._navigationHandler);
    }

    /** @param {{askId: number, id: string}} payload */
    _onDecision(payload) {
        const pending = this._pending;
        if (!pending) return;
        if (!payload || payload.askId !== pending.askId) return;
        this._pending = null;
        pending.resolve(payload.id);
    }

    async _sync() {
        if (this._disposed) return;
        try {
            await this.page.evaluate(
                ({ handle, state }) => {
                    // When the handle is missing the init script did not run for this document
                    // (rare, e.g. about:blank); the next question re-installs it.
                    if (typeof window[handle]?.apply === "function") window[handle].apply(state);
                },
                { handle: PANEL_HANDLE, state: this._state }
            );
        } catch (error) {
            // Navigation mid-evaluate; the next sync fixes it.
        }
    }

    /**
     * Updates the panel text without asking anything. Used for ordinary hints so every message the
     * framework emits lands in the same surface.
     * @param {string} text
     * @param {"info" | "success" | "warning" | "error"} type
     */
    async setStatus(text, type = "info") {
        if (this._disposed) return;
        // A pending question must not be overwritten by a passing status message, or its buttons
        // would disappear and the run would hang.
        if (this._pending) return;
        await this.install();
        if (this._disposed) return;
        this._state = { text, type, actions: [], askId: this._state.askId };
        await this._sync();
    }

    /**
     * Shows `text` with `actions` and resolves with the id of whatever the human picks.
     * @param {string} text
     * @param {"info" | "success" | "warning" | "error"} type
     * @param {Array<{id: string, label: string, chord?: string, hint?: string}>} actions
     * @returns {Promise<string>} the chosen action id
     */
    async ask(text, type, actions) {
        if (this._disposed) throw new Error("Debug mode controller is disposed");
        await this.install();

        this._askId += 1;
        const askId = this._askId;
        this._state = { text, type, actions, askId };

        return new Promise(async (resolve) => {
            this._pending = { askId, resolve, actions };
            await this._sync();
        });
    }

    /**
     * Convenience wrapper: asks using the standard decision vocabulary.
     * @param {string} text
     * @param {"info" | "success" | "warning" | "error"} type
     * @param {string[]} decisions - values from `DEBUG_DECISION`
     * @returns {Promise<string>} a `DEBUG_DECISION` value
     */
    askDecision(text, type, decisions) {
        const actions = decisions.map((decision) => ({
            id: decision,
            label: DECISION_LABELS[decision]?.label || decision,
            chord: DECISION_LABELS[decision]?.chord,
            hint: DECISION_LABELS[decision]?.hint,
        }));
        return this.ask(text, type, actions);
    }

    /**
     * Renders arbitrary buttons (used by `pause()` in debug mode, which supplies its own) and runs
     * the picked one's callback. The first button gets Alt+Enter, the rest Alt+1..Alt+9.
     * @param {string} text
     * @param {"info" | "success" | "warning" | "error"} type
     * @param {Array<{text: string, onClick: Function}>} buttons
     */
    async presentButtons(text, type, buttons) {
        const actions = buttons.map((button, index) => ({
            id: String(index),
            label: button.text,
            chord: index === 0 ? "Enter" : String(index),
        }));
        const chosen = await this.ask(text, type, actions);
        const button = buttons[Number(chosen)];
        if (button && typeof button.onClick === "function") await button.onClick();
    }

    /** Outlines the element the next step will act on. */
    async markTarget(locator) {
        if (this._disposed || !locator) return;
        await this.clearTarget();
        try {
            await locator.evaluate((el, attribute) => el.setAttribute(attribute, "1"), TARGET_ATTRIBUTE, {
                timeout: 1000,
            });
        } catch (error) {
            // Cosmetic — a detached or slow-resolving element must not break the gate.
        }
    }

    /** Removes the outline from whatever currently carries it. */
    async clearTarget() {
        if (this._disposed) return;
        try {
            await this.page.evaluate((attribute) => {
                document.querySelectorAll(`[${attribute}]`).forEach((el) => el.removeAttribute(attribute));
            }, TARGET_ATTRIBUTE);
        } catch (error) {}
    }

    /** @param {string} message */
    log(message) {
        try {
            this._log(message);
        } catch (error) {}
    }

    async dispose() {
        if (this._disposed) return;
        this._disposed = true;
        if (this._navigationHandler) {
            try {
                this.page.off("framenavigated", this._navigationHandler);
            } catch (error) {}
            this._navigationHandler = null;
        }
        // Resolve anything still waiting so a dispose mid-question cannot hang the run.
        if (this._pending) {
            const pending = this._pending;
            this._pending = null;
            pending.resolve(DEBUG_DECISION.RUN_TO_END);
        }
        try {
            await this.page.evaluate(
                ({ panelId, styleId, attribute }) => {
                    document.getElementById(panelId)?.remove();
                    document.getElementById(styleId)?.remove();
                    document.querySelectorAll(`[${attribute}]`).forEach((el) => el.removeAttribute(attribute));
                },
                { panelId: PANEL_ID, styleId: STYLE_ID, attribute: TARGET_ATTRIBUTE }
            );
        } catch (error) {}
    }
}
