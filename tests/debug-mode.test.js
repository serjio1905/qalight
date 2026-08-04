/**
 * Debug mode integration tests.
 *
 * Debug mode waits for a human, so these tests supply one: the scripted interaction is started but
 * not awaited, a robot waits for the panel to ask a question and answers it, and only then is the
 * interaction awaited. That is the only way to exercise the gate — the run genuinely blocks until an
 * answer arrives.
 */

const assert = require("node:assert/strict");
const { test, before, after, beforeEach } = require("node:test");
const { chromium } = require("@playwright/test");

const PANEL = "#qalight-debug-panel";
const ACTION = (id) => `${PANEL} button.qld-act[data-qld-id="${id}"]:not([disabled])`;

let QA;
let browser;
let page;

const PAGE_HTML = `
    <html><body>
        <label>Username <input name="username" /></label>
        <label>Country
            <select name="country">
                <option value="">--</option>
                <option value="ua">Ukraine</option>
            </select>
        </label>
        <label>Agree <input type="checkbox" name="agree" /></label>
        <button id="go">Submit</button>
        <div id="log"></div>
        <script>
            document.getElementById("go").addEventListener("click", () => {
                document.getElementById("log").textContent = "clicked";
            });
        </script>
    </body></html>
`;

before(async () => {
    ({ QA } = await import("../src/qa.js"));
    browser = await chromium.launch();
});

after(async () => {
    if (browser) await browser.close();
});

beforeEach(async () => {
    if (page) await page.close();
    page = await browser.newPage();
    await page.setContent(PAGE_HTML);
});

/**
 * Builds a QA instance in debug mode. `testInfo` is null, so nothing is reported and the headless
 * guard only warns.
 */
function makeQa(options = {}) {
    return new QA(page, {
        timeout: 100,
        debugMode: true,
        withHighlight: false,
        consoleLoggerOptions: { warn: false, info: false, error: false, success: false, log: false },
        ...options,
    });
}

/** Waits for the panel to offer `id` and clicks it. */
async function answer(id, { timeout = 10000 } = {}) {
    await page.waitForSelector(ACTION(id), { timeout });
    await page.click(ACTION(id));
}

/**
 * Waits for the panel to be asking something *live*, then returns its text. Answering disables the
 * buttons in place, so waiting for any `.qld-act` would match the answered question and read its
 * now-stale text; only an enabled button means a fresh question has been rendered.
 */
async function questionText({ timeout = 10000 } = {}) {
    await page.waitForSelector(`${PANEL} button.qld-act:not([disabled])`, { timeout });
    return await page.textContent(`${PANEL} .qld-text`);
}

test("the panel announces the step in words and does nothing until answered", async () => {
    const qa = makeQa();
    const pending = qa.get("input", "Username").fill("olha");

    const text = await questionText();
    assert.match(text, /Filling "olha" in/);
    // Still not filled: the gate is holding the run.
    assert.equal(await page.inputValue("input[name=username]"), "");

    await answer("do");
    await pending;
    assert.equal(await page.inputValue("input[name=username]"), "olha");
});

test('"Do it" runs the step; the Alt+Enter chord does the same', async () => {
    const qa = makeQa();
    const pending = qa.get("input", "Username").fill("via-chord");
    await questionText();
    await page.keyboard.press("Alt+Enter");
    await pending;
    assert.equal(await page.inputValue("input[name=username]"), "via-chord");
});

test('"Skip" and "I did it myself" both leave the scripted action unperformed', async () => {
    const qa = makeQa();

    const skipped = qa.get("input", "Username").fill("skipped");
    await questionText();
    await answer("skip");
    await skipped;
    assert.equal(await page.inputValue("input[name=username]"), "");

    const manual = qa.get("input", "Username").fill("manual");
    await questionText();
    await answer("manual");
    await manual;
    assert.equal(await page.inputValue("input[name=username]"), "");
});

test("the Alt+S chord skips", async () => {
    const qa = makeQa();
    const pending = qa.get("input", "Username").fill("nope");
    await questionText();
    await page.keyboard.press("Alt+s");
    await pending;
    assert.equal(await page.inputValue("input[name=username]"), "");
});

