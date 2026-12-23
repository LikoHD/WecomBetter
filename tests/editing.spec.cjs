const { test, expect } = require("@playwright/test");
const { build } = require("esbuild");
const path = require("node:path");

const repo = path.resolve(__dirname, "..");
let editingScript;

test.beforeAll(async () => {
  const result = await build({
    entryPoints: [path.join(repo, "src/editing.js")],
    bundle: true,
    format: "iife",
    globalName: "editingTest",
    write: false,
  });
  editingScript = result.outputFiles[0].text;
});

async function openCanvas(page) {
  await page.route("https://doc.weixin.qq.com/**", (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><body>
      <div class="surface"><div id="melo-hidden-editor" contenteditable="true"></div></div>
      <input id="melo-doc-title">
      <div id="wxdoc-quick-search"><input id="search-input"></div>
    </body>`,
  }));
  await page.goto("https://doc.weixin.qq.com/doc/input-regression");
  await page.addScriptTag({ content: editingScript });
}

test("IME keeps the editor busy until composition ends, without cancelling input", async ({ page }) => {
  await openCanvas(page);
  await page.evaluate(() => {
    window.idleCount = 0;
    window.watcher = editingTest.watchEditing({ onIdle: () => idleCount++ });
    document.getElementById("melo-hidden-editor").focus();
    document.activeElement.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  });
  // A pause while choosing Chinese characters is not the end of an edit transaction.
  await page.waitForTimeout(650);
  expect(await page.evaluate(() => watcher.isEditing())).toBe(true);
  expect(await page.evaluate(() => idleCount)).toBe(0);
  expect(await page.evaluate(() => {
    const event = new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertCompositionText", data: "测试", isComposing: true });
    return document.activeElement.dispatchEvent(event);
  })).toBe(true);
  await page.evaluate(() => document.activeElement.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "测试" })));
  await expect.poll(() => page.evaluate(() => watcher.isEditing())).toBe(false);
  expect(await page.evaluate(() => idleCount)).toBe(1);
});

test("search input and navigation do not suppress document updates; disposal removes listeners", async ({ page }) => {
  await openCanvas(page);
  await page.evaluate(() => {
    window.edits = 0;
    window.watcher = editingTest.watchEditing({ onEdit: () => edits++ });
  });
  await page.locator("#search-input").fill("标题");
  expect(await page.evaluate(() => watcher.isEditing())).toBe(false);
  await page.locator("#melo-hidden-editor").focus();
  await page.keyboard.press("ArrowRight");
  expect(await page.evaluate(() => watcher.isEditing())).toBe(false);
  await page.keyboard.press("Space");
  expect(await page.evaluate(() => watcher.isEditing())).toBe(true);
  await page.evaluate(() => { watcher.dispose(); window.edits = 0; });
  await page.keyboard.type("x");
  expect(await page.evaluate(() => edits)).toBe(0);
});

test("production MAIN defers scans and cancels automatic layout changes after editing starts", async ({ page }) => {
  await openCanvas(page);
  await page.evaluate(() => {
    window.switches = [];
    window.reads = 0;
    window.snapshots = 0;
    document.addEventListener("wecom-better:snapshot", () => snapshots++);
    window.pad = { editor: {
      _layoutTypeManager: {
        currentLayoutType: 2,
        switchTo(value) { switches.push(value); this.currentLayoutType = value; },
      },
      _state: { _dataEngine: { dataStream: { textPool: {
        size: () => 20,
        subText() { reads++; return "普通文档没有引用的正文"; },
      } } } },
    } };
    document.getElementById("melo-hidden-editor").focus();
  });
  await page.addScriptTag({ path: path.join(repo, "dist/page-bridge.iife.js") });
  expect(await page.evaluate(() => switches)).toEqual([8]);
  await page.evaluate(() => {
    document.activeElement.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    // The native editor can restore its saved layout after startup.
    pad.editor._layoutTypeManager.currentLayoutType = 2;
    reads = 0;
    snapshots = 0;
  });
  await page.waitForTimeout(1300);
  expect(await page.evaluate(() => ({ reads, snapshots, switches }))).toEqual({ reads: 0, snapshots: 0, switches: [8] });
  await page.evaluate(() => document.activeElement.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  await expect.poll(() => page.evaluate(() => snapshots)).toBeGreaterThan(0);
  expect(await page.evaluate(() => reads)).toBeGreaterThan(0);
  expect(await page.evaluate(() => switches)).toEqual([8]);
});

test("typing keeps the editor idle window separate from the plugin UI quiet window", async ({ page }) => {
  await openCanvas(page);
  await page.evaluate(() => {
    window.watcher = editingTest.watchEditing({});
    document.getElementById("melo-hidden-editor").focus();
  });
  expect(await page.evaluate(() => watcher.isFocused())).toBe(true);
  expect(await page.evaluate(() => Number.isFinite(watcher.idleFor()))).toBe(false);
  expect(await page.evaluate(() => watcher.hasEdited())).toBe(false);

  await page.keyboard.type("### ");
  const during = await page.evaluate(() => ({ editing: watcher.isEditing(), edited: watcher.hasEdited(), idle: watcher.idleFor() }));
  expect(during).toMatchObject({ editing: true, edited: true });
  expect(during.idle).toBeLessThan(500);

  await page.waitForTimeout(700);
  expect(await page.evaluate(() => watcher.isEditing())).toBe(false);
  // The editor is committed, but the plugin must still wait before touching the document.
  expect(await page.evaluate(() => watcher.idleFor())).toBeLessThan(1500);
  expect(await page.evaluate(() => watcher.idleFor())).toBeGreaterThan(500);

  await page.locator("#search-input").focus();
  expect(await page.evaluate(() => watcher.isFocused())).toBe(false);
});

test("production MAIN re-fires a merged markdown burst as its own space notification", async ({ page }) => {
  await openCanvas(page);
  await page.evaluate(() => {
    window.mdData = [];
    window.converted = false;
    window.poolText = "";
    class EditorNotification {
      constructor(type, data) { this.type = type; this.data = data; }
    }
    window.EditorNotification = EditorNotification;
    const listeners = {};
    window.pad = { editor: {
      _state: {
        selection: { gcpRange: { gcpBegin: 0, len: 0 } },
        getTextStream: () => ({ textPool: { subText: (start, len) => poolText.slice(start, start + len) } }),
      },
      on(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
      fire(notification) { (listeners[notification.type] || []).forEach((fn) => fn(notification)); },
    } };
    pad.editor.on("on_input", (notification) => {
      mdData.push(notification.data);
      // 模拟 MarkdownHandler：只有独立空格那一拍才会解析，解析后段落里不再有标记。
      if (notification.data === " ") {
        converted = true;
        poolText = "";
      }
    });
    document.getElementById("melo-hidden-editor").focus();
  });
  await page.addScriptTag({ path: path.join(repo, "dist/page-bridge.iife.js") });
  await page.waitForTimeout(100);

  async function fire(payload, model) {
    await page.evaluate(({ payload, model }) => {
      mdData.length = 0;
      poolText = model;
      pad.editor._state.selection.gcpRange = { gcpBegin: model.length, len: 0 };
      pad.editor.fire(new EditorNotification("on_input", payload));
    }, { payload, model });
    return page.evaluate(() => mdData);
  }

  expect(await fire("### ", "### ")).toEqual(["### ", " "]);
  expect(await page.evaluate(() => converted)).toBe(true);
  expect(await fire("- ", "- ")).toEqual(["- ", " "]);

  // 中文输入法下空格可能是全角（U+3000）；同样补发半角空格让解析器接手。
  expect(await fire("###　", "###　")).toEqual(["###　", " "]);
  // 标记已经先落地，全角空格单独一拍时也要能补发。
  expect(await fire("　", "###　")).toEqual(["　", " "]);

  expect(await fire(" ", "text ")).toEqual([" "]);
  expect(await fire("hello ", "hello ")).toEqual(["hello "]);
  expect(await fire("###", "###")).toEqual(["###"]);
  // 普通正文里的全角空格不能被误判成 Markdown。
  expect(await fire("　", "测试　")).toEqual(["　"]);
});

test("production MAIN verifies the paragraph and retries a swallowed markdown conversion", async ({ page }) => {
  await openCanvas(page);
  await page.evaluate(() => {
    window.mdData = [];
    window.converted = false;
    window.poolText = "";
    class EditorNotification {
      constructor(type, data) { this.type = type; this.data = data; }
    }
    window.EditorNotification = EditorNotification;
    const listeners = {};
    window.pad = { editor: {
      _state: {
        selection: { gcpRange: { gcpBegin: 0, len: 0 } },
        getTextStream: () => ({ textPool: { subText: (start, len) => poolText.slice(start, start + len) } }),
      },
      on(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
      fire(notification) { (listeners[notification.type] || []).forEach((fn) => fn(notification)); },
    } };
    pad.editor.on("on_input", (notification) => {
      mdData.push(notification.data);
      if (notification.data === " ") { converted = true; poolText = ""; }
    });
    document.getElementById("melo-hidden-editor").focus();
  });
  await page.addScriptTag({ path: path.join(repo, "dist/page-bridge.iife.js") });
  await page.waitForTimeout(100);

  // 这一拍不是合并 payload，但模型里的段落仍是未转换的六级标题标记。
  await page.evaluate(() => {
    mdData.length = 0;
    poolText = "###### ";
    pad.editor._state.selection.gcpRange = { gcpBegin: 7, len: 0 };
    pad.editor.fire(new EditorNotification("on_input", "x "));
  });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => mdData)).toEqual(["x ", " "]);
  expect(await page.evaluate(() => converted)).toBe(true);

  // 六级标题的合并 payload 也直接补发。
  await page.evaluate(() => {
    mdData.length = 0;
    converted = false;
    poolText = "###### ";
    pad.editor._state.selection.gcpRange = { gcpBegin: 7, len: 0 };
    pad.editor.fire(new EditorNotification("on_input", "###### "));
  });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => mdData)).toEqual(["###### ", " "]);
});

test("production MAIN clamps an unsupported heading level to heading 3", async ({ page }) => {
  await openCanvas(page);
  await page.evaluate(() => {
    window.mdData = [];
    window.poolText = "###### ";
    window.paraStyle = "body";
    class EditorNotification {
      constructor(type, data) { this.type = type; this.data = data; }
    }
    window.EditorNotification = EditorNotification;
    const listeners = {};
    window.pad = { editor: {
      _state: {
        selection: { gcpRange: { gcpBegin: 7, len: 0 } },
        getTextStream: () => ({
          textPool: { subText: (start, len) => poolText.slice(start, start + len) },
          createParagraphIterator: () => ({ getCloneProperty: () => ({ pStyle: { val: paraStyle } }) }),
        }),
      },
      service: {
        getSelection: () => ({
          getParaRange: () => ({ begin: () => 0, length: () => Math.max(1, poolText.length) }),
          setStyleForRangeAsParagraph: (value) => { paraStyle = value; },
          setStyle: (value) => { paraStyle = value; },
        }),
        getDocument: () => ({ getRange: () => ({ setStyle: (value) => { paraStyle = value; } }) }),
      },
      on(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
      fire(notification) { (listeners[notification.type] || []).forEach((fn) => fn(notification)); },
    } };
    // 模拟编辑器：标记被删掉，但 heading 4~6 样式不存在，段落样式没变。
    pad.editor.on("on_input", (notification) => {
      mdData.push(notification.data);
      if (notification.data === " " && poolText.includes("######")) poolText = "标题";
    });
    document.getElementById("melo-hidden-editor").focus();
  });
  await page.addScriptTag({ path: path.join(repo, "dist/page-bridge.iife.js") });
  await page.waitForTimeout(100);
  await page.evaluate(() => pad.editor.fire(new EditorNotification("on_input", "###### ")));
  await page.waitForTimeout(400);
  expect(await page.evaluate(() => paraStyle)).toBe("heading 3");
  expect(await page.evaluate(() => poolText)).toBe("标题");
});

test("production MAIN holds markdown retries until IME composition ends", async ({ page }) => {
  await openCanvas(page);
  await page.evaluate(() => {
    window.mdData = [];
    window.converted = false;
    window.poolText = "";
    class EditorNotification {
      constructor(type, data) { this.type = type; this.data = data; }
    }
    window.EditorNotification = EditorNotification;
    const listeners = {};
    window.pad = { editor: {
      _state: {
        selection: { gcpRange: { gcpBegin: 0, len: 0 } },
        getTextStream: () => ({ textPool: { subText: (start, len) => poolText.slice(start, start + len) } }),
      },
      on(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
      fire(notification) { (listeners[notification.type] || []).forEach((fn) => fn(notification)); },
    } };
    pad.editor.on("on_input", (notification) => {
      mdData.push(notification.data);
      if (notification.data === " ") { converted = true; poolText = ""; }
    });
    document.getElementById("melo-hidden-editor").focus();
  });
  await page.addScriptTag({ path: path.join(repo, "dist/page-bridge.iife.js") });
  await page.waitForTimeout(100);

  const result = await page.evaluate(async () => {
    const hidden = document.getElementById("melo-hidden-editor");
    mdData.length = 0;
    converted = false;
    poolText = "### ";
    pad.editor._state.selection.gcpRange = { gcpBegin: 4, len: 0 };
    hidden.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    pad.editor.fire(new EditorNotification("on_input", "### "));
    await new Promise((resolve) => setTimeout(resolve, 350));
    const during = mdData.slice();
    hidden.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "测试" }));
    await new Promise((resolve) => setTimeout(resolve, 350));
    return { during, after: mdData.slice(), converted };
  });

  // 合成中绝不能给编辑器补 on_input，否则企微会把标题临时渲染成正文。
  expect(result.during).toEqual(["### "]);
  expect(result.after).toContain(" ");
  expect(result.converted).toBe(true);
});

test("production MAIN converts a markdown heading merged into one payload", async ({ page }) => {
  await openCanvas(page);
  await page.evaluate(() => {
    window.mdData = [];
    window.model = "### abc";
    window.style = "body";
    window.caret = 7;
    class EditorNotification {
      constructor(type, data) { this.type = type; this.data = data; }
    }
    class GCPRange {
      constructor(begin, len) { this.gcpBegin = begin; this.len = len; }
    }
    window.EditorNotification = EditorNotification;
    window.GCPRange = GCPRange;
    const listeners = {};
    window.pad = { editor: {
      _state: {
        selection: { gcpRange: new GCPRange(7, 0) },
        moveTo(pos, len) {
          caret = pos;
          pad.editor._state.selection.gcpRange = new GCPRange(pos, len || 0);
        },
        getTextStream: () => ({
          textPool: { subText: (start, len) => model.slice(start, start + len) },
          createParagraphIterator: () => ({ getCloneProperty: () => ({ pStyle: { val: style } }) }),
        }),
      },
      service: {
        getSelection: () => ({
          getParaRange: () => ({ begin: () => 0, length: () => model.length + 1 }),
          delete: (range) => {
            model = model.slice(0, range.gcpBegin) + model.slice(range.gcpBegin + range.len);
            caret = range.gcpBegin;
            pad.editor._state.selection.gcpRange = new GCPRange(range.gcpBegin, 0);
          },
        }),
        getDocument: () => ({ getRange: () => ({ setStyle: (value) => { style = value; } }) }),
      },
      on(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
      fire(notification) { (listeners[notification.type] || []).forEach((fn) => fn(notification)); },
    } };
    pad.editor.on("on_input", (notification) => mdData.push(notification.data));
    document.getElementById("melo-hidden-editor").focus();
  });
  await page.addScriptTag({ path: path.join(repo, "dist/page-bridge.iife.js") });
  await page.waitForTimeout(100);

  await page.evaluate(() => pad.editor.fire(new EditorNotification("on_input", "### abc")));
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => ({ model, style, caret, mdData }))).toEqual({
    model: "abc",
    style: "heading 3",
    caret: 3,
    mdData: ["### abc"],
  });
});

test("typing in the document title also holds plugin work", async ({ page }) => {
  await openCanvas(page);
  await page.evaluate(() => { window.watcher = editingTest.watchEditing({}); });
  expect(await page.evaluate(() => watcher.hasEdited())).toBe(false);

  await page.locator("#melo-doc-title").focus();
  await page.keyboard.type("标 题 ");
  const during = await page.evaluate(() => ({
    editing: watcher.isEditing(),
    edited: watcher.hasEdited(),
    focused: watcher.isFocused(),
  }));
  expect(during).toEqual({ editing: true, edited: true, focused: true });

  await page.waitForTimeout(700);
  expect(await page.evaluate(() => watcher.isEditing())).toBe(false);
  expect(await page.evaluate(() => watcher.idleFor())).toBeLessThan(1500);
});

test("production MAIN waits for the quiet window and never switches layout while typing", async ({ page }) => {
  await openCanvas(page);
  await page.evaluate(() => {
    window.switches = [];
    window.snapshots = 0;
    document.addEventListener("wecom-better:snapshot", () => snapshots++);
    window.pad = { editor: {
      _layoutTypeManager: {
        currentLayoutType: 2,
        switchTo(value) { switches.push(value); this.currentLayoutType = value; },
      },
      _state: { _dataEngine: { dataStream: { textPool: {
        size: () => 20,
        subText() { return "普通文档没有引用的正文"; },
      } } } },
    } };
    document.getElementById("melo-hidden-editor").focus();
  });
  await page.addScriptTag({ path: path.join(repo, "dist/page-bridge.iife.js") });
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    // 编辑器稍后把用户的旧偏好恢复成连页，模拟真实启动过程。
    pad.editor._layoutTypeManager.currentLayoutType = 2;
    switches.length = 0;
    snapshots = 0;
  });

  await page.keyboard.type("### ", { delay: 40 });
  await page.waitForTimeout(800);
  expect(await page.evaluate(() => snapshots)).toBe(0);
  expect(await page.evaluate(() => switches)).toEqual([]);

  await expect.poll(() => page.evaluate(() => snapshots), { timeout: 4000 }).toBeGreaterThan(0);
  expect(await page.evaluate(() => switches)).toEqual([]);
});

test("production MAIN clears a stale list property cache and reflows the list paragraph", async ({ page }) => {
  await openCanvas(page);
  await page.evaluate(() => {
    class GCPRange { constructor(begin, len) { this.gcpBegin = begin; this.len = len; } }
    window.modelText = "实验\r";
    window.cleared = [];
    window.reflows = [];
    window.cache = [{ pStyle: { val: "body" } }]; // 缓存成了普通 ParagraphProperty，没有 ListInfo 字段
    const listInfo = { actualText: "●", listId: "list-1", listFmt: 24 };
    const pm = {
      getKeys(key) { return key === 2 ? cache.slice() : null; },
      clearKeysInRange(range) { cleared.push({ begin: range.gcpBegin, len: range.len }); cache = null; },
    };
    const para = { begin: () => 0, end: () => 3, length: () => 3 };
    window.pad = { editor: {
      fire() {},
      forceReflow(range) { reflows.push({ begin: range.gcpBegin, len: range.len }); cache = [listInfo]; },
      layoutController: { isFullLayoutFinished: true, env: { propertyManager: pm } },
      _state: {
        selection: { gcpRange: new GCPRange(2, 0) },
        getTextStream: () => ({
          textPool: { size: () => modelText.length, subText: (start, len) => modelText.slice(start, start + len) },
          createParagraphIterator: () => ({ getCloneProperty: () => ({ pStyle: { val: "body" }, numPr: { numId: { val: "list-1" }, ilvl: { val: 0 } } }) }),
        }),
      },
      service: {
        getSelection: () => ({ getParaRange: () => para }),
      },
    } };
    document.getElementById("melo-hidden-editor").focus();
  });
  await page.addScriptTag({ path: path.join(repo, "dist/page-bridge.iife.js") });
  await page.waitForTimeout(150);
  await page.evaluate(() => document.getElementById("melo-hidden-editor").dispatchEvent(new InputEvent("input", { bubbles: true, data: " " })));
  await expect.poll(() => page.evaluate(() => ({ cleared: cleared.length, reflows: reflows.length })), { timeout: 2500 }).toEqual({ cleared: 1, reflows: 1 });
  expect(await page.evaluate(() => ({ cleared, reflows }))).toEqual({
    cleared: [{ begin: 0, len: 3 }],
    reflows: [{ begin: 0, len: 3 }],
  });
});
