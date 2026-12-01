/**
 * Regression cover for ordinary (non-debug) runs.
 *
 * Debug mode reworked every interaction method, the hint bar and `pause()`/`continue()`. Nothing
 * about an ordinary run may change as a result, so this exercises each touched method with
 * `debugMode` off and asserts it still acts on its own, with no panel and no gate.
 */

const assert = require("node:assert/strict");
const { test, before, after, beforeEach } = require("node:test");
const { chromium } = require("@playwright/test");

let QA;
let browser;
let page;

const PAGE_HTML = `
    <html><body>
        <label>Username <input name="username" /></label>
        <label>When <input type="datetime-local" name="when" /></label>
        <label>Month <input type="month" name="month" /></label>
        <label>Country
            <select name="country">
                <option value="">--</option>
                <option value="ua">Ukraine</option>
            </select>
        </label>
        <label>Agree <input type="checkbox" name="agree" /></label>
        <label>Search <input name="search" /></label>
        <button id="go">Submit</button>
        <div id="log"></div>
        <div id="handle" style="width:40px;height:40px;background:#ccc"></div>
        <script>
            document.getElementById("go").addEventListener("click", () => {
                document.getElementById("log").textContent = "clicked";
            });
            document.querySelector("input[name=search]").addEventListener("keydown", (e) => {
                if (e.key === "Enter") document.getElementById("log").textContent = "submitted";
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

function makeQa(options = {}) {
    return new QA(page, {
        timeout: 100,
        debugMode: false,
        withHighlight: false,
        withHint: false,
        consoleLoggerOptions: { warn: false, info: false, error: false, success: false, log: false },
        ...options,
    });
}

test("every gated method still performs its action without anyone answering anything", async () => {
    const qa = makeQa();

    await qa.get("input", "Username").fill("olha");
    assert.equal(await page.inputValue("input[name=username]"), "olha");

    await qa.get("button", "Submit").click();
    assert.equal(await page.textContent("#log"), "clicked");

    await qa.get("input", { name: "agree" }).check();
    assert.equal(await page.isChecked("input[name=agree]"), true);

    await qa.get("input", { name: "agree" }).check(false);
    assert.equal(await page.isChecked("input[name=agree]"), false);

    await qa.get("select", "Country").select("ua");
    assert.equal(await page.inputValue("select[name=country]"), "ua");

    await qa.get("input", { name: "when" }).setDateTime(2026, 3, 7, 14, 30);
    assert.equal(await page.inputValue("input[name=when]"), "2026-03-07T14:30");

    await qa.get("input", { name: "month" }).setMonth(2026, 8);
    assert.equal(await page.inputValue("input[name=month]"), "2026-08");

    await qa.get("input", { name: "search" }).fill("q");
    await qa.get("input", { name: "search" }).pressEnter();
    assert.equal(await page.textContent("#log"), "submitted");
});

test("drag still moves the element and keeps working in percentage mode", async () => {
    const qa = makeQa();
    // Only that the gesture runs end to end without throwing — the page has no drop target.
    await qa.get("div", { id: "handle" }).drag(10, 10);
    await qa.get("div", { id: "handle" }).drag(50, 50, true);
});

test("no debug panel is created in an ordinary run", async () => {
    const qa = makeQa();
    await qa.get("input", "Username").fill("olha");
    assert.equal(await page.locator("#qalight-debug-panel").count(), 0);
    assert.equal(qa.debugMode, false);
});

test("the hint bar is still used when withHint is on, and hidden between steps", async () => {
    const qa = makeQa({ withHint: true });
    await qa.get("input", "Username").fill("olha");
    // `_hideHint` runs at the end of the step, so the bar exists but is not displayed.
    const wrapper = page.locator("#qa-hint-popup-wrapper");
    assert.equal(await wrapper.count(), 1);
    assert.equal(await wrapper.evaluate((el) => el.style.display), "none");
});

test("nested pauses resolve in reverse order instead of orphaning the outer one", async () => {
    const qa = makeQa({ recordUserActionsOnPause: false });

    const settled = [];
    const outer = qa.pause("outer").then(() => settled.push("outer"));
    // Give the outer pause a chance to register before nesting inside it.
    await new Promise((resolve) => setImmediate(resolve));
    const inner = qa.pause("inner").then(() => settled.push("inner"));
    await new Promise((resolve) => setImmediate(resolve));

    qa.continue();
    await inner;
    assert.deepEqual(settled, ["inner"], "the innermost pause is released first");

    qa.continue();
    await outer;
    assert.deepEqual(settled, ["inner", "outer"], "the outer pause is still releasable");
});

test("continue() with nothing paused is a no-op", async () => {
    const qa = makeQa();
    assert.doesNotThrow(() => qa.continue());
});

test("a reporter is created for an ordinary run with testInfo", async () => {
    makeQa({ testInfo: { attach: async () => {}, title: "ordinary" } });
    assert.notEqual(QA.reporter, null);
    QA.reporter = null;
});
