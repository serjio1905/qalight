import { expect } from "@playwright/test";
import { expect as chaiExpect } from "chai";
import { tmpdir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import { API } from "./api.js";
import { ExpectFramework } from "./expect.js";
import { DEFAULT_WAIT_TIME, TAGS } from "./constants.js";
import { QAReporter } from "./reporter.js";
import { WeightPointCalculator } from "./points.js";
import { ConsoleLogger } from "./console.js";
import { UserActionRecorder, AI_AGENT_PAUSE_GUIDANCE } from "./user-actions.js";
import { captureContextVariables, formatContextVariables } from "./context-variables.js";
import {
    DebugModeController,
    DEBUG_DECISION,
    GATE_DECISIONS,
    RESOLVE_FAILURE_DECISIONS,
    MISMATCH_DECISIONS,
} from "./debug-mode.js";

// How long `_highlight` may wait for its locator to resolve before skipping the highlight.
// Cosmetic only — see `_highlight` for why it must be bounded.
const HIGHLIGHT_RESOLVE_TIMEOUT = 1000;

export class QAError extends Error {
    constructor(message) {
        super(message);
        this.name = "QAError";
    }
}

export class QA {
    DEFAULT_WAIT_TIME = DEFAULT_WAIT_TIME;
    // DEFAULT_MATCHING_WEIGHT = 0.5;
    // DEFAULT_PARTIAL_MATCHING_WEIGHT = 0.1;
    // MATCHING_WEIGHTS = MATCHING_WEIGHTS;
    TAGS = TAGS;

    static reporter = null;
    /** Set while any instance runs in debug mode, so `setReporter` cannot re-enable artifacts. */
    static debugModeActive = false;

    /**
     * @param {import('@playwright/test').Page} page
     * @param {Object} options
     * @param {number} options.timeout
     * @param {import('@playwright/test').Waiter} options.waiter
     * @param {boolean} options.withHighlight
     * @param {boolean} options.withHint
     * @param {boolean} options.withSnapshots
     * @param {Object} options.restrictionMapping
     * @param {import('@playwright/test').TestInfo} options.testInfo
     * @param {boolean} options.safeMode
     * @param {boolean} options.debugMode - run the scenario step by step, driven by a human, instead of
     *   automatically: every user interaction stops and waits for a decision in an in-page panel.
     *   Defaults to `process.env.QA_DEBUG === "1"`. Produces no reports, screenshots or recordings.
     * @param {boolean} options.recordUserActionsOnPause - log manual user actions performed while `pause()` holds the run (default true)
     * @param {boolean} options.captureContextVariables - read the live variables of the test script at every step, so `showTrace()` can print them (default true)
     * @param {Function} options.apiResponseCallback
     * @param {Object} options.consoleLoggerOptions
     * @param {boolean} options.consoleLoggerOptions.warn
     * @param {boolean} options.consoleLoggerOptions.info
     * @param {boolean} options.consoleLoggerOptions.error
     * @param {boolean} options.consoleLoggerOptions.success
     * @param {boolean} options.consoleLoggerOptions.log
     * @returns {QA}
     */
    constructor(
        page,
        options = {
            timeout: this.DEFAULT_WAIT_TIME,
            waiter: null,
            withHighlight: true,
            withHint: false,
            withSnapshots: false,
            restrictionMapping: {},
            testInfo: null,
            safeMode: false,
            debugMode: false,
            consoleLoggerOptions: {
                warn: true,
                info: false,
                error: true,
                success: false,
                log: false,
            },
            apiResponseCallback: (log) => this._defaultApiResponseCallback(log),
        }
    ) {
        this._originalOptions = { ...options };
        this.testInfo = options.testInfo || null;
        /**
         * Step-by-step, human-driven run. Resolved before anything else because it overrides several
         * of the options below.
         * @type {boolean}
         */
        this.debugMode = options.debugMode !== undefined ? !!options.debugMode : process.env.QA_DEBUG === "1";
        if (options.testInfo && !this.debugMode) {
            QA.reporter = new QAReporter(page, options.testInfo);
        }
        if (this.debugMode) {
            // Debug mode produces no artifacts. Dropping the reporter switches off attachments,
            // screenshots and logs everywhere in one move, because every writer is guarded by
            // `if (QA.reporter)`. A reporter left over from an earlier test would defeat that.
            QA.reporter = null;
        }
        QA.debugModeActive = this.debugMode;
        /** @type {import('@playwright/test').Page} */
        this.page = page;
        /** @type {boolean} */
        this.safeMode = options.safeMode;
        this.parentElement = null;
        this.currentElement = null;
        /** @type {number} */
        this.timeout = options.timeout;
        this.queue = [];
        /** @type {import('@playwright/test').Waiter} */
        this.waiter = options.waiter;
        /** @type {boolean} */
        this.withHighlight = options.withHighlight;
        /**
         * Forced on in debug mode: the mode *is* the hints, and inheriting a `withHint: false` from
         * the project would silently turn a debug run into an ordinary automatic one.
         * @type {boolean}
         */
        this.withHint = this.debugMode ? true : options.withHint;
        /** @type {boolean} */
        this.withSnapshots = this.debugMode ? false : options.withSnapshots;
        this.restrictionMapping = options.restrictionMapping || {};
        /** @type {Array<{tag: string, identifiers: string[], exceptIdentifiers: string[], index: number}>} */
        this.matchedElements = [];
        /** @type {API} */
        this.api = new API(
            page,
            {},
            options.apiResponseCallback !== undefined
                ? options.apiResponseCallback
                : (log) => this._defaultApiResponseCallback(log)
        );

        this._expect = new ExpectFramework(this);

        /**
         * A stack, not a single slot: in debug mode a step that the human chose to run can fail, and
         * with `safeMode` on that failure raises a `pause()` while the gate's own promise is still
         * unresolved. One shared resolver would be overwritten and the gate would hang forever.
         * @type {Array<{resolve: Function, reason: string, trace: string, context: Object|null}>}
         */
        this._pauseFrames = [];
        this._pausedExecutionTrace = null;
        this._pausedReason = null;
        this._aborting = false;
        /** Debug mode records nothing — see the module docblock in `debug-mode.js`. */
        /** @type {boolean} */
        this.recordUserActionsOnPause = this.debugMode ? false : options.recordUserActionsOnPause !== false;
        /** @type {boolean} */
        this.captureContextVariables = options.captureContextVariables !== false;
        /**
         * Variables of the test script around the step being executed, refreshed at every step
         * entry — see `_captureStepContext`.
         * @type {import("./context-variables.js").ContextVariables | null}
         */
        this._lastStepContext = null;
        /** @type {import("./context-variables.js").ContextVariables | null} */
        this._pausedStepContext = null;
        /** @type {UserActionRecorder} */
        this._userActionRecorder = new UserActionRecorder(page, {
            onAction: (message) => this._reportUserAction(message),
        });
        this.consoleLogger = new ConsoleLogger(page, options.consoleLoggerOptions);
        this.consoleLogger.startLogging();
        /** @type {DebugModeController | null} */
        this._debug = null;
        if (this.debugMode) {
            // A headless debug run would wait forever for a human who cannot see the panel — the
            // worst possible failure, because it looks like a hang rather than a mistake. Fail loudly
            // when the resolved config says headless; only warn when it is unset, since the default
            // cannot be read reliably from here.
            const headless = this.testInfo?.project?.use?.headless;
            if (headless === true) {
                throw new QAError(
                    "Debug mode requires a headed browser: it stops and waits for a human at every " +
                        "user interaction. Run with --headed (or set `headless: false`)."
                );
            }
            if (headless === undefined) {
                console.warn(
                    "qalight debug mode: could not confirm the browser is headed. If nothing appears, re-run with --headed."
                );
            }
            this._debug = new DebugModeController(page, { onLog: (message) => console.log(message) });
            // A human reads the panel and pokes the application by hand, so the run legitimately
            // stands still for minutes. Playwright's test timeout would kill it mid-thought.
            // `this.timeout` is left alone: it paces waits and highlights, and is a different knob.
            try {
                this.testInfo?.setTimeout(0);
            } catch (error) {}
            // Install eagerly so the panel is present from the first step rather than appearing only
            // once the first gate is reached.
            this._debug.install().catch(() => {});
            console.log(
                "qalight debug mode is ON — the scenario runs step by step and waits for you. " +
                    "No report, screenshots or recordings are produced."
            );
        }
        return this;
    }

    _defaultApiResponseCallback(log) {
        // Debug mode drops the reporter entirely, so there is nothing to write to.
        if (!QA.reporter) return;
        if (log.status >= 400 && log.status < 500) {
            QA.reporter.log(
                `API Response: ${log.url} ${log.status} ${log.method}\nBody: ${JSON.stringify(log.body)}\nResponse: ${JSON.stringify(log.response)}`,
                "warning"
            );
        } else if (log.status >= 500) {
            QA.reporter.log(
                `API Response: ${log.url} ${log.status} ${log.method}\nBody: ${JSON.stringify(log.body)}\nResponse: ${JSON.stringify(log.response)}`,
                "error"
            );
        }
    }

    static setReporter(page, testInfo) {
        // Debug mode is artifact-free by design; an explicit `setReporter` from the project must not
        // quietly switch reporting back on for the rest of the run.
        if (QA.debugModeActive) return;
        QA.reporter = new QAReporter(page, testInfo);
    }

    setRestrictionMapping(mapping) {
        this.restrictionMapping = mapping;
        return this;
    }

    async open(url, ...args) {
        if (!url) {
            // Activate (open) the tab (page) if it is not activated/focused
            if (this.page && typeof this.page.bringToFront === "function") {
                await this.page.bringToFront();
            }
            return this;
        }
        this.parentElement = null;
        this.currentElement = null;
        this.matchedElements = [];
        this.queue = [];
        let fullUrl = url;
        for (const arg of args) {
            if (typeof arg === "string") {
                fullUrl = `${fullUrl}/${arg}`;
            }
        }
        await this.page.goto(fullUrl);
        return this;
    }

    /**
     * @param {string} url
     * @param {boolean} [incognito=false]
     * @returns {Promise<QA>}
     */
    async openTab(url, incognito = false) {
        let context;

        if (incognito) {
            // create isolated (incognito) context
            context = await this.page.context().browser().newContext();
        } else {
            // reuse existing context
            context = this.page.context();
        }

        const newPage = await context.newPage();
        await newPage.goto(url);

        return new QA(newPage, { ...this._originalOptions });
    }

    async getTab(index = 0) {
        const tabs = await this.page.context().pages();
        return new QA(tabs[index], { ...this._originalOptions });
    }

    async refreshPage() {
        await this.page.reload();
        this.currentElement = null;
        this.matchedElements = [];
        this.queue = [];
        await this.waitFor(2000, false);
        return this;
    }

    get(tag, identifiers = [], index = 0, exceptIdentifiers = [], aroundDepth = 0) {
        this._validateTag(tag);
        const normalizedIdentifiers = this._normalizeIdentifiers(identifiers, exceptIdentifiers);
        this.queue.push({
            tag,
            identifiers: normalizedIdentifiers.identifiers,
            exceptIdentifiers: normalizedIdentifiers.exceptIdentifiers,
            index,
            aroundDepth,
        });
        return this;
    }

    getAround(tag, identifiers = [], index = 0, exceptIdentifiers = [], aroundDepth = 5) {
        return this.get(tag, identifiers, exceptIdentifiers, index, aroundDepth);
    }

    getParent(index = 0) {
        this.queue.push({ parent: index });
        return this;
    }

    setRestriction(tag, identifiers = [], index = 0, exceptIdentifiers = []) {
        const normalizedIdentifiers = this._normalizeIdentifiers(identifiers, exceptIdentifiers);
        this.parentElement = {
            tag,
            identifiers: normalizedIdentifiers.identifiers,
            exceptIdentifiers: normalizedIdentifiers.exceptIdentifiers,
            index,
        };
        return this;
    }

    async restrict() {
        await this._executeQueue();
        if (this.currentElement) {
            this.parentElement = this.currentElement;
        } else {
            throw new QAError(`No element was found to restrict`, this.queue);
        }
        return this;
    }

    clearRestrinction() {
        this.parentElement = null;
        return this;
    }

    async click(double = false) {
        const step = this._beginStep(() => `Clicking on ${this._describeLastElementInQueue()}`);
        try {
            if (!(await step.resolve())) return this;
            if (await step.gate()) {
                if (double) {
                    await this.currentElement.locator.dblclick();
                } else {
                    await this.currentElement.locator.click();
                }
            }
        } catch (error) {
            if (this.safeMode) {
                await this.pause(
                    `Failed to click on ${this._describeLastElementInQueue()}. Perform manual action and continue.`
                );
            } else {
                await this.abort();
            }
        }
        await this._hideHint();
        return this;
    }

    async check(value = true) {
        const step = this._beginStep(() => `Checking ${this._describeLastElementInQueue()}`);
        try {
            if (!(await step.resolve())) return this;
            if (await step.gate()) {
                if (value) {
                    await this.currentElement.locator.check({ force: true });
                } else {
                    await this.currentElement.locator.uncheck({ force: true });
                }
            }
        } catch (error) {
            if (!error.message?.includes("did not change its state")) {
                if (this.safeMode) {
                    await this.pause(`Failed to check ${this._describeLastElementInQueue()}`);
                } else {
                    await this.abort();
                }
            }
        }
        await this._hideHint();
        return this;
    }

    async fill(text) {
        // In rare cases (e.g. password fields) Playwright's .fill() may only fill the first character.
        // Workaround: clear first, then type char-by-char if .fill() fails.
        // await this.currentElement.locator.fill(""); // Always clear before filling
        const step = this._beginStep(() => `Filling "${text}" in ${this._describeLastElementInQueue()}`);
        try {
            if (!(await step.resolve())) return this;
            if (await step.gate()) {
                if (typeof text === "number") text = String(text);
                await this.currentElement.locator.fill(text);
                // Check if the fill was successful (compare value)
                // Only do this for input/textarea elements, skip for others
                const tagName = await this.currentElement.locator.evaluate((el) => el.tagName.toLowerCase());
                if (tagName === "input" || tagName === "textarea") {
                    const filledValue = await this.currentElement.locator.inputValue();
                    if (filledValue !== text) {
                        // Sometimes Playwright or browser (esp. with password fields) only enters the first char
                        // Fallback: type char by char
                        await this.currentElement.locator.fill(""); // clear again
                        await this.currentElement.locator.type(text, { delay: 30 });
                    }
                }
            }
        } catch (error) {
            if (this.safeMode) {
                await this.pause(`Failed to fill "${text}" in ${this._describeLastElementInQueue()}`);
            } else {
                await this.abort();
            }
        }
        await this._hideHint();
        return this;
    }

    async blur() {
        await this._executeQueue();
        try {
            await this._showHint(`Blurring ${this._describeLastElementInQueue()}`, "info");
            await this.currentElement.locator.focus();
            await this.page.evaluate(() => {
                document.activeElement && document.activeElement.blur();
            });
        } catch (error) {
            if (this.safeMode) {
                await this.pause(`Failed to blur ${this._describeLastElementInQueue()}`);
            } else {
                await this.abort();
            }
        }
        await this._hideHint();
        return this;
    }

    async focus() {
        await this._executeQueue();
        try {
            await this._showHint(`Focusing ${this._describeLastElementInQueue()}`, "info");
            await this.page.evaluate(() => {
                document.activeElement && document.activeElement.focus();
            });
        } catch (error) {
            if (this.safeMode) {
                await this.pause(`Failed to focus ${this._describeLastElementInQueue()}`);
            } else {
                await this.abort();
            }
        }
        await this._hideHint();
        return this;
    }

    async select(value) {
        const step = this._beginStep(() => `Selecting in ${this._describeLastElementInQueue()}`);
        if (!(await step.resolve())) return this;
        try {
            if (await step.gate()) {
                await this.currentElement.locator.selectOption(value);
            }
        } catch (error) {
            if (this.safeMode) {
                await this.pause(`Failed to select in ${this._describeLastElementInQueue()}`);
            } else {
                await this.abort();
            }
        }
        await this._hideHint();
        return this;
    }

    async setDateTime(yyyy, MM, dd, HH, mm) {
        const step = this._beginStep(() => `Setting date and time to "${yyyy}-${MM}-${dd} ${HH}:${mm}"`);
        if (!(await step.resolve())) return this;
        try {
            if (await step.gate()) {
                let value = `${yyyy}-${MM < 10 ? `0${MM}` : MM}-${dd < 10 ? `0${dd}` : dd}`;
                if (HH >= 0 && HH < 24 && mm >= 0 && mm < 60) {
                    value += `T${HH < 10 ? `0${HH}` : HH}:${mm < 10 ? `0${mm}` : mm}`;
                }
                await this.currentElement.locator.fill(value);
            }
        } catch (error) {
            if (this.safeMode) {
                await this.pause(`Failed to set date and time to "${yyyy}-${MM}-${dd} ${HH}:${mm}"`);
            } else {
                await this.abort();
            }
        }
        await this._hideHint();
        return this;
    }

    async setMonth(yyyy, month) {
        // for inputs with type="month"
        const step = this._beginStep(() => `Setting month to "${yyyy}-${month}"`);
        if (!(await step.resolve())) return this;
        try {
            if (await step.gate()) {
                // For <input type="month"> the format must be 'YYYY-MM'. Ensure leading zero in month.
                const monthString = month < 10 ? `0${month}` : `${month}`;
                await this.currentElement.locator.fill(`${yyyy}-${monthString}`);
            }
        } catch (error) {
            if (this.safeMode) {
                await this.pause(`Failed to set month to "${yyyy}-${month}"`);
            } else {
                await this.abort();
            }
        }
        await this._hideHint();
        return this;
    }

    async waitFor(timeout = this.DEFAULT_WAIT_TIME, hint) {
        // if (typeof hint === "string" && hint) this._showHint(hint, "info");
        // if (typeof hint === true) hint = "Waiting for " + timeout + "ms";
        try {
            if (hint) await this._showHint(hint, "info");
            await this.page.waitForTimeout(timeout);
            if (hint) await this._hideHint();
        } catch (error) {}
        // if (hint) await this._hideHint();
    }

    async scroll() {
        await this._executeQueue();
        try {
            await this._showHint(`Scrolling to ${this._describeLastElementInQueue()}`, "info");
            await this._scrollCurrentElementIntoViewport();
        } catch (error) {
            if (this.safeMode) {
                await this.pause(`Failed to scroll to ${this._describeLastElementInQueue()}`);
            } else {
                await this.abort();
            }
        }
        await this._hideHint();
        return this;
    }

    async scrollToCurrentElement() {
        await this._executeQueue();
        try {
            await this._showHint(`Scrolling to ${this._describeLastElementInQueue()}`, "info");
            await this._scrollCurrentElementIntoViewport();
        } catch (error) {
            if (this.safeMode) {
                await this.pause(`Failed to scroll to ${this._describeLastElementInQueue()}`);
            } else {
                await this.abort();
            }
        }
        await this._hideHint();
        return this;
    }

    /**
     *
     * @param {string} tag
     * @param {string} text
     * @param {Record<string, string>} attrs
     * @param {("vertical" | "horizontal")} direction
     * @returns {Promise<QA>}
     */
    async scrollTo(tag, text, attrs = {}, direction = "vertical") {
        await this._executeQueue();
        try {
            await this._showHint(`Scrolling to ${text}`, "info");
            let identifiersString = `${tag}`;
            if (Object.keys(attrs).length > 0) {
                identifiersString += `[`;
                let isFirst = true;
                for (const [key, value] of Object.entries(attrs)) {
                    if (isFirst) {
                        identifiersString += `${key}*="${value}"`;
                        isFirst = false;
                    } else {
                        identifiersString += `, ${key}*="${value}"`;
                    }
                }
                identifiersString += `]`;
            }
            const targetElement = this.page.locator(identifiersString, { hasText: text });
            await this._scrollContairnerUntilTargetVisible(this.currentElement.locator, targetElement, { direction });
        } catch (error) {
            if (this.safeMode) {
                await this.pause(`Failed to scroll to ${text}`);
            } else {
                await this.abort();
            }
        }
        return this;
    }

    async drag(x = 0, y = 0, percentage = false) {
        let xPixels = x;
        let yPixels = y;
        // The description is built after the pixel offsets are known — the closure reads them at the
        // moment the gate announces the step.
        const step = this._beginStep(
            () => `Dragging ${this._describeLastElementInQueue()} to x=${xPixels}px, y=${yPixels}px`
        );
        if (!(await step.resolve())) return this;
        try {
            const element = this.currentElement.locator;
            if (!Number.isFinite(x) || !Number.isFinite(y)) {
                throw new Error(
                    `Invalid drag coordinates for ${this._describeLastElementInQueue()}: x="${x}", y="${y}". Both values must be finite numbers.`
                );
            }
            const box = await element.boundingBox();
            if (!box) {
                throw new Error(
                    `Cannot drag ${this._describeLastElementInQueue()} because its bounding box is unavailable. Make sure the element is rendered and visible.`
                );
            }
            if (percentage) {
                xPixels = (x / 100) * box.width;
                yPixels = (y / 100) * box.height;
            }
            const gated = this.debugMode;
            if (await step.gate()) {
                // A gated drag waited for a human, who may have scrolled or caused a re-resolve, so
                // the geometry measured before the gate can no longer be trusted.
                let dragBox = box;
                if (gated) {
                    dragBox = (await this.currentElement.locator.boundingBox()) || box;
                    if (percentage) {
                        xPixels = (x / 100) * dragBox.width;
                        yPixels = (y / 100) * dragBox.height;
                    }
                }
                const startX = dragBox.x + dragBox.width / 2;
                const startY = dragBox.y + dragBox.height / 2;
                await this.page.mouse.move(startX, startY);
                await this.page.mouse.down();
                await this.page.mouse.move(startX + xPixels, startY + yPixels, { steps: 10 });
                await this.page.mouse.up();
            }
        } catch (error) {
            const errorMessage = `Failed to drag ${this._describeLastElementInQueue()}: ${error.message}`;
            if (this.safeMode) {
                await this.pause(errorMessage);
            } else {
                await this.abort(errorMessage);
            }
        }
        await this._hideHint();
        return this;
    }

    async getStyles() {
        await this._executeQueue();
        const styles = await this.currentElement.locator.evaluate((el) => {
            const style = window.getComputedStyle(el);
            const styleJson = {};
            for (let i = 0; i < style.length; i++) {
                const key = style[i];
                styleJson[key] = style.getPropertyValue(key);
            }
            return styleJson;
        });
        await this._showHint(
            `Got styles of ${this._describeLastElementInQueue()} is ${JSON.stringify(styles)}`,
            "info"
        );
        await this._hideHint();
        return styles;
    }

    async indexOf(searchWorld = "") {
        await this._executeQueue();
        let biggestDistance = 0;
        for (const element of this.matchedElements) {
            let distance = element.data._domPath.length;
            if (distance > biggestDistance) {
                biggestDistance = distance;
            }
        }
        let results = this.matchedElements.filter((element) => element.data._domPath.length === biggestDistance);
        let index = -1;
        for (let i = 0; i < results.length; i++) {
            if (results[i].data.text?.toLowerCase().includes(searchWorld.toLowerCase())) {
                index = i;
                break;
            }
        }
        if (index === -1) {
            for (let i = 0; i < results.length; i++) {
                if (results[i].data.html?.toLowerCase().includes(searchWorld.toLowerCase())) {
                    index = i;
                    break;
                }
            }
        }
        await this._showHint(
            `Gained index of ${this._describeLastElementInQueue()} ${searchWorld} is ${index}`,
            "info"
        );
        await this._hideHint();
        return index;
    }

    async count() {
        await this._executeQueue(0, true);
        return this.matchedElements.length;
    }

    async pressEnter() {
        const step = this._beginStep(() => `Pressing Enter on ${this._describeLastElementInQueue()}`);
        if (!(await step.resolve())) return this;
        try {
            if (await step.gate()) {
                await this.currentElement.locator.press("Enter");
            }
        } catch (error) {
            if (this.safeMode) {
                await this.pause(`Failed to press Enter on ${this._describeLastElementInQueue()}`);
            } else {
                await this.abort();
            }
        }
        await this._hideHint();
        return this;
    }

    /**
     * @param {string} attribute
     * @param {boolean} showHint
     * @returns {Promise<string>}
     */
    async getAttribute(attribute, showHint = true) {
        await this._executeQueue();
        const value = this.currentElement?.data[attribute];
        if (showHint) {
            await this._showHint(
                `Got attribute ${attribute} of ${this._describeLastElementInQueue()} is ${value}`,
                "info"
            );
            await this._hideHint();
        }
        return value;
    }

    /**
     * @param {boolean} showHint
     * @returns {Promise<string>}
     */
    async getText(showHint = true) {
        return this.getAttribute("text", showHint);
    }

    async _getBoundingBox() {
        await this._executeQueue();
        const box = await this.currentElement.locator.boundingBox();
        if (!box) {
            throw new Error(
                `Cannot get bounding box of ${this._describeLastElementInQueue()} because its bounding box is unavailable. Make sure the element is rendered and visible.`
            );
        }
        return box;
    }

    async getHeight() {
        const box = await this._getBoundingBox();
        await this._showHint(`Gained height of ${this._describeLastElementInQueue()} is ${box.height}px`, "info");
        await this._hideHint();
        return box.height;
    }

    async getWidth() {
        const box = await this._getBoundingBox();
        await this._showHint(`Gained width of ${this._describeLastElementInQueue()} is ${box.width}px`, "info");
        await this._hideHint();
        return box.width;
    }

    async getX() {
        const box = await this._getBoundingBox();
        await this._showHint(`Gained x of ${this._describeLastElementInQueue()} is ${box.x}px`, "info");
        await this._hideHint();
        return box.x;
    }

    async getY() {
        const box = await this._getBoundingBox();
        await this._showHint(`Gained y of ${this._describeLastElementInQueue()} is ${box.y}px`, "info");
        await this._hideHint();
        return box.y;
    }

    async getCenterX() {
        const box = await this._getBoundingBox();
        const centerX = box.x + box.width / 2;
        await this._showHint(`Gained center x of ${this._describeLastElementInQueue()} is ${centerX}px`, "info");
        await this._hideHint();
        return centerX;
    }

    async getCenterY() {
        const box = await this._getBoundingBox();
        const centerY = box.y + box.height / 2;
        await this._showHint(`Gained center y of ${this._describeLastElementInQueue()} is ${centerY}px`, "info");
        await this._hideHint();
        return centerY;
    }

    /**
     * @param {boolean} showHint
     * @returns {Promise<string>}
     */
    async getValue(showHint = true) {
        return this.getAttribute("value", showHint);
    }

    async highlight() {
        await this._executeQueue();
        if (!this.currentElement) return this;
        await this._highlight(this.currentElement.locator);
        return this;
    }

    async shouldContainText(text, throwError = true) {
        await this._executeQueue();
        try {
            chaiExpect(
                this.currentElement.data.text || this.currentElement.data.value || this.currentElement.data.html
            ).to.contain(text);
            await this._showHint(`${this._describeLastElementInQueue()} contains ${text}`, "success");
        } catch (error) {
            if (throwError) {
                if (this.safeMode) {
                    await this.pause(`Failed to check if ${this._describeLastElementInQueue()} contains ${text}`);
                } else {
                    await this.abort();
                }
            }
            return false;
        }
        await this._hideHint();
        return true;
    }

    async shouldNotContainText(text, throwError = true) {
        await this._executeQueue();
        try {
            chaiExpect(
                this.currentElement.data.text || this.currentElement.data.value || this.currentElement.data.html
            ).to.not.contain(text);
            await this._showHint(`${this._describeLastElementInQueue()} does not contain ${text}`, "success");
        } catch (error) {
            if (throwError) {
                if (this.safeMode) {
                    await this.pause(
                        `Failed to check if ${this._describeLastElementInQueue()} does not contain ${text}`
                    );
                } else {
                    await this.abort();
                }
            }
            return false;
        }
        await this._hideHint();
        return true;
    }

    async shouldHaveText(text, throwError = true) {
        await this._executeQueue();
        const actualText = this._cleanText(this.currentElement.data.text);
        const expectedText = this._cleanText(text);
        try {
            chaiExpect(actualText).to.equal(expectedText);
            await this._showHint(`${this._describeLastElementInQueue()} has text ${text}`, "success");
        } catch (error) {
            if (throwError) {
                if (this.safeMode) {
                    await this.pause(`Failed to check if ${this._describeLastElementInQueue()} has text ${text}`);
                } else {
                    await this.abort();
                }
            }
            return false;
        }
        await this._hideHint();
        return true;
    }

    async shouldContainHtml(html, throwError = true) {
        await this._executeQueue();
        try {
            chaiExpect(this.currentElement.data.html).to.contain(html);
            await this._showHint(`${this._describeLastElementInQueue()} contains HTML ${html}`, "success");
        } catch (error) {
            if (throwError) {
                if (this.safeMode) {
                    await this.pause(`Failed to check if ${this._describeLastElementInQueue()} contains HTML ${html}`);
                } else {
                    await this.abort();
                }
            }
            return false;
        }
        await this._hideHint();
        return true;
    }

    async shouldNotContainHtml(html, throwError = true) {
        await this._executeQueue();
        try {
            chaiExpect(this.currentElement.data.html).to.not.contain(html);
            await this._showHint(`${this._describeLastElementInQueue()} does not contain HTML ${html}`, "success");
        } catch (error) {
            if (throwError) {
                if (this.safeMode) {
                    await this.pause(
                        `Failed to check if ${this._describeLastElementInQueue()} does not contain HTML ${html}`
                    );
                } else {
                    await this.abort();
                }
            }
            return false;
        }
        await this._hideHint();
        return true;
    }

    async shouldHaveValue(value, throwError = true) {
        await this._executeQueue();
        // Clean up any HTML entities like &nbsp; by replacing them with spaces before comparison
        const actualValue = this._cleanText(this.currentElement.data.value);
        const expectedValue = this._cleanText(value);
        try {
            chaiExpect(actualValue).to.equal(expectedValue);
            await this._showHint(`${this._describeLastElementInQueue()} has value ${value}`, "success");
        } catch (error) {
            if (throwError) {
                if (this.safeMode) {
                    await this.pause(
                        `Failed to check if ${this._describeLastElementInQueue()} has value ${value}, actual value is ${actualValue}, expected value is ${expectedValue}`
                    );
                } else {
                    await this.abort();
                }
            }
            return false;
        }
        await this._hideHint();
        return true;
    }

    async shouldContainValue(value, throwError = true) {
        await this._executeQueue();
        try {
            chaiExpect(this.currentElement.data.value).to.contain(value);
            await this._showHint(`${this._describeLastElementInQueue()} contains value ${value}`, "success");
        } catch (error) {
            if (throwError) {
                if (this.safeMode) {
                    await this.pause(
                        `Failed to check if ${this._describeLastElementInQueue()} contains value ${value}`
                    );
                } else {
                    await this.abort();
                }
            }
            return false;
        }
        await this._hideHint();
        return true;
    }

    async shouldExist(throwError = true) {
        try {
            await this._executeQueue(0, true);
            const count = await this.currentElement.locator.count();
            if (count === 0) {
                if (!throwError) {
                    return false;
                }
                throw new Error(`Element does not exist: ${this._describeLastElementInQueue()}`);
            }
            await expect(this.currentElement.locator.first()).toBeVisible();
            if (throwError) {
                await this._showHint(`${this._describeLastElementInQueue()} exists`, "success");
            }
        } catch (error) {
            if (throwError) {
                if (this.safeMode) {
                    await this.pause(`Failed to check if ${this._describeLastElementInQueue()} exists`);
                } else {
                    await this.abort();
                }
            }
            return false;
        }
        await this._hideHint();
        return true;
    }

    async shouldNotExist(throwError = true) {
        await this._executeQueue(0, true);
        if (!this.currentElement?.locator) return true;
        const count = await this.currentElement.locator.count();
        if (count > 0) {
            if (throwError) {
                if (this.safeMode) {
                    await this.pause(`Failed to check if ${this._describeLastElementInQueue()} does not exist`);
                } else {
                    await this.abort();
                }
            }
            return false;
        }
        await this._showHint(`${this._describeLastElementInQueue()} does not exist`, "success");
        await this._hideHint();
        return true;
    }

    async shouldBeChecked(value = true, throwError = true) {
        await this._executeQueue();
        try {
            chaiExpect(
                this.currentElement.data.checked === "" || this.currentElement.data.checked ? true : false
            ).to.equal(value);
            await this._showHint(
                `${this._describeLastElementInQueue()} is ${value ? "checked" : "unchecked"}`,
                "success"
            );
        } catch (error) {
            if (throwError) {
                if (this.safeMode) {
                    await this.pause(
                        `Failed to check if ${this._describeLastElementInQueue()} is ${value ? "checked" : "unchecked"}`
                    );
                } else {
                    await this.abort();
                }
            }
            return false;
        }
        await this._hideHint();
        return true;
    }

    async shouldBeEnabled(throwError = true) {
        await this._executeQueue();
        try {
            if (!this.currentElement.data.disabled) {
                await this._showHint(`${this._describeLastElementInQueue()} is enabled`, "success");
            } else {
                if (throwError) {
                    if (this.safeMode) {
                        await this.pause(`Failed to check if ${this._describeLastElementInQueue()} is enabled`);
                    } else {
                        await this.abort();
                    }
                }
                return false;
            }
        } catch (error) {
            if (throwError) {
                if (this.safeMode) {
                    await this.pause(`Failed to check if ${this._describeLastElementInQueue()} is enabled`);
                } else {
                    await this.abort();
                }
            }
            return false;
        }
        await this._hideHint();
        return true;
    }

    async shouldBeDisabled(throwError = true) {
        await this._executeQueue();
        try {
            chaiExpect(this.currentElement.data.disabled).to.be.true;
            await this._showHint(`${this._describeLastElementInQueue()} is disabled`, "success");
        } catch (error) {
            if (throwError) {
                if (this.safeMode) {
                    await this.pause(`Failed to check if ${this._describeLastElementInQueue()} is disabled`);
                } else {
                    await this.abort();
                }
            }
            return false;
        }
        await this._hideHint();
        return true;
    }

    async shouldContainClass(className, throwError = true) {
        await this._executeQueue();
        try {
            chaiExpect(this.currentElement.data.class).to.contain(className);
            await this._showHint(`${this._describeLastElementInQueue()} contains class ${className}`, "success");
        } catch (error) {
            if (throwError) {
                if (this.safeMode) {
                    await this.pause(
                        `Failed to check if ${this._describeLastElementInQueue()} contains class ${className}`
                    );
                } else {
                    await this.abort();
                }
            }
            return false;
        }
        await this._hideHint();
        return true;
    }

    async shouldNotContainClass(className, throwError = true) {
        await this._executeQueue();
        try {
            chaiExpect(this.currentElement.data.class).to.not.contain(className);
            await this._showHint(
                `${this._describeLastElementInQueue()} does not contain class ${className}`,
                "success"
            );
        } catch (error) {
            if (throwError) {
                if (this.safeMode) {
                    await this.pause(
                        `Failed to check if ${this._describeLastElementInQueue()} does not contain class ${className}`
                    );
                } else {
                    await this.abort();
                }
            }
            return false;
        }
        await this._hideHint();
        return true;
    }

    /**
     * @type {import("./expect.js").ExpectFramework}
     */
    get expect() {
        // Only the spec reads this getter (`await qa.expect.equal(...)`), and it reads it before the
        // assertion awaits anything — the one moment its variables can be captured.
        this._captureStepContext();
        return this._expect;
    }

    /**
     * Opens a gated step. Must be called as the first statement of an interaction method, while the
     * call is still synchronous with the spec: `_executeQueue()` empties `this.queue` as it resolves,
     * so the only chance to snapshot what the step was asked to find is before it runs.
     *
     * Outside debug mode the returned handle is a pass-through and behaves exactly as the plain
     * `_executeQueue()` / `_showHint()` pair it replaces.
     *
     * @param {() => string} describe - builds the step description; called after resolution, so it can
     *   use `_describeLastElementInQueue()`
     * @returns {{resolve: () => Promise<boolean>, gate: () => Promise<boolean>}} `resolve` finds the
     *   target and returns false if the human chose to skip the step; `gate` announces the step and
     *   returns whether the scripted action should actually run.
     */
    _beginStep(describe) {
        const snapshot = this.debugMode
            ? { queue: [...this.queue], parentElement: this.parentElement, described: null }
            : null;
        return {
            resolve: async () => await this._resolveStep(snapshot),
            gate: async () => await this._gateStep(describe, snapshot),
        };
    }

    /** Restores the queue captured by `_beginStep` so the step can be resolved again. */
    _restoreSnapshot(snapshot) {
        this.queue = [...snapshot.queue];
        this.parentElement = snapshot.parentElement;
    }

    /**
     * Resolves the step's target. In debug mode a failure becomes a question with a Retry, so the
     * human can fix the page by hand — expand a collapsed section, dismiss a modal — and look again
     * without restarting the test. This is the main reason the mode exists.
     * @returns {Promise<boolean>} false when the human chose to skip the step entirely
     */
    async _resolveStep(snapshot) {
        if (!this.debugMode || !this._debug) {
            await this._executeQueue();
            return true;
        }
        // eslint-disable-next-line no-constant-condition
        while (true) {
            try {
                await this._executeQueue();
                return true;
            } catch (error) {
                const description = this._describeLastElementInQueue();
                const decision = await this._debug.askDecision(
                    `Could not find ${description}.\nFix the page by hand if you can, then Retry.`,
                    "error",
                    RESOLVE_FAILURE_DECISIONS
                );
                if (decision === DEBUG_DECISION.RETRY) {
                    this._restoreSnapshot(snapshot);
                    continue;
                }
                if (decision === DEBUG_DECISION.SKIP) {
                    this._debug.log(`[debug] SKIPPED (not found): ${description}`);
                    return false;
                }
                if (decision === DEBUG_DECISION.RUN_TO_END) {
                    await this._leaveDebugMode();
                    // Hand the failure back to the normal machinery, which pauses or aborts per
                    // `safeMode` exactly as it would in an ordinary run.
                    throw error;
                }
                await this.abort(`Stopped in debug mode: could not find ${description}`);
                return false;
            }
        }
    }

    /**
     * Announces the step and, in debug mode, waits for the human to decide.
     * @returns {Promise<boolean>} whether the scripted action should run
     */
    async _gateStep(describe, snapshot) {
        const description = describe();
        if (!this.debugMode || !this._debug) {
            await this._showHint(description, "info");
            return true;
        }
        if (snapshot) snapshot.described = description;

        await this._debug.markTarget(this.currentElement?.locator);
        // Pin the node that is being highlighted, before the human is asked. A Locator is a lazy
        // query, so reading it again after the pause would re-run against whatever the DOM holds by
        // then and always look unchanged — the handle is what makes "is this still the element I was
        // shown?" answerable at all.
        if (snapshot) snapshot.shownNode = await this._elementHandle(this.currentElement?.locator);

        const decision = await this._debug.askDecision(description, "info", GATE_DECISIONS);

        switch (decision) {
            case DEBUG_DECISION.DO:
                return await this._confirmTargetAndRun(description, snapshot);
            case DEBUG_DECISION.MANUAL:
                await this._releaseShownNode(snapshot);
                await this._debug.clearTarget();
                this._debug.log(`[debug] DONE BY HAND (state advanced): ${description}`);
                return false;
            case DEBUG_DECISION.SKIP:
                await this._releaseShownNode(snapshot);
                await this._debug.clearTarget();
                this._debug.log(`[debug] SKIPPED (state NOT advanced): ${description}`);
                return false;
            case DEBUG_DECISION.RUN_TO_END:
                await this._releaseShownNode(snapshot);
                this._debug.log(`[debug] RUN TO END from: ${description}`);
                await this._leaveDebugMode();
                await this._showHint(description, "info");
                return true;
            default:
                await this._releaseShownNode(snapshot);
                await this.abort(`Stopped in debug mode at: ${description}`);
                return false;
        }
    }

    /** Drops the pinned node from `_gateStep`, whatever the step's outcome. */
    async _releaseShownNode(snapshot) {
        if (!snapshot?.shownNode) return;
        const handle = snapshot.shownNode;
        snapshot.shownNode = null;
        try {
            await handle.dispose();
        } catch (error) {}
    }

    /**
     * Re-resolves the target before acting on it. The element was found and outlined before the human
     * was asked, and that was minutes ago — they may have navigated, re-sorted a grid or reloaded, so
     * the resolved locator can be detached or now point at a different row. Acting on a stale locator
     * would be worse than failing, so a changed target is reported and confirmed rather than used.
     * @returns {Promise<boolean>} whether the scripted action should run
     */
    async _confirmTargetAndRun(description, snapshot) {
        await this._debug.clearTarget();
        // Captured in `_gateStep` at the moment this element was outlined — not re-read here, which
        // would just return whatever matches now.
        const previous = snapshot?.shownNode || null;

        let changed = false;
        if (snapshot && snapshot.queue.length > 0) {
            this._restoreSnapshot(snapshot);
            try {
                await this._executeQueue();
            } catch (error) {
                await this._releaseShownNode(snapshot);
                this._debug.log(`[debug] target vanished before it could be used: ${description}`);
                const retry = await this._debug.askDecision(
                    `${description}\n\nThe element is gone now — it could not be found again.`,
                    "error",
                    RESOLVE_FAILURE_DECISIONS
                );
                if (retry === DEBUG_DECISION.RETRY) return await this._confirmTargetAndRun(description, snapshot);
                if (retry === DEBUG_DECISION.RUN_TO_END) {
                    await this._leaveDebugMode();
                    throw error;
                }
                if (retry === DEBUG_DECISION.SKIP) return false;
                await this.abort(`Stopped in debug mode: ${description}`);
                return false;
            }
            const current = await this._elementHandle(this.currentElement?.locator);
            changed = !(await this._isSameNode(previous, current));
            await this._releaseShownNode(snapshot);
            if (current) await current.dispose().catch(() => {});
        } else {
            await this._releaseShownNode(snapshot);
        }

        if (!changed) {
            this._debug.log(`[debug] DID: ${description}`);
            await this._showHint(description, "info");
            return true;
        }

        // Different element than the one that was outlined — show the new one and ask again.
        await this._debug.markTarget(this.currentElement?.locator);
        const decision = await this._debug.askDecision(
            `${description}\n\nThe page changed: this is now a DIFFERENT element than the one highlighted before. The new target is outlined — confirm only if it is right.`,
            "warning",
            MISMATCH_DECISIONS
        );
        await this._debug.clearTarget();
        if (decision === DEBUG_DECISION.DO) {
            this._debug.log(`[debug] DID (on re-resolved element): ${description}`);
            await this._showHint(description, "info");
            return true;
        }
        if (decision === DEBUG_DECISION.MANUAL) {
            this._debug.log(`[debug] DONE BY HAND (state advanced): ${description}`);
            return false;
        }
        if (decision === DEBUG_DECISION.SKIP) {
            this._debug.log(`[debug] SKIPPED (state NOT advanced): ${description}`);
            return false;
        }
        await this.abort(`Stopped in debug mode at: ${description}`);
        return false;
    }

    /**
     * @param {import('@playwright/test').Locator} locator
     * @returns {Promise<import('@playwright/test').ElementHandle | null>}
     */
    async _elementHandle(locator) {
        if (!locator) return null;
        try {
            return await locator.elementHandle({ timeout: 2000 });
        } catch (error) {
            return null;
        }
    }

    /** Compares two handles by DOM node identity, so a detached element never counts as the same. */
    async _isSameNode(first, second) {
        if (!first || !second) return false;
        try {
            return await this.page.evaluate(([a, b]) => a === b, [first, second]);
        } catch (error) {
            // Could not compare — treat as changed, so the human is asked instead of acting blindly.
            return false;
        }
    }

    /** Hands control back to the automation for the rest of the test. */
    async _leaveDebugMode() {
        this.debugMode = false;
        QA.debugModeActive = false;
        const debug = this._debug;
        this._debug = null;
        if (debug) await debug.dispose();
    }

    /**
     * Pause the test execution and show a hint with the given text, buttons and type.
     * @param {string} text - The text to show in the hint.
     * @param {Array<{ text: string, onClick: () => void }>} buttons - The buttons to show in the hint.
     * @param {"info" | "success" | "warning" | "error"} type - The type of the hint.
     * @param {string} traceDetails - Extra details to include only when the trace is shown.
     * @returns {Promise<void>}
     */
    pause(
        text = "Paused",
        buttons = [
            { text: "Continue", onClick: async () => await this.continue() },
            {
                text: "Stop",
                onClick: async () => await this.abort(),
            },
            {
                text: "Show trace in console",
                onClick: async () => await this.showTrace(),
            },
        ],
        type = "warning",
        traceDetails = ""
    ) {
        this._pausedReason = text;
        // A `qa.pause(...)` written directly in the spec is still synchronous with it, so this can
        // read the variables of the paused line itself; a pause raised from inside the framework
        // captures nothing new and keeps the context of the step that failed.
        this._captureStepContext();
        this._pausedStepContext = this._lastStepContext;
        this._pausedExecutionTrace = this._buildExecutionTrace(text, traceDetails);
        return new Promise(async (resolve) => {
            this._pauseFrames.push({
                resolve,
                reason: text,
                trace: this._pausedExecutionTrace,
                context: this._pausedStepContext,
            });
            await this._startUserActionRecording(text);
            await this._showHint(text, type, buttons);
        });
    }

    continue() {
        const frame = this._pauseFrames.pop();
        if (!frame) return;
        this._logPauseRelease();
        // Restore the enclosing pause's diagnostics, if this pause was nested inside another one, so
        // `showTrace()` and a later release keep describing the pause that is actually still held.
        const parent = this._pauseFrames[this._pauseFrames.length - 1] || null;
        this._pausedReason = parent?.reason || null;
        this._pausedExecutionTrace = parent?.trace || null;
        this._pausedStepContext = parent?.context || null;
        this._hideHint();
        frame.resolve();
    }

    /**
     * Logs where the run was suspended and starts capturing the manual actions performed while the
     * pause holds the process. Never throws: a diagnostic must not break the pause itself.
     * @param {string} reason
     * @returns {Promise<void>}
     */
    async _startUserActionRecording(reason) {
        if (!this.recordUserActionsOnPause) return;
        try {
            await this._userActionRecorder.start();
        } catch (error) {}
        const pauseNumber = this._userActionRecorder.pauseNumber;
        const message = [
            `MANUAL PAUSE #${pauseNumber} — the scenario stopped here and waits for a human: "${reason}"`,
            "Every action performed from now until Continue/Stop is a manual user action, not a scripted step.",
            this._pausedExecutionTrace || this._buildExecutionTrace(reason),
            AI_AGENT_PAUSE_GUIDANCE,
        ].join("\n");
        if (QA.reporter) {
            try {
                await QA.reporter.log(message, "warning", this.withSnapshots);
            } catch (error) {}
        }
    }

    /**
     * Stops the recorder and logs what the released pause means for the scenario: which test-script
     * line did not complete (was skipped and replaced by the human), the trace of that line, and the
     * manual actions performed instead of it.
     * Synchronous on purpose: `continue()` resolves the pause immediately, so the recording flag and
     * the log line must be registered before the scenario resumes.
     * @returns {void}
     */
    _logPauseRelease() {
        let captured = [];
        if (this.recordUserActionsOnPause) {
            try {
                captured = this._userActionRecorder.stop();
            } catch (error) {}
        }
        if (!QA.reporter) return;

        const reason = this._pausedReason || "Paused";
        const trace = this._pausedExecutionTrace || this._buildExecutionTrace(reason);
        const specLocation = this._extractSpecLocation(trace);
        const pauseNumber = this._userActionRecorder.pauseNumber;
        const aborted = !!this._aborting;

        const lines = aborted
            ? [
                  `MANUAL PAUSE #${pauseNumber} released by Stop/abort — the scenario step never completed: "${reason}"`,
                  `Test-script line that did not complete: ${specLocation}`,
              ]
            : [
                  `MANUAL PAUSE #${pauseNumber} released (Continue) — SKIPPED SCENARIO STEP: "${reason}"`,
                  `Skipped test-script line: ${specLocation}`,
                  "This line of the test script did not do its job: the run was resumed by a human instead of by the scenario, so treat this step as skipped/unverified.",
              ];

        if (!this.recordUserActionsOnPause) {
            lines.push(
                "Manual user action logging is disabled (recordUserActionsOnPause: false), so what the human did during this pause was not captured."
            );
        } else if (captured.length) {
            lines.push(
                `${captured.length} manual user action(s) were performed instead of the skipped step, none of them scripted in the scenario:`,
                ...captured.map((action) => `   ${action.index}. ${action.description}`)
            );
        } else {
            lines.push(
                "No user action was captured in the page — the pause was released without interacting with the application."
            );
        }

        lines.push(trace, AI_AGENT_PAUSE_GUIDANCE);

        try {
            // Not awaited: `QAReporter.log` records the line synchronously before its first await.
            Promise.resolve(QA.reporter.log(lines.join("\n"), aborted ? "error" : "warning")).catch(() => {});
        } catch (error) {}
    }

    /**
     * Pulls the `*.spec` file location out of a trace produced by `_buildExecutionTrace`.
     * @param {string} trace
     * @returns {string} the `file:line:column` of the paused step, or a hint to read the trace.
     */
    _extractSpecLocation(trace) {
        const prefix = "Spec location: ";
        const line = String(trace || "")
            .split("\n")
            .find((candidate) => candidate.startsWith(prefix));
        return line ? line.slice(prefix.length) : "unknown — see the stack frames in the trace below";
    }

    /**
     * Reporter sink for a single manual action captured by `UserActionRecorder`.
     * @param {string} message
     * @returns {void}
     */
    _reportUserAction(message) {
        if (!QA.reporter) return;
        try {
            // Not awaited: the human keeps interacting with the page while this resolves, and the log
            // line itself is recorded synchronously.
            Promise.resolve(QA.reporter.userAction(message, this.withSnapshots)).catch(() => {});
        } catch (error) {}
    }

    /**
     * Reads the variables the test script holds right now and keeps them as the context of the
     * current step. Best effort by design: the variables of a `*.spec.js` frame only exist while
     * that frame is on the stack, so callers must invoke this before awaiting anything, and a
     * capture that finds no test-script frame leaves the previous one in place.
     * @returns {void}
     */
    _captureStepContext() {
        if (!this.captureContextVariables) return;
        try {
            const context = captureContextVariables();
            // A capture without test-script frames is kept only while there is nothing better: it
            // still carries the reason no variables could be read.
            if (context?.frames?.length || !this._lastStepContext) this._lastStepContext = context;
        } catch (error) {}
    }

    /**
     * Prints the execution trace of the paused step together with the values the test script was
     * working with: the locals at the line that called into the framework, the variables of the
     * frames above it and the file-level variables of the `*.spec.js` file.
     * @returns {Promise<void>}
     */
    async showTrace() {
        const trace = this._pausedExecutionTrace || this._buildExecutionTrace("Trace requested outside pause()");
        const context = this._pausedStepContext || this._lastStepContext;
        const report = this.captureContextVariables
            ? `${trace}\n${formatContextVariables(context)}`
            : `${trace}\nTest context variables: not captured (captureContextVariables: false).`;
        console.log(report);
        try {
            await this.page.evaluate((traceText) => {
                console.log(traceText);
            }, report);
        } catch (error) {}
        if (QA.reporter) {
            await QA.reporter.log(report, "info");
        }
    }

    async abort(msg = "Aborted.") {
        // The pause released below ends the run, so nothing is "skipped and continued" — the release
        // log must say the step never completed instead.
        this._aborting = true;
        // Capture where in the *.spec file execution stopped, and a screenshot of this moment.
        const trace = this._pausedExecutionTrace || this._buildExecutionTrace(msg);
        console.log(trace);
        if (QA.reporter) {
            try {
                await QA.reporter.log(trace, "error");
            } catch (error) {}
            try {
                await QA.reporter.snapshot(`Aborted: ${msg}`);
            } catch (error) {}
        }

        // Drain the whole stack: aborting must release every held pause, not just the innermost one,
        // or an enclosing gate would keep the process alive after the run is over.
        while (this._pauseFrames.length > 0) this.continue();
        await this._showHint(msg, "error");
        await this.waitFor(2000, false);
        this._hideHint();
        // After the message has been shown, not before — disposing first would leave nowhere to
        // render it in debug mode.
        if (this._debug) await this._debug.dispose();
        if (typeof process !== "undefined" && typeof process.exit === "function") {
            process.exit(1);
        } else {
            // Forcefully halt further JS execution
            // eslint-disable-next-line no-constant-condition
            while (true) {
                /* infinite loop to halt execution in browser environment */
            }
        }
    }

    async copy(text) {
        await this.page.evaluate((text) => {
            navigator.clipboard.writeText(text);
        }, text);
        await this._showHint(`Copied ${text} to clipboard`, "success");
        await this._hideHint();
    }

    async paste() {
        // Get the currently copied-to-clipboard value from the browser context
        let clipboardValue;
        try {
            clipboardValue = await this.page.evaluate(async () => {
                // Prefer modern Clipboard API
                if (navigator.clipboard && navigator.clipboard.readText) {
                    return await navigator.clipboard.readText();
                }
                // Fallback for older browsers (rarely needed in automation)
                if (window.clipboardData && window.clipboardData.getData) {
                    // IE
                    return window.clipboardData.getData("Text");
                }
                // No clipboard access
                return null;
            });
        } catch (error) {
            await this._showHint(`Failed to get clipboard value: ${error.message}`, "error");
            return null;
        } finally {
            await this._hideHint();
        }
        return clipboardValue;
    }

    /**
     * Trigger a file download and save it to a temp path. Use when a click/action
     * causes the browser to download a file (report/export button, etc.).
     * @param {string} hint - Description shown in the snapshot/log.
     * @param {(page: import('playwright').Page) => Promise<void>} triggerAction - Performs the action that starts the download.
     * @param {"info" | "success" | "warning" | "error"} [type="info"]
     * @returns {Promise<{ filename: string, path: string, download: import('playwright').Download }>}
     */
    async download(hint, triggerAction, type = "info") {
        await this._showHint(hint, type);
        try {
            const [dl] = await Promise.all([this.page.waitForEvent("download"), triggerAction(this.page)]);
            const path = join(tmpdir(), `qalight_download_${randomUUID()}_${dl.suggestedFilename()}`);
            await dl.saveAs(path);
            return { filename: dl.suggestedFilename(), path, download: dl };
        } catch (error) {
            if (this.safeMode) {
                await this.pause(`Failed to download after "${hint}". Perform manual action and continue.`);
            } else {
                await this.abort();
            }
        } finally {
            await this._hideHint();
        }
    }

    /**
     * Same as `download`, but also parses the saved file with the given parser
     * (e.g. `parseXlsx`/`parseCsv` from `qalight/src/files/*`).
     * @param {string} hint
     * @param {(page: import('playwright').Page) => Promise<void>} triggerAction
     * @param {(path: string) => any} parser
     * @param {"info" | "success" | "warning" | "error"} [type="info"]
     * @returns {Promise<{ filename: string, path: string, rows: any }>}
     */
    async downloadAndParse(hint, triggerAction, parser, type = "info") {
        const { filename, path } = await this.download(hint, triggerAction, type);
        return { filename, path, rows: parser(path) };
    }

    async _goToParent(item) {
        if (!this.currentElement) return;
        this.currentElement.locator = this.currentElement.locator.locator(`..`).nth(item.parent);
        this.currentElement.data = await WeightPointCalculator.prepareData(this.currentElement.locator);
        this.currentElement.data.stringified = `Parent of ${this.currentElement.data.stringified}`;
    }

    async _executeQueue(tries = 0, checking = false) {
        // First statement of the step and still synchronous with the spec call, which is the only
        // moment the test-script frame is readable. Retries (`tries > 0`) run after an await, when
        // that frame is already gone, so they must not overwrite what the entry captured.
        if (tries === 0) this._captureStepContext();
        if (this.queue.length === 0) return this;
        await this.waitFor(this.timeout, false);
        await this.api.waitForIdle();
        this.currentElement = null;
        this.matchedElements = [];
        if (typeof this.waiter === "function") await this.waiter();
        if (this.parentElement) {
            if (this.parentElement.locator) {
                this.currentElement = this.parentElement;
            } else {
                const { element, elements } = await this._getElement(
                    this.page.locator("body"),
                    this.parentElement.tag,
                    this.parentElement.identifiers,
                    this.parentElement.exceptIdentifiers,
                    this.parentElement.index,
                    tries,
                    checking
                );
                this.currentElement = element;
                this.matchedElements = elements;
                if (!element) {
                    await this._showHint(
                        `No element was found ${this._describeLastElementInQueue()}`,
                        checking ? "info" : "error"
                    );
                    await this.waitFor(3000, false);
                    await this._hideHint();
                    this.queue = [];
                    if (checking) {
                        return this;
                    }
                    throw new QAError(`No element was found ${this._describeLastElementInQueue()}`, this.queue);
                }
            }
        }
        for (const item of this.queue) {
            if (typeof item === "object" && !item.hasOwnProperty("parent")) {
                let { element, elements } = await this._getElement(
                    this.currentElement?.locator || this.page.locator("body"),
                    item.tag,
                    item.identifiers,
                    item.exceptIdentifiers,
                    item.index,
                    tries,
                    checking
                );
                if (item.aroundDepth > 0 && !element && this.currentElement) {
                    let currentDepth = 1;
                    while (currentDepth < item.aroundDepth && !element) {
                        const result = await this._getElement(
                            this.currentElement.locator,
                            item.tag,
                            item.identifiers,
                            item.exceptIdentifiers,
                            item.index,
                            tries,
                            checking
                        );
                        element = result?.element;
                        elements = result?.elements;
                        currentDepth++;
                    }
                }
                this.currentElement = element;
                this.matchedElements = elements;
                if (!element) {
                    await this._showHint(
                        `No element was found ${this._describeLastElementInQueue()}`,
                        checking ? "info" : "error"
                    );
                    await this.waitFor(1000, false);
                    await this._hideHint();
                    this.queue = [];
                    if (checking) {
                        return this;
                    }
                    throw new QAError(`No element was found ${this._describeLastElementInQueue()}`, this.queue);
                }
            } else if (typeof item === "object" && item.hasOwnProperty("parent") && this.currentElement?.locator) {
                await this._goToParent(item);
            }
        }
        if (this.currentElement?.locator) {
            this._describeLastElementInQueue();
            this.queue = [];
            if (!(await this._checkIfVisible())) {
                await this._scrollCurrentElementIntoViewport();
            }
        } else {
            if (tries > 3 && !checking) {
                await this._showHint(`No element was found ${this._describeLastElementInQueue()}`, "error");
                await this.waitFor(3000, false);
                await this._hideHint();
                throw new QAError(`No element was found ${this._describeLastElementInQueue()}`, this.queue);
            }
            if (checking && tries > 1) {
                this._describeLastElementInQueue();
                this.queue = [];
                return this;
            }
            await this._showHint(
                `No element found (${this._describeLastElementInQueue()}), retrying... (${tries + 1})`
            );
            await this.waitFor(1000 * (tries + 1), false);
            await this._hideHint();
            return await this._executeQueue(tries + 1, checking);
        }
        return this;
    }

    async _getElement(
        parent,
        tag,
        identifiers = [],
        exceptIdentifiers = [],
        index = 0,
        tries = 0,
        allIdentifiers = false
    ) {
        const elements = await this._getAllElements(parent, tag, identifiers, tries);
        let maxWeight = 0;
        for (const element of elements) {
            const weightCalculator = new WeightPointCalculator(element, identifiers, exceptIdentifiers);
            const weightPlus = weightCalculator.calculateWeight(false, allIdentifiers);
            const weightMinus = weightCalculator.calculateWeight(true, allIdentifiers);
            element.weight = weightPlus - weightMinus;
            maxWeight = Math.max(maxWeight, element.weight);
        }
        const matchedElements = elements.filter(
            (element) => element.weight === maxWeight && (element.weight > 0 || identifiers.length === 0)
        );
        for (let i = 0; i < matchedElements.length; i++) {
            for (let j = 0; j < matchedElements.length; j++) {
                if (
                    i !== j &&
                    !matchedElements[j].data._isParent &&
                    this._isParent(matchedElements[j], matchedElements[i])
                ) {
                    matchedElements[j].data._isParent = true;
                }
            }
        }
        const matchedElementsExludeParents = matchedElements.filter((element) => !element.data._isParent);
        if (index < 0) {
            index = matchedElementsExludeParents.length + index;
        }
        return { element: matchedElementsExludeParents?.[index] ?? null, elements: matchedElementsExludeParents };
    }

    _isParent(parentElement, childElement) {
        const parentPath = parentElement.data._domPath;
        const childPath = childElement.data._domPath;
        if (!Array.isArray(parentPath) || !Array.isArray(childPath)) {
            throw new Error("isParentDomPath: both arguments must be arrays");
        }

        if (parentPath.length >= childPath.length) {
            return false;
        }

        for (let i = 0; i < parentPath.length; i++) {
            if (parentPath[i].tag !== childPath[i].tag || parentPath[i].index !== childPath[i].index) {
                return false;
            }
        }

        return true;
    }

    _validateTag(tag) {
        if (typeof tag !== "string" || !this.TAGS.hasOwnProperty(tag))
            throw new QAError("Tag must be a string and one of the following: " + Object.keys(this.TAGS).join(", "));
        return this.TAGS[tag];
    }

    _normalizeIdentifiers(identifiers, exceptIdentifiers) {
        if (!identifiers) identifiers = [];
        if (!exceptIdentifiers) exceptIdentifiers = [];
        if (typeof identifiers === "string") identifiers = [identifiers];
        if (typeof exceptIdentifiers === "string") exceptIdentifiers = [exceptIdentifiers];
        if (typeof identifiers === "object" && !Array.isArray(identifiers))
            identifiers = Object.entries(identifiers).map(([key, value]) => ({ [key]: value }));
        if (typeof exceptIdentifiers === "object" && !Array.isArray(exceptIdentifiers))
            exceptIdentifiers = Object.entries(exceptIdentifiers).map(([key, value]) => ({ [key]: value }));
        if (this.restrictionMapping) {
            const additionalIdentifiers = [];
            identifiers = identifiers.filter((identifier) => {
                if (typeof identifier === "string" && this.restrictionMapping.hasOwnProperty(identifier)) {
                    if (Array.isArray(this.restrictionMapping[identifier])) {
                        additionalIdentifiers.push(...this.restrictionMapping[identifier]);
                    } else {
                        additionalIdentifiers.push(this.restrictionMapping[identifier]);
                    }
                    return false;
                }
                return true;
            });
            identifiers = [...identifiers, ...additionalIdentifiers];
        }
        if (this.restrictionMapping) {
            const additionalExceptIdentifiers = [];
            exceptIdentifiers = exceptIdentifiers.filter((identifier) => {
                if (typeof identifier === "string" && this.restrictionMapping.hasOwnProperty(identifier)) {
                    if (Array.isArray(this.restrictionMapping[identifier])) {
                        additionalExceptIdentifiers.push(...this.restrictionMapping[identifier]);
                    } else {
                        additionalExceptIdentifiers.push(this.restrictionMapping[identifier]);
                    }
                    return false;
                }
                return true;
            });
            exceptIdentifiers = [...exceptIdentifiers, ...additionalExceptIdentifiers];
        }
        return { identifiers, exceptIdentifiers };
    }

    async _showHint(text = "", type = "info", buttons = []) {
        if (this.debugMode && this._debug) {
            // In debug mode the panel is the only surface, so every hint the framework emits — waits,
            // resolution retries, assertion verdicts — lands there instead of in the transient bar.
            if (buttons.length > 0) {
                // A caller with its own buttons is holding the run (this is how `pause()` arrives
                // here), so those buttons have to be reachable from the panel.
                //
                // Re-present until the pause is actually released: not every button releases it —
                // "Show trace in console" only prints — and answering a question clears the panel's
                // buttons, which would otherwise strand a still-held pause with nothing to click.
                const heldFrames = this._pauseFrames.length;
                do {
                    await this._debug.presentButtons(text, type, buttons);
                } while (heldFrames > 0 && this._pauseFrames.length >= heldFrames && !this._aborting);
            } else {
                await this._debug.setStatus(text, type);
            }
            return;
        }
        if (!this.withHint) return;
        const colors = {
            info: "blue",
            success: "green",
            warning: "orange",
            error: "red",
        };
        const color = colors[type] || colors.info;
        try {
            for (let idx = 0; idx < buttons.length; idx++) {
                const button = buttons[idx];
                if (typeof button.onClick === "function") {
                    this._buttonActionsHandlers[idx] = async () => await button.onClick?.();
                    try {
                        await this.page.exposeFunction("__qalight__dispatcher", async (idx) =>
                            this._buttonActionsHandlers[idx]?.()
                        );
                    } catch (error) {}
                }
            }
            const hintPopupElementWrapper = await this.page.$("#qa-hint-popup-wrapper");
            if (!hintPopupElementWrapper) {
                await this._injectQaHintPopup(color);
            }
            if (hintPopupElementWrapper) {
                await hintPopupElementWrapper.evaluate(
                    (el, { color }) => {
                        el.style.backgroundColor = color;
                        el.style.display = "flex";
                    },
                    { color }
                );
            }
            const hintPopupElement = await this.page.$("#qa-hint-popup");
            if (hintPopupElement) {
                await hintPopupElement.evaluate(
                    (el, { text, color, buttons }) => {
                        // el.style.backgroundColor = color;
                        // The style property cannot set "!important"; use setProperty for that
                        // document.body.style.setProperty("padding-top", "30px", "important");
                        el.textContent = text;
                        el.style.display = "flex";
                        if (buttons?.length > 0) {
                            buttons.forEach((button, idx) => {
                                const buttonElement = document.createElement("button");
                                buttonElement.textContent = button.text;
                                buttonElement.addEventListener("click", () => {
                                    window["__qalight__dispatcher"](idx);
                                });
                                el.appendChild(buttonElement);
                            });
                        }
                    },
                    { text, color, buttons: buttons.map((button) => ({ text: button.text })) }
                );
            }
            if (this.currentElement?.locator) {
                await this._highlight(this.currentElement.locator, { ms: this.timeout });
            }
            if (QA.reporter) {
                await QA.reporter.log(text, type, this.withSnapshots);
            }
        } catch (error) {}
    }

    async _hideHint() {
        // The debug panel is permanent and swaps its content instead of hiding: with eight gated
        // methods, hiding between steps would flicker it on and off and burn `waitFor(200)` each time.
        if (this.debugMode) return;
        if (!this.withHint) return;
        try {
            const hintPopupElementWrapper = await this.page.$("#qa-hint-popup-wrapper");
            const hintPopupElement = await this.page.$("#qa-hint-popup");
            await this.waitFor(200, false);
            if (hintPopupElementWrapper) {
                await hintPopupElementWrapper.evaluate((el) => {
                    el.style.backgroundColor = "blue";
                    el.style.display = "none";
                });
            }
            if (hintPopupElement) {
                await hintPopupElement.evaluate((el) => {
                    el.style.display = "none";
                });
            }
        } catch (error) {}
    }

    async _getAllElements(parent, tag, identifiers = [], tries = 0) {
        let results = [];
        const elements = [];
        await this.page.waitForLoadState("load");
        let selectors = identifiers
            .filter((identifier) => typeof identifier === "object" && !identifier.hasOwnProperty("parent"))
            .map((identifier) => {
                return Object.entries(identifier).map(([key, value]) => `${tag}:visible[${key}*="${value}"]`);
            })
            .join(", ");
        selectors = selectors || `${tag}:visible`;
        const loc = parent.locator(selectors);
        try {
            await loc.first().waitFor({ state: "visible", timeout: 1000 * (tries + 1) });
            results = await loc.all();
        } catch (error) {
            results = [];
        }
        for (const result of results) {
            try {
                const data = await WeightPointCalculator.prepareData(result);
                elements.push({ locator: result, data });
            } catch (error) {
                console.error(`Error extracting data from locator: ${result.toString()}, error: ${error.message}`);
            }
        }
        return elements;
    }

    async _injectQaHintPopup(color) {
        await this.page.evaluate(
            ({ color }) => {
                const ID = "qa-hint-popup";
                const WRAPPER_ID = "qa-hint-popup-wrapper";

                let wrapper = document.getElementById(WRAPPER_ID);
                if (!wrapper) {
                    wrapper = document.createElement("div");
                    wrapper.id = WRAPPER_ID;
                    wrapper.style.position = "fixed";
                    wrapper.style.display = "flex";
                    wrapper.style.alignItems = "center";
                    wrapper.style.justifyContent = "center";
                    wrapper.style.top = "0";
                    wrapper.style.right = "0";
                    wrapper.style.zIndex = "2147483647";
                    wrapper.style.width = "100vw";
                    wrapper.style.minHeight = "20px";
                    wrapper.style.backgroundColor = color;
                    document.documentElement.appendChild(wrapper);
                    // document.body.style.setProperty("padding-top", "30px", "important");
                }

                let el = document.getElementById(ID);
                if (!el) {
                    el = document.createElement("div");
                    el.id = ID;

                    // styling: doesn't reflow page, doesn't block clicks
                    el.style.position = "relative";
                    el.style.display = "block";
                    el.style.color = "white";
                    el.style.fontWeight = "600";
                    el.style.fontFamily = "system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif";
                    el.style.fontSize = "12px";
                    el.style.lineHeight = "1.25";
                    el.style.textAlign = "center";
                    el.style.whiteSpace = "pre-wrap";
                    el.style.display = "flex";
                    el.style.alignItems = "center";
                    el.style.justifyContent = "center";
                    el.style.gap = "5px";
                    wrapper.appendChild(el);
                }
            },
            { color }
        );
    }

    // Optional helper to remove it
    async _removeQaHintPopup() {
        await this.page.evaluate(() => {
            try {
                const el = document.getElementById("qa-hint-popup");
                if (el) el.remove();
            } catch (error) {}
        });
    }

    async _highlight(locator, { ms = 800 } = {}) {
        if (!this.withHighlight) return;
        // `locator.evaluate` auto-waits for the element to resolve. A caller can legitimately hand
        // us a locator whose element is already gone (e.g. a hint shown right after a click that
        // closed the dropdown containing the clicked <li>), and since consumers typically leave
        // Playwright's `actionTimeout` unset, that wait is unbounded — it would hang until the
        // whole test times out. Highlighting is purely cosmetic, so bound it and give up quietly.
        try {
            await locator.evaluate(
                async (el, ms) => {
                    const prevOutline = el.style.outline;
                    const prevOutlineOffset = el.style.outlineOffset;
                    const backgroundColor = el.style.backgroundColor;

                    el.style.outline = "3px solid #ff00ff";
                    el.style.outlineOffset = "2px";
                    el.style.backgroundColor = "#ff00ff";

                    setTimeout(() => {
                        el.style.outline = prevOutline;
                        el.style.outlineOffset = prevOutlineOffset;
                        el.style.backgroundColor = backgroundColor;
                    }, ms);
                },
                ms,
                { timeout: HIGHLIGHT_RESOLVE_TIMEOUT }
            );
        } catch (error) {}
    }

    _cleanText(val) {
        if (val === null || val === undefined) return "";
        if (typeof val !== "string") val = String(val);
        return val
            .replace(/\u00A0|&nbsp;/g, " ")
            .replace(/&amp;/g, "&")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .trim();
    }

    _describeLastElementInQueue() {
        // const lastElement = this.queue[this.queue.length - 1];
        let description = null;
        if (this.queue.length > 0) {
            let details = "";
            const lastElement = this.queue[this.queue.length - 1];
            for (const elem of this.queue) {
                let addSpecialSymbol = false;
                if (details.length > 0) addSpecialSymbol = true;
                if (typeof elem === "object") {
                    if (Array.isArray(elem.identifiers)) {
                        let isFirstIdentifier = true;
                        for (const identifier of elem.identifiers) {
                            if (typeof identifier === "string") {
                                if (addSpecialSymbol && identifier) {
                                    details += " > ";
                                    addSpecialSymbol = false;
                                }
                                details += `${isFirstIdentifier ? "" : ", "}${identifier}`;
                            } else if (Array.isArray(identifier)) {
                                if (addSpecialSymbol && identifier) {
                                    details += " > ";
                                    addSpecialSymbol = false;
                                }
                                details += `${JSON.stringify(
                                    identifier
                                        .map((item) => {
                                            if (typeof item === "string") {
                                                return item;
                                            } else if (typeof item === "object") {
                                                return `${Object.entries(item)
                                                    .map(([key, value]) => `${key}=${value}`)
                                                    .join(", ")}`;
                                            }
                                        })
                                        .join(", ")
                                )}`;
                            } else if (typeof identifier === "object") {
                                if (addSpecialSymbol && identifier) {
                                    details += " > ";
                                    addSpecialSymbol = false;
                                }
                                details += `${Object.entries(identifier)
                                    .map(([key, value]) => `${key}=${value}`)
                                    .join(", ")}`;
                            }
                            isFirstIdentifier = false;
                        }
                    }
                }
            }
            description = lastElement ? `${lastElement.tag} (${details})` : "";
            this._shadowDescription = description;
        }
        return description || this._shadowDescription;
    }

    _buildExecutionTrace(reason = "Paused", details = "") {
        const traceError = new Error(reason);
        if (typeof Error.captureStackTrace === "function") {
            Error.captureStackTrace(traceError, this._buildExecutionTrace);
        }

        const rawStack = typeof traceError.stack === "string" ? traceError.stack : `${reason}`;
        const lines = rawStack.split("\n").map((line) => line.trimEnd());
        const stackLines = lines.slice(1).filter(Boolean);
        const cwd =
            typeof process !== "undefined" && typeof process.cwd === "function"
                ? process.cwd().replace(/\\/g, "/")
                : "";

        const isWorkspaceFrame = (line) => cwd && line.replace(/\\/g, "/").includes(cwd);
        const isInternalQaFrame = (line) =>
            /\/src\/(qa|expect|console|reporter)\.js:\d+:\d+/.test(line.replace(/\\/g, "/"));

        const relevantFrames = stackLines.filter((line) => isWorkspaceFrame(line) && !isInternalQaFrame(line));
        const fallbackFrames = stackLines.filter((line) => isWorkspaceFrame(line));
        const displayFrames = (relevantFrames.length > 0 ? relevantFrames : fallbackFrames).slice(0, 12);
        const specFrame =
            displayFrames.find((line) => /\.spec\.[jt]sx?:\d+:\d+/.test(line)) ||
            relevantFrames.find((line) => /\.spec\.[jt]sx?:\d+:\d+/.test(line)) ||
            fallbackFrames.find((line) => /\.spec\.[jt]sx?:\d+:\d+/.test(line)) ||
            null;

        const traceLines = [`QA execution trace: ${reason}`];
        if (this.testInfo?.title) {
            traceLines.push(`Test: ${this.testInfo.title}`);
        }
        if (this.testInfo?.file) {
            const testLocationParts = [this.testInfo.file];
            if (typeof this.testInfo.line === "number") {
                testLocationParts.push(this.testInfo.line);
                if (typeof this.testInfo.column === "number") {
                    testLocationParts.push(this.testInfo.column);
                }
            }
            traceLines.push(`Test file: ${testLocationParts.join(":")}`);
        }
        if (specFrame) {
            traceLines.push(`Spec location: ${specFrame.replace(/^\s*at\s+/, "")}`);
        }
        if (this.page && typeof this.page.url === "function") {
            try {
                traceLines.push(`Page: ${this.page.url()}`);
            } catch (error) {}
        }
        traceLines.push("Relevant stack frames:");
        if (displayFrames.length > 0) {
            traceLines.push(...displayFrames);
        } else {
            traceLines.push(...stackLines.slice(0, 12));
        }
        if (details) {
            traceLines.push(details);
        }

        return traceLines.join("\n");
    }

    async _checkIfVisible(target = this.currentElement.locator) {
        try {
            const isVisible = await target.first().isVisible();
            if (isVisible) {
                const isInViewport = await target.first().evaluate((el) => {
                    const rect = el.getBoundingClientRect();
                    return (
                        rect.top >= 0 &&
                        rect.left >= 0 &&
                        rect.bottom <= (window.innerHeight || document.documentElement.clientHeight) &&
                        rect.right <= (window.innerWidth || document.documentElement.clientWidth)
                    );
                });
                if (isInViewport) return true;
            }
            return false;
        } catch (error) {
            return false;
        }
    }

    async _scrollCurrentElementIntoViewport() {
        if (!this.currentElement?.locator) return;

        if (await this._checkIfVisible(this.currentElement.locator)) return;

        await this.currentElement.locator.first().evaluate((el) => {
            const isScrollable = (node, axis) => {
                const style = window.getComputedStyle(node);
                const overflow = axis === "y" ? style.overflowY : style.overflowX;
                const hasScrollableOverflow = overflow === "auto" || overflow === "scroll" || overflow === "overlay";
                const canScroll =
                    axis === "y" ? node.scrollHeight > node.clientHeight : node.scrollWidth > node.clientWidth;

                return hasScrollableOverflow && canScroll;
            };

            let parent = el.parentElement;
            while (parent) {
                const parentRect = parent.getBoundingClientRect();
                const elementRect = el.getBoundingClientRect();

                if (isScrollable(parent, "y")) {
                    if (elementRect.top < parentRect.top) {
                        parent.scrollTop -= parentRect.top - elementRect.top;
                    } else if (elementRect.bottom > parentRect.bottom) {
                        parent.scrollTop += elementRect.bottom - parentRect.bottom;
                    }
                }

                if (isScrollable(parent, "x")) {
                    if (elementRect.left < parentRect.left) {
                        parent.scrollLeft -= parentRect.left - elementRect.left;
                    } else if (elementRect.right > parentRect.right) {
                        parent.scrollLeft += elementRect.right - parentRect.right;
                    }
                }

                parent = parent.parentElement;
            }

            const rect = el.getBoundingClientRect();
            const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
            const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
            const verticalPadding = Math.min(80, Math.max(viewportHeight * 0.1, 16));
            const horizontalPadding = Math.min(80, Math.max(viewportWidth * 0.1, 16));

            if (rect.top < verticalPadding || rect.bottom > viewportHeight - verticalPadding) {
                const top = window.scrollY + rect.top - Math.max((viewportHeight - rect.height) / 2, verticalPadding);
                window.scrollTo({ top, behavior: "auto" });
            }

            if (rect.left < horizontalPadding || rect.right > viewportWidth - horizontalPadding) {
                const left = window.scrollX + rect.left - Math.max((viewportWidth - rect.width) / 2, horizontalPadding);
                window.scrollTo({ left, behavior: "auto" });
            }
        });

        if (!(await this._checkIfVisible(this.currentElement.locator))) {
            await this.currentElement.locator.scrollIntoViewIfNeeded();
        }
    }

    async _scrollContairnerUntilTargetVisible(
        container,
        target,
        { direction = "vertical", step = 400, maxTries = 50, delayMs = 50 }
    ) {
        if (await this._checkIfVisible(target)) return;

        await container.evaluate((el) => {
            el.scrollTop = 0;
            el.scrollLeft = 0;
        });

        let found = false;
        for (let i = 0; i < maxTries; i++) {
            if (await this._checkIfVisible(target)) {
                found = true;
                step = 50;
            }
            await container.evaluate(
                (el, { direction, step }) => {
                    if (direction === "vertical") {
                        el.scrollTop += step;
                    } else if (direction === "horizontal") {
                        el.scrollLeft += step;
                    } else {
                        throw new Error(`Invalid direction: ${direction}`);
                    }
                },
                { direction, step }
            );
            if (found) return;
            await this.page.waitForTimeout(delayMs);
        }
        await expect(target).toBeVisible();
    }

    _buttonActionsHandlers = [];
}