test("gates click, check and select as well as fill", async () => {
    const qa = makeQa();

    const clicking = qa.get("button", "Submit").click();
    assert.match(await questionText(), /Clicking on/);
    await answer("do");
    await clicking;
    assert.equal(await page.textContent("#log"), "clicked");

    const checking = qa.get("input", { name: "agree" }).check();
    assert.match(await questionText(), /Checking/);
    await answer("do");
    await checking;
    assert.equal(await page.isChecked("input[name=agree]"), true);

    const selecting = qa.get("select", "Country").select("ua");
    assert.match(await questionText(), /Selecting in/);
    await answer("do");
    await selecting;
    assert.equal(await page.inputValue("select[name=country]"), "ua");
});

test("Retry looks for the element again after the page is fixed by hand", async () => {
    const qa = makeQa();
    await page.setContent(`<html><body><div id="host"></div></body></html>`);

    const pending = qa.get("input", "Late").fill("found-later");

    assert.match(await questionText({ timeout: 20000 }), /Could not find/);

    // Stand in for the human fixing the page — the whole point of Retry.
    await page.evaluate(() => {
        document.getElementById("host").innerHTML = `<label>Late <input name="late" /></label>`;
    });
    await answer("retry");

    await answer("do", { timeout: 20000 });
    await pending;
    assert.equal(await page.inputValue("input[name=late]"), "found-later");
});

test("a step whose element could not be found can be skipped without failing the run", async () => {
    const qa = makeQa();
    await page.setContent(`<html><body><p>nothing here</p></body></html>`);

    const pending = qa.get("input", "Missing").fill("x");
    assert.match(await questionText({ timeout: 20000 }), /Could not find/);
    await answer("skip");
    await pending; // resolves rather than throwing
});

test("a target replaced while the human was thinking is reported, not acted on blindly", async () => {
    const qa = makeQa();
    const pending = qa.get("input", "Username").fill("careful");

    await questionText();
    // Replace the resolved input with a fresh, identical-looking node: the description still matches,
    // but it is a different DOM element than the one that was highlighted.
    await page.evaluate(() => {
        const old = document.querySelector("input[name=username]");
        const fresh = document.createElement("input");
        fresh.setAttribute("name", "username");
        old.replaceWith(fresh);
    });

    await answer("do");

    const warning = await questionText();
    assert.match(warning, /DIFFERENT element/);
    assert.equal(await page.inputValue("input[name=username]"), "");

    // Confirming acts on the new element.
    await answer("do");
    await pending;
    assert.equal(await page.inputValue("input[name=username]"), "careful");
});

test('"Run to end" hands control back and removes the panel', async () => {
    const qa = makeQa();

    const first = qa.get("input", "Username").fill("first");
    await questionText();
    await answer("runToEnd");
    await first;
    assert.equal(await page.inputValue("input[name=username]"), "first");

    assert.equal(qa.debugMode, false);
    assert.equal(await page.locator(PANEL).count(), 0);

    // No gate any more: this completes on its own with nobody answering anything.
    await qa.get("input", "Username").fill("automatic");
    assert.equal(await page.inputValue("input[name=username]"), "automatic");
});

test("debug mode produces no reporter, and setReporter cannot switch one back on", async () => {
    makeQa();
    assert.equal(QA.reporter, null);
    QA.setReporter(page, { attach: async () => {}, title: "t" });
    assert.equal(QA.reporter, null);
});

test("a failure after Do it pauses without orphaning the gate", async () => {
    // safeMode turns the failure into a pause() while the gate's own promise is still unresolved.
    // With a single shared resolver this would deadlock; the pause stack is what makes it work.
    const qa = makeQa({ safeMode: true });

    const pending = qa.get("button", "Submit").click();
    await questionText();

    // Detach the button after it resolved, so the click itself fails.
    await page.evaluate(() => document.getElementById("go").remove());
    await answer("do");

    // Re-resolution cannot find it any more, so the run asks again instead of hanging.
    assert.match(await questionText({ timeout: 20000 }), /gone now|Could not find/);
    await answer("skip");
    await pending;
});

test("non-gated steps still report their hints into the same panel", async () => {
    const qa = makeQa();
    await qa.waitFor(50, "Waiting for the grid to settle");
    assert.match(await page.textContent(`${PANEL} .qld-text`), /Waiting for the grid to settle/);
});
