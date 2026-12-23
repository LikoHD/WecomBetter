/**
 * MAIN world 源码（构建成 IIFE）。
 * 采集页面对象并派发快照，不画 UI，不碰 chrome.*。
 */
import { watchEditing, UI_IDLE_MS } from "./editing.js";
import {
  CREATE_PLUS_ID,
  DOC_META_ROOT_ID,
  FOOTER_ROOT_ID,
  FOOTER_SPACE_ID,
  HELLO_EVENT,
  MSG_SOURCE,
  POLL_MS,
  REFS_ROOT_ID,
  SEARCH_PANEL_ID,
  SEARCH_SETTINGS_ID,
  INSERT_DOC_EVENT,
  MENTION_EVENT,
  PICK_MENTION_EVENT,
  MENTION_ROOT_ID,
  SEARCH_ROOT_ID,
  SILENT_PANEL_CLASS,
  SNAPSHOT_EVENT,
  WANDER_ROOT_ID,
  MENTION_FEATURE_EVENT,
  WEB_LAYOUT_EVENT,
  WEB_LAYOUT_TYPE,
  asUserList,
  cleanText,
  findVisibleCollabButton,
  isOwnDoc,
  isDocDetailPage,
  nativeMentionPanel,
  parseDocPath,
  parseDocUrl,
  parseLabel,
  usersFrom,
} from "./shared.js";

let primed = false;
let tickTimer = 0;
let snapshotTimer = 0;
let pendingSnapshot = null;
let hooked = false;
let hookedEditor = false;
let webLayoutEnabled = true;
let webLayoutDocId = "";
let webLayoutUntil = 0;
let webLayoutEditedDocId = "";
let webLayoutAttemptAt = 0;
let listRepairCaret = -1;

const editing = watchEditing({
  onIdle() {
    repairListMarker();
    schedulePublish();
  },
  onEdit(event) {
    // 编辑器对象可能被重建（例如切版式）；每次按键先确认 Markdown 兜底钩子还挂着。
    hookMarkdownGuard();
    const editor = window.pad?.editor || window.xEditor;
    const pos = Number(editor?._state?.selection?.gcpRange?.gcpBegin);
    if (Number.isFinite(pos) && pos >= 0) listRepairCaret = pos;
    const path = parseDocPath(location.pathname);
    if (path?.kind !== "doc") return;
    webLayoutEditedDocId = path.id;
    webLayoutUntil = 0;
  },
});

const WEB_LAYOUT_WINDOW_MS = 8000;
const WEB_LAYOUT_SETTLE_MS = 2000;

function usersOrNull(value) {
  const mapped = usersFrom(value);
  return mapped.length ? mapped : null;
}

function collabService() {
  return window.__CollabPc?.collabService;
}

function collabProps() {
  return window.discussionExt?.launcher?.props;
}

function collectFromRuntime() {
  const service = collabService();
  if (service) {
    const fromService =
      typeof service.getViewingUsers === "function"
        ? service.getViewingUsers()
        : service.viewingUsers;
    const mapped = usersOrNull(fromService);
    if (mapped) return mapped;
  }

  const fromProps = usersOrNull(collabProps()?.viewingUsers);
  if (fromProps) return fromProps;
  return usersOrNull(window.discussionExtVeryFastViewingUsers);
}

function collectFromDom() {
  const list = document.querySelector(".collab-list");
  if (!list) return null;

  const viewers = [];
  let inViewing = false;
  for (const child of list.children) {
    if (child.classList.contains("collab-viewer-count")) {
      inViewing = /^\s*正在查看/.test(child.textContent || "");
      continue;
    }
    if (!inViewing || !child.classList.contains("collab-item")) continue;

    const label = child.querySelector(".name")?.textContent || child.textContent || "";
    const parsed = parseLabel(label.split("\n")[0]);
    if (!parsed.id) continue;
    viewers.push({
      id: parsed.id,
      name: parsed.name,
      avatar: child.querySelector("img.collab-icon")?.getAttribute("src") || "",
    });
  }
  return viewers;
}

function collectViewers() {
  return collectFromRuntime() || collectFromDom();
}

function cssCollabCount() {
  const header = document.querySelector("#headerbar-member");
  if (!header) return 0;
  const raw = getComputedStyle(header).getPropertyValue("--headerbarcollabcount");
  return Number(String(raw || "").replace(/['"]/g, "").trim()) || 0;
}

function titleCollabCount() {
  const title = document.querySelector(".member-header-title-inner");
  const matched = title && title.textContent.match(/(\d+)\s*$/);
  return matched ? Number(matched[1]) || 0 : 0;
}

function collectTotalCount(viewingCount) {
  const service = collabService();
  let total = 0;
  if (service) {
    if (typeof service.getCollabCount === "function") {
      total = Number(service.getCollabCount()) || 0;
    } else {
      total = Number(service.collabCount) || 0;
    }
  }

  const props = collabProps();
  if (!total && props) {
    total = Number(props.collabUserCount) || asUserList(props.collabUsers).length || 0;
  }
  if (!total) total = cssCollabCount();
  if (!total) total = titleCollabCount();
  return Math.max(total, viewingCount);
}

function hookRuntimeUpdates() {
  if (hooked) return;
  const service = collabService();
  if (!service || typeof service.addUpdateListener !== "function") return;
  hooked = true;
  service.addUpdateListener(schedulePublish);
}

function listenTarget(target, names, handler) {
  if (!target) return;
  names.forEach(function (name) {
    try {
      if (typeof target.on === "function") target.on(name, handler);
      else if (typeof target.addEventListener === "function") target.addEventListener(name, handler);
      else if (typeof target.addListener === "function") target.addListener(name, handler);
      else if (typeof target.addUpdateListener === "function") target.addUpdateListener(handler);
    } catch {
      /* 企微编辑器事件名不统一，试不到就跳过 */
    }
  });
}

function hookEditorUpdates() {
  if (hookedEditor) return;
  const editor = window.pad?.editor;
  const xEditor = window.xEditor;
  if (!editor && !xEditor) return;
  hookedEditor = true;
  listenTarget(editor, ["change", "contentchange", "edit"], schedulePublish);
  listenTarget(editor?.layoutController, ["layout", "update", "change"], schedulePublish);
  listenTarget(editor?._layoutTypeManager, ["change", "layout", "update"], schedulePublish);
  listenTarget(xEditor, ["change", "dataChange", "transaction"], schedulePublish);
  listenTarget(xEditor?.dataCore, ["update", "change", "transaction"], schedulePublish);
}

// 桌面端隐藏输入框会把「###」/「-」和紧随的空格合并成一次 on_input（编辑器自己的
// 0ms flush 被上一拍输入/渲染拖住时就会发生）。MarkdownHandler 只认以空格开头的那一拍，
// 合并后的 "### " 会被静默跳过，而且不会补转。文档已经收下这整段文字，模型里的段落
// 前缀是对的；这里只补发一次纯空格 on_input，让编辑器自己的解析器重新跑一遍。
// 中文输入法下空格还可能是全角（U+3000）或不断行空格：它们同样不以 " " 开头，
// 但段末字符仍是空格，解析器排除段末字符后照样能匹配，所以一并补发。
const MD_TOKEN_RE = /^[\s\u0000-\u001f]*(#{1,6}|[-*+]|```|---|\*\*\*)$/;
const MD_SPACE_CHARS = new Set([" ", "\u00a0", "\u3000"]);
const MD_PARAGRAPH_RE = /^[\s\u0000-\u001f]*(#{1,6}|[-*+]|```|---|\*\*\*)[\s\u00a0\u3000]$/;
// 这一拍之后段落里仍然是“标记 + 空格” = 编辑器没有转换（可能这一拍被合并/吞掉了）。
const MD_UNCONVERTED_RE = MD_PARAGRAPH_RE;
let mdGuardBootTries = 0;
let mdRetryLine = "";
let mdRetryCount = 0;
let mdVerifyTimer = 0;
// 输入法合成期间只排队，等 compositionend 之后再补发。
// 合成中给编辑器补 on_input 或改段落样式，会让企微把正在输入的标题临时
// 按正文渲染，合成结束才恢复——也就是「打拼音时标题样式跳回正文」。
let mdAfterComposition = [];
let mdAfterCompositionTimer = 0;

function flushAfterComposition() {
  // 换候选停留很久时，兜底定时器不能把任务提前放出去；
  // 只要输入法还在合成，就继续等 compositionend。
  if (editing.isComposing()) {
    window.clearTimeout(mdAfterCompositionTimer);
    mdAfterCompositionTimer = window.setTimeout(flushAfterComposition, 1000);
    return;
  }
  document.removeEventListener("compositionend", flushAfterComposition, true);
  window.clearTimeout(mdAfterCompositionTimer);
  mdAfterCompositionTimer = 0;
  const tasks = mdAfterComposition;
  mdAfterComposition = [];
  tasks.forEach(function (task) {
    try {
      task();
    } catch {
      /* 编辑器重建等异常：放弃这一轮兜底 */
    }
  });
}

function afterComposition(task) {
  if (!mdAfterCompositionTimer) {
    document.addEventListener("compositionend", flushAfterComposition, true);
    // 合成被 focusout/取消打断时不要让任务永远挂着。
    mdAfterCompositionTimer = window.setTimeout(flushAfterComposition, 4000);
  }
  mdAfterComposition.push(task);
}

// 只在“模型里的当前段落确实是一个 Markdown 标记 + 空格”时才补发。
// 这样普通全角空格/连续空格不会被误判成 Markdown，也不会给编辑器多送 on_input。
function markdownParagraphLine(editor) {
  try {
    const state = editor?._state;
    const range = state?.selection?.gcpRange;
    const pool = state?.getTextStream?.()?.textPool;
    if (!range || Number(range.len) !== 0 || !pool || typeof pool.subText !== "function") return null;
    const end = Number(range.gcpBegin);
    if (!Number.isFinite(end) || end <= 0) return null;
    const from = Math.max(0, end - 64);
    const text = String(pool.subText(from, end - from) || "");
    return text.split(/[\u0000-\u001f]/).pop() || "";
  } catch {
    return null;
  }
}

// 4~6 级标题：编辑器会删掉标记，但企微文档的样式表可能没有 heading 4~6，
// 结果是标记没了、段落还是正文。这里检测到“标记已删 + 样式没变”就降级成三级标题。
const MD_HEADING_CLAMP_RE = /^[\s\u0000-\u001f]*#{4,6}[\s\u00a0\u3000]$/;
const MD_HEADING_ANY_RE = /^[\s\u0000-\u001f]*#{1,6}/;

function paragraphInfo(editor) {
  try {
    const state = editor?._state;
    const svc = editor?.service;
    const range = state?.selection?.gcpRange;
    if (!range || !svc?.getSelection || !state?.getTextStream) return null;
    const para = svc.getSelection().getParaRange(Number(range.gcpBegin));
    if (!para) return null;
    const pool = state.getTextStream()?.textPool;
    const text = pool && typeof pool.subText === "function"
      ? String(pool.subText(para.begin(), Math.max(0, para.length())) || "")
      : "";
    let style = null;
    try {
      const it = state.getTextStream().createParagraphIterator(para);
      const prop = it && it.getCloneProperty && it.getCloneProperty();
      style = prop?.pStyle?.val ?? null;
    } catch {
      /* 拿不到段落样式就放弃降级 */
    }
    return { begin: para.begin(), len: para.length(), text, style };
  } catch {
    return null;
  }
}

function applyParagraphStyle(editor, styleId) {
  const svc = editor?.service;
  const selSvc = svc?.getSelection?.();
  const caret = editor?._state?.selection?.gcpRange;
  if (!selSvc || !caret) return false;
  try {
    const para = selSvc.getParaRange(Number(caret.gcpBegin));
    if (!para) return false;
    const range = svc.getDocument().getRange(para.begin(), Math.max(1, para.length() - 1));
    range.setStyle(styleId);
    return true;
  } catch {
    try {
      selSvc.setStyleForRangeAsParagraph?.(styleId);
      return true;
    } catch {
      return false;
    }
  }
}

function verifyHeadingClamp(editor, clamp, attempt) {
  if (!clamp || attempt > 4) return;
  if (editing.isComposing()) {
    // 合成中改段落样式就是标题样式跳动的直接来源，等合成结束再降级。
    if (!clamp.queued) {
      clamp.queued = true;
      afterComposition(function () {
        clamp.queued = false;
        verifyHeadingClamp(editor, clamp, attempt);
      });
    }
    return;
  }
  const info = paragraphInfo(editor);
  if (!info) return;
  if (MD_HEADING_ANY_RE.test(info.text)) {
    // 标记还在：等编辑器自己的转换或我们的补发跑完
    window.setTimeout(function () {
      verifyHeadingClamp(editor, clamp, attempt + 1);
    }, 120);
    return;
  }
  if (info.style !== clamp.style) return; // 标题样式已经应用成功
  applyParagraphStyle(editor, "heading 3");
  const after = paragraphInfo(editor);
  if (after && after.style === clamp.style) {
    try {
      editor.service.getSelection().setStyle("heading 3");
    } catch {
      /* 样式表不支持时保持原样 */
    }
  }
}

function makeSpaceNotification() {
  // 不要用编辑器 Notification 的构造函数去 new：实测部分版本的通知中心
  // 只认普通对象 { type, data }，构造出来的实例不会触发 Markdown 解析。
  return { type: "on_input", data: " " };
}

// 快速输入时隐藏输入框可能把「###」、空格和标题文字合并成一拍
// （payload = "### 标题"）。MarkdownHandler 只解析以空格开头的那一拍，
// 这一拍会被整体跳过，段落里就留下字面量 "### 标题"、样式也不变。
// 这里直接按编辑器的结果改模型：先应用标题样式，确认生效后再删掉段首的
// “标记 + 空格”；期间用户继续输入或标记已经不在原位，就原样放弃。
const MD_MERGED_HEADING_RE = /^([\s\u0000-\u001f]*)(#{1,6})([\s\u00a0\u3000])([\s\S]+)$/;
let pendingMergedHeading = null;
let mdEnterHooked = false;

// 真正改模型：先应用标题样式，确认生效后再删掉段首的“标记 + 空格”，
// 最后按删除量把光标移回用户原来的位置（Enter 后就是新段落里）。
function finishMergedHeading(editor, begin, prefixLen, rest, level, before) {
  try {
    if (editing.isComposing()) return false;
    const state = editor?._state;
    const selSvc = editor?.service?.getSelection?.();
    const now = state?.selection?.gcpRange;
    if (!state || !selSvc || !now || Number(now.len) !== 0) return false;
    const nowCaret = Number(now.gcpBegin);
    const pool = state.getTextStream?.()?.textPool;
    if (!pool || typeof pool.subText !== "function") return false;
    const paraNow = selSvc.getParaRange(begin);
    if (!paraNow || Number(paraNow.begin()) !== begin) return false;
    const full = String(pool.subText(begin, Math.max(0, paraNow.length()))).split(/[\u0000-\u001f]/)[0];
    const markerText = String(pool.subText(begin, prefixLen));
    if (full !== markerText + rest) return false;
    if (nowCaret < begin + prefixLen) return false;
    const doc = editor.service?.getDocument?.();
    const apply = function (name) {
      try {
        doc.getRange(begin, Math.max(1, paraNow.length() - 1)).setStyle(name);
        return true;
      } catch {
        return false;
      }
    };
    if (!apply("heading " + level)) return false;
    let styled = paragraphInfo(editor);
    if ((!styled || styled.style === before?.style) && level > 3) {
      // 这份文档没有 heading 4~6：沿用三级标题降级。
      if (!apply("heading 3")) return false;
      styled = paragraphInfo(editor);
    }
    if (!styled || styled.style === before?.style) return false;
    const RangeCtor = state.selection.gcpRange.constructor;
    try {
      selSvc.delete(new RangeCtor(begin, prefixLen));
    } catch {
      return false;
    }
    const after = paragraphInfo(editor);
    const text = after ? String(after.text).split(/[\u0000-\u001f]/)[0] : "";
    if (!after || text !== rest) return false;
    const target = nowCaret - prefixLen;
    if (target >= begin) state.moveTo(target, 0);
    return true;
  } catch {
    return false;
  }
}

function readMergedHeading(editor, data) {
  const match = MD_MERGED_HEADING_RE.exec(data);
  if (!match) return null;
  const state = editor?._state;
  const selSvc = editor?.service?.getSelection?.();
  const range = state?.selection?.gcpRange;
  if (!state || !selSvc || !range || Number(range.len) !== 0) return null;
  const line = markdownParagraphLine(editor);
  if (line === null || line !== data) return null;
  const caret = Number(range.gcpBegin);
  const para = selSvc.getParaRange(caret);
  if (!para) return null;
  const begin = Number(para.begin());
  const prefixLen = match[1].length + match[2].length + match[3].length;
  const rest = data.slice(prefixLen);
  // 只在标记确实位于段首时替换，避免把正文中间的同名文字吃掉。
  if (!rest || begin + prefixLen !== caret - rest.length) return null;
  return { begin, prefixLen, rest, level: match[2].length, before: paragraphInfo(editor) };
}

function convertMergedHeading(editor, data) {
  if (editing.isComposing()) return false;
  const info = readMergedHeading(editor, data);
  if (!info) return false;
  const run = function () {
    finishMergedHeading(editor, info.begin, info.prefixLen, info.rest, info.level, info.before);
  };
  pendingMergedHeading = run;
  window.setTimeout(function () {
    if (pendingMergedHeading === run) pendingMergedHeading = null;
    run();
  }, 50);
  return true;
}

// Enter 会把段落拆开。在编辑器处理 Enter 之前先把当前合并拍转换掉，
// 光标停在标题文字末尾，Enter 生成的新段落才是正文。
function bindMergedHeadingEnter() {
  if (mdEnterHooked) return;
  mdEnterHooked = true;
  document.addEventListener(
    "keydown",
    function (event) {
      if (event.key !== "Enter" || event.isComposing) return;
      const editor = window.pad?.editor || window.xEditor;
      if (editor) {
        try {
          const line = markdownParagraphLine(editor);
          if (line && MD_MERGED_HEADING_RE.test(line)) {
            const info = readMergedHeading(editor, line);
            if (info && finishMergedHeading(editor, info.begin, info.prefixLen, info.rest, info.level, info.before)) {
              pendingMergedHeading = null;
              return;
            }
          }
        } catch {
          /* 转换失败就让 Enter 按原样执行 */
        }
      }
      const run = pendingMergedHeading;
      if (!run) return;
      pendingMergedHeading = null;
      try {
        run();
      } catch {
        /* 转换失败就让 Enter 按原样执行 */
      }
    },
    true
  );
}

bindMergedHeadingEnter();

// 补发之后核对模型：如果段落还是未转换的 Markdown 标记 + 空格，再补一次。
// 每行最多补两次，行内容变化就重置，避免死循环。
function verifyMarkdownLine(editor, raw, Ctor) {
  if (editing.isComposing()) {
    afterComposition(function () {
      scheduleMarkdownVerify(editor, raw, Ctor);
    });
    return;
  }
  const line = markdownParagraphLine(editor);
  if (!line || !MD_UNCONVERTED_RE.test(line)) {
    mdRetryLine = "";
    mdRetryCount = 0;
    return;
  }
  if (line !== mdRetryLine) {
    mdRetryLine = line;
    mdRetryCount = 0;
  }
  if (mdRetryCount >= 2) return;
  mdRetryCount += 1;
  raw.call(editor, makeSpaceNotification(Ctor));
  window.setTimeout(function () {
    verifyMarkdownLine(editor, raw, Ctor);
  }, 90);
}

function scheduleMarkdownVerify(editor, raw, Ctor) {
  if (mdVerifyTimer) return;
  mdVerifyTimer = window.setTimeout(function () {
    mdVerifyTimer = 0;
    verifyMarkdownLine(editor, raw, Ctor);
  }, 60);
}

function hookMarkdownGuard() {
  const editor = window.pad?.editor || window.xEditor;
  if (!editor || typeof editor.fire !== "function") return false;
  if (editor.__wxwbMdGuard) return true;
  const raw = editor.fire;
  try {
    editor.fire = function (notification) {
      let clamp = null;
      try {
        const type0 = notification?.type;
        const data0 = notification?.data;
        if (type0 === "on_input" && typeof data0 === "string" && data0.length > 0 && MD_SPACE_CHARS.has(data0.slice(-1)) && !editing.isComposing()) {
          const line0 = markdownParagraphLine(editor);
          if (line0 && MD_HEADING_CLAMP_RE.test(line0)) {
            const info0 = paragraphInfo(editor);
            if (info0) clamp = { style: info0.style };
          }
        }
      } catch {
        /* 捕获失败就不降级 */
      }
      const result = raw.apply(this, arguments);
      try {
        const type = notification?.type;
        const data = notification?.data;
        if (type === "on_input" && typeof data === "string" && data.length > 0) {
          // 合并成「### 标题」的一拍：按空格位置补发转换，成功就不再走下面的空格补发。
          if (!editing.isComposing() && convertMergedHeading(editor, data)) return result;
          const last = data.slice(-1);
          if (MD_SPACE_CHARS.has(last)) {
            // 输入法合成中：不补发、不改样式，等 compositionend 再核对一次模型。
            if (editing.isComposing()) {
              afterComposition(function () {
                scheduleMarkdownVerify(editor, raw, notification.constructor);
              });
              return result;
            }
            const prefix = data.slice(0, -1);
            // 两种情况：前缀是 Markdown 标记且被合并进同一拍；或者单独一个非半角空格。
            const merged = prefix.length > 0 && MD_TOKEN_RE.test(prefix);
            const lone = data.length === 1 && last !== " ";
            if (merged || lone) {
              const line = markdownParagraphLine(editor);
              // 拿不到模型时退回 payload 判断（至少覆盖合并的那一种）。
              if (line === null ? merged : MD_PARAGRAPH_RE.test(line)) {
                raw.call(this, makeSpaceNotification(notification.constructor));
              }
            }
            // 不管这一拍的形状如何，都核对一次模型；覆盖被吞掉/合并掉的其它情况。
            scheduleMarkdownVerify(editor, raw, notification.constructor);
            if (clamp) {
              window.setTimeout(function () {
                verifyHeadingClamp(editor, clamp, 0);
              }, 90);
            }
          }
        }
      } catch {
        /* 编辑器内部对象变了：放弃补发，不影响原文 */
      }
      return result;
    };
  } catch {
    return false;
  }
  editor.__wxwbMdGuard = true;
  return true;
}

// 编辑器对象可能晚于 content script 就绪；只在启动阶段轻量探测，挂上就停。
function bootstrapMarkdownGuard() {
  if (hookMarkdownGuard()) return;
  if (mdGuardBootTries >= 20) return;
  mdGuardBootTries += 1;
  window.setTimeout(bootstrapMarkdownGuard, 250);
}

// 企微在长文档里偶发把列表段落的段落属性缓存成普通 ParagraphProperty（模型里的 numPr 还在，
// 但缓存里没有 ListInfo），之后重排这一段就不再画圆点/编号，撤销或改字才可能恢复。
// 输入停下来后核对光标和刚编辑过的段落：缓存不是 ListInfo 就清掉并重排这一段。
function paragraphIsList(editor, para) {
  try {
    const it = editor?._state?.getTextStream?.()?.createParagraphIterator?.(para);
    const prop = it && (typeof it.getCloneProperty === "function" ? it.getCloneProperty() : it.getProperty?.());
    const numId = prop?.numPr?.numId;
    const value = numId && typeof numId === "object" ? numId.val ?? numId : numId;
    return Boolean(value);
  } catch {
    return false;
  }
}

function cachedPropIsListInfo(prop) {
  if (!prop || typeof prop !== "object") return false;
  try {
    return "actualText" in prop || "listId" in prop || "listMarkerSpanProp" in prop || "listFmt" in prop;
  } catch {
    return false;
  }
}

function repairListParagraph(editor, para) {
  if (!para || !paragraphIsList(editor, para)) return false;
  const lc = editor?.layoutController;
  if (lc && lc.isFullLayoutFinished === false) return false;
  const pm = lc?.env?.propertyManager;
  if (!pm || typeof pm.getKeys !== "function" || typeof pm.clearKeysInRange !== "function") return false;
  const begin = typeof para.begin === "function" ? Number(para.begin()) : Number(para.begin);
  const len = typeof para.length === "function" ? Number(para.length()) : Number(para.len || 0);
  if (!Number.isFinite(begin) || !Number.isFinite(len) || len <= 0) return false;
  const endKey = typeof para.end === "function" ? Number(para.end()) - 1 : begin + len - 1;
  let keys = null;
  try {
    keys = pm.getKeys(endKey);
  } catch {
    return false;
  }
  // 刚清过缓存、重排还没落完时缓存是空的，等编辑器自己填；只有已经缓存成非 ListInfo 才需要修。
  if (!keys || !keys.length || keys.some(cachedPropIsListInfo)) return false;
  const RangeCtor = editor?._state?.selection?.gcpRange?.constructor;
  if (typeof RangeCtor !== "function" || typeof editor.forceReflow !== "function") return false;
  let range;
  try {
    range = new RangeCtor(begin, len);
  } catch {
    return false;
  }
  try {
    pm.clearKeysInRange(range);
    editor.forceReflow(range);
  } catch {
    return false;
  }
  return true;
}

let listRepairRetryTimer = 0;
let listRepairRetry = 0;

function repairListMarker(attempt = 0) {
  if (editing.isEditing() || editing.isComposing()) return;
  const editor = window.pad?.editor || window.xEditor;
  const state = editor?._state;
  if (!state || !editor?.service?.getSelection) return;
  const targets = [];
  const add = function (pos) {
    const n = Number(pos);
    if (!Number.isFinite(n) || n < 0) return;
    try {
      const para = editor.service.getSelection().getParaRange(n);
      if (!para) return;
      const begin = typeof para.begin === "function" ? Number(para.begin()) : Number(para.begin);
      if (!Number.isFinite(begin) || targets.some((item) => item.begin === begin)) return;
      targets.push({ begin, para });
    } catch {
      /* 段落暂时取不到就跳过 */
    }
  };
  const caret = Number(state.selection?.gcpRange?.gcpBegin);
  if (Number.isFinite(caret)) add(caret);
  if (listRepairCaret >= 0 && listRepairCaret !== caret) add(listRepairCaret);
  let repaired = false;
  targets.forEach(function (item) {
    if (repairListParagraph(editor, item.para)) repaired = true;
  });
  if (repaired && attempt < 2 && !listRepairRetryTimer) {
    listRepairRetry = attempt;
    listRepairRetryTimer = window.setTimeout(function () {
      listRepairRetryTimer = 0;
      repairListMarker(listRepairRetry + 1);
    }, 160);
  }
}

function revealNativePanel() {
  document.documentElement.classList.remove(SILENT_PANEL_CLASS);
}

function bindSilentPanelReveal(btn) {
  if (!btn || btn.dataset.wxovReveal === "1") return;
  btn.dataset.wxovReveal = "1";
  btn.addEventListener(
    "click",
    function (event) {
      if (!document.documentElement.classList.contains(SILENT_PANEL_CLASS)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      revealNativePanel();
    },
    true
  );
}

function primeViewersIfNeeded() {
  const current = collectViewers();
  if (current && current.length) {
    primed = true;
    return;
  }
  if (primed) return;
  // 加载成员面板需要模拟点击，不能在打字或输入法选词时抢走编辑上下文。
  // 停止输入后也再让一段路：模拟点击会碰原生控件，必须避开输入收尾和下一次按键。
  if (editing.isEditing() || editing.idleFor() < UI_IDLE_MS) {
    window.setTimeout(primeViewersIfNeeded, 600);
    return;
  }
  const btn = findVisibleCollabButton();
  if (!btn) return;
  primed = true;
  if (btn.classList.contains("active") || document.querySelector(".collab-list")) return;
  document.documentElement.classList.add(SILENT_PANEL_CLASS);
  bindSilentPanelReveal(btn);
  btn.click();
  window.setTimeout(function () {
    const loaded = collectViewers();
    publish();
    if (!loaded || !loaded.length) revealNativePanel();
  }, 600);
}

function cleanRefTitle(title) {
  const raw = cleanText(title);
  if (!raw || /^https?:\/\//i.test(raw)) return "";
  if (raw.length < 2) return "";
  if (/^[=+\-_|*•·@#/.\\]+$/.test(raw)) return "";
  return raw;
}

function addRefItem(bucket, title, url, self) {
  const parsed = parseDocUrl(url);
  if (!parsed || !self || parsed.id === self.id) return;
  if (parsed.id.length < 8) return;
  const raw = String(url || "").trim();
  const href = /^https?:\/\//i.test(raw)
    ? raw
    : raw.startsWith("//")
      ? `https:${raw}`
      : `https://doc.weixin.qq.com/${parsed.kind}/${parsed.id}`;
  const name = cleanRefTitle(title);
  const existing = bucket.get(parsed.id);
  if (existing) {
    if (name) existing.title = name;
    return;
  }
  bucket.set(parsed.id, {
    id: parsed.id,
    title: name || "未命名文档",
    url: href,
    kind: parsed.kind,
  });
}

function collectRefsFromSmartpagePool() {
  const pool = window.xEditor?.dataCore?.memoryCache?.globalAttribPool;
  if (!pool || !pool._numToAttrib) return [];
  const items = [];
  Object.values(pool._numToAttrib).forEach(function (pair) {
    if (!Array.isArray(pair) || pair.length < 2) return;
    const type = pair[0];
    const raw = pair[1];
    if (type !== "p" && type !== "t") return;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(parsed) || !parsed[0]) return;
    items.push({ title: parsed[1], url: parsed[0] });
  });
  return items;
}

function takeDocUrl(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (parseDocUrl(trimmed)) return trimmed;
  const matched = trimmed.match(
    /https?:\/\/doc\.weixin\.qq\.com\/(?:doc|smartpage|sheet|smartsheet|slide|mind|flowchart)\/[^\s"'<>\\]+/i
  );
  return matched ? matched[0].replace(/[),.;]+$/, "") : "";
}

function collectRefsFromMelo() {
  const layout = window.pad?.editor?.layoutController?.docBox;
  if (!layout) return [];
  const items = [];
  const seen = new WeakSet();
  function walk(box) {
    if (!box || typeof box !== "object" || seen.has(box)) return;
    seen.add(box);
    if (box.subType === "HYPERLINK" && box.cacheFieldInfo) {
      const code = box.cacheFieldInfo.fieldCode;
      const result = box.cacheFieldInfo.fieldResult;
      const url = code && Array.isArray(code.instructions) ? code.instructions[0] : "";
      if (takeDocUrl(url)) items.push({ title: result && result.result, url });
    }
    if (Array.isArray(box.childBoxes)) box.childBoxes.forEach(walk);
  }
  walk(layout);
  return items;
}

const FIELD_BEGIN = "\u0013";
const FIELD_SEP = "\u0014";
const FIELD_END = "\u0015";
const DOC_TEXT_STEP = 8000;
const DOC_TEXT_OVERLAP = 2500;

function docTextPool() {
  const pool = window.pad?.editor?._state?._dataEngine?.dataStream?.textPool;
  if (!pool || typeof pool.size !== "function" || typeof pool.subText !== "function") return null;
  return pool;
}

function pushHyperlinkField(items, text, at) {
  if (at === 0 || text.charAt(at - 1) !== FIELD_BEGIN) return at === 0 ? "partial" : "skip";
  const rest = text.slice(at + "HYPERLINK ".length);
  const urlMatch = rest.match(/^["']?(https?:\/\/\S+?)["']?(?=\s)/i);
  if (!urlMatch || !takeDocUrl(urlMatch[1])) return "skip";
  const sepAt = rest.indexOf(FIELD_SEP);
  const endAt = sepAt >= 0 ? rest.indexOf(FIELD_END, sepAt) : -1;
  if (sepAt < 0 || endAt < 0) return "partial";
  items.push({
    title: rest.slice(sepAt + 1, endAt).replace(/[\u0000-\u001f]/g, ""),
    url: urlMatch[1],
  });
  return "ok";
}

// 长文档画布只排视口附近的块，DOM 里看不到文首的引用。
// 正文文本流里的 HYPERLINK 域是全文，格式为 0x13 + 域代码 + 0x14 + 标题 + 0x15。
function collectRefsFromDocText() {
  const pool = docTextPool();
  if (!pool) return [];
  const size = Number(pool.size()) || 0;
  if (size < 12) return [];
  const items = [];
  const marker = "HYPERLINK ";
  let pos = 0;
  while (pos < size) {
    const len = Math.min(DOC_TEXT_STEP + DOC_TEXT_OVERLAP, size - pos);
    const text = String(pool.subText(pos, len) || "");
    let from = 0;
    while (from < text.length) {
      const at = text.indexOf(marker, from);
      if (at < 0) break;
      const status = pushHyperlinkField(items, text, at);
      if (status === "partial" && pos + at > 0 && at < DOC_TEXT_STEP) {
        const retry = String(pool.subText(Math.max(0, pos + at - 1), 4000) || "");
        const retryAt = retry.indexOf(marker);
        if (retryAt >= 0) pushHyperlinkField(items, retry, retryAt);
      }
      from = at + marker.length;
    }
    if (pos + DOC_TEXT_STEP >= size) break;
    pos += DOC_TEXT_STEP;
  }
  return items;
}

function readReactDocLink(el) {
  const key = Object.keys(el).find(function (name) {
    return name.startsWith("__reactInternalInstance") || name.startsWith("__reactFiber");
  });
  let fiber = key ? el[key] : null;
  for (let i = 0; fiber && i < 14; i += 1) {
    const props = fiber.memoizedProps || fiber.pendingProps;
    if (props?.docLink?.fileUrl) return props.docLink;
    fiber = fiber.return;
  }
  return null;
}

function inEditorSurface(el) {
  return Boolean(el.closest("#zoomable-container, #root-editable, #sc-page-content, #melo-container, .surface"));
}

function isOurOrChrome(el) {
  return Boolean(
    el.closest(
      `#${REFS_ROOT_ID}, #${FOOTER_ROOT_ID}, #${WANDER_ROOT_ID}, #${SEARCH_ROOT_ID}, #${DOC_META_ROOT_ID}, #${MENTION_ROOT_ID}, .xd-web-header, .collab-list`
    )
  );
}

function isMentionEl(el) {
  return Boolean(el.closest('[class*="mention"], [class*="Mention"], [class*="atuser"], [class*="AtUser"], [data-mention]'));
}

function collectRefsFromDom() {
  const items = [];
  document.querySelectorAll(".tdocs-doc-link-container, .tdocs-doc-link").forEach(function (el) {
    if (isOurOrChrome(el) || isMentionEl(el)) return;
    const link = readReactDocLink(el);
    items.push({
      title: (link && link.fileName) || el.textContent,
      url: (link && link.fileUrl) || el.getAttribute("href") || "",
    });
  });
  document.querySelectorAll("[data-link-href], .sc-inline-icon-link").forEach(function (el) {
    if (isOurOrChrome(el) || isMentionEl(el) || !inEditorSurface(el)) return;
    const url = el.getAttribute("data-link-href") || el.getAttribute("href") || "";
    if (!takeDocUrl(url)) return;
    items.push({ title: el.textContent, url });
  });
  document.querySelectorAll('a[href*="doc.weixin.qq.com"]').forEach(function (el) {
    if (isOurOrChrome(el) || isMentionEl(el) || !inEditorSurface(el)) return;
    const url = el.getAttribute("href") || "";
    if (!takeDocUrl(url)) return;
    items.push({ title: el.textContent, url });
  });
  return items;
}

function collectRefDocs() {
  const self = parseDocPath(location.pathname);
  if (!self) return [];
  const bucket = new Map();
  function add(item) {
    addRefItem(bucket, item.title, item.url, self);
  }
  if (self.kind === "smartpage") {
    collectRefsFromSmartpagePool().forEach(add);
    collectRefsFromDom().forEach(add);
  } else if (self.kind === "doc") {
    collectRefsFromMelo().forEach(add);
    collectRefsFromDom().forEach(add);
    collectRefsFromDocText().forEach(add);
  }
  return [...bucket.values()].sort(function (a, b) {
    return String(a.id).localeCompare(String(b.id));
  });
}

function parseLooseTime(value) {
  if (value == null || value === "") return 0;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000;
  }
  const raw = String(value).trim();
  const matched = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (matched) {
    return new Date(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3])).getTime();
  }
  const ts = Date.parse(raw);
  return Number.isNaN(ts) ? 0 : ts;
}

function readFileMeta(docId) {
  const store = window.FileMetaInfo;
  if (!store || !docId) return null;
  const boxed = store.infoSubjectMap?.[docId]?._value;
  if (boxed?.data?.creatorName || boxed?.data?.createTime) return boxed.data;
  if (boxed?.creatorName || boxed?.createTime) return boxed;
  try {
    const got = store.getFileInfo?.(docId);
    if (got && typeof got.then !== "function" && (got.creatorName || got.createTime)) return got;
    if (got && typeof got.then === "function") got.then(schedulePublish, function () {});
  } catch {
    /* 元数据还没就绪就等下一轮 */
  }
  return null;
}

function currentUserInfo() {
  return (
    window.pad?.clientVars?.userInfo ||
    window.discussionExt?.launcher?.props?.userInfo ||
    null
  );
}

function canvasLayoutType() {
  const editor = window.pad?.editor;
  const raw = editor?._layoutTypeManager?.currentLayoutType ?? editor?._docEnv?.layoutType ?? editor?.layoutController?.docEnv?.layoutType;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 2;
}

function isWebLayoutNow() {
  const env = window.pad?.editor?.layoutController?.env;
  if (env && typeof env.isWebLayout === "boolean") return Boolean(env.isWebLayout);
  return canvasLayoutType() === WEB_LAYOUT_TYPE;
}

function clickWebLayoutMenu() {
  const item = findByExactText("Web版式");
  return item ? clickNative(item) : false;
}

// 开关打开时，打开画布文档后短时间内切到 Web 版式。
// 编辑器稍后可能用本地偏好盖回连页，所以成功后再观察一小段，避免只切一次就被打回。
function applyWebLayoutIfNeeded() {
  if (!webLayoutEnabled) return;
  const path = parseDocPath(location.pathname);
  if (!path || path.kind !== "doc") return;
  // 打字期间绝不切版式：switchTo 会重建画布视图，必须等用户停手并且超过插件的安静期。
  if (editing.isEditing() || editing.idleFor() < UI_IDLE_MS) return;
  // 文档首次整篇排版还没结束时切版式，会让列表段落的属性缓存停在旧状态。
  const layoutController = window.pad?.editor?.layoutController;
  if (layoutController && layoutController.isFullLayoutFinished === false) return;
  if (webLayoutEditedDocId === path.id) return;
  if (webLayoutDocId !== path.id) {
    webLayoutDocId = path.id;
    webLayoutUntil = Date.now() + WEB_LAYOUT_WINDOW_MS;
  }
  if (!webLayoutUntil || Date.now() > webLayoutUntil) return;
  if (isWebLayoutNow()) {
    webLayoutUntil = Math.min(webLayoutUntil, Date.now() + WEB_LAYOUT_SETTLE_MS);
    return;
  }
  // 编辑器恢复本地偏好可能要试几次；两次尝试之间留出完整一轮重排时间，
  // 避免 switchTo 还没落地又叠一次，把编辑器的输入状态一起打乱。
  if (Date.now() - webLayoutAttemptAt < WEB_LAYOUT_SETTLE_MS) return;
  webLayoutAttemptAt = Date.now();
  const ltm = window.pad?.editor?._layoutTypeManager;
  if (!ltm || typeof ltm.switchTo !== "function") return;
  try {
    if (Number(ltm.currentLayoutType) !== WEB_LAYOUT_TYPE) ltm.switchTo(WEB_LAYOUT_TYPE);
  } catch {
    /* 数字不对或尚未就绪时走菜单 */
  }
  if (!isWebLayoutNow()) clickWebLayoutMenu();
}

function onWebLayoutMessage(event) {
  const detail = event.detail;
  if (!detail || detail.source !== MSG_SOURCE) return;
  const next = Boolean(detail.enabled);
  if (next === webLayoutEnabled) return;
  webLayoutEnabled = next;
  if (webLayoutEnabled) {
    webLayoutDocId = "";
    webLayoutEditedDocId = "";
    schedulePublish();
  }
}

function collectDocMeta(viewers) {
  const path = parseDocPath(location.pathname);
  if (!path || (path.kind !== "doc" && path.kind !== "smartpage")) return null;

  const file = readFileMeta(path.id);
  const cv = window.pad?.clientVars || {};
  const page = window.xEditor?.appStore?.pageStore;
  const self = currentUserInfo() || {};
  const parsed = parseLabel(file?.creatorName || "");
  const viewerId = String(self.englishName || self.english_name || self.vid || self.userId || "").trim();
  const creatorVid = String(
    file?.createrVid || file?.creatorVid || file?.creater_vid || file?.s_creater_vid || ""
  ).trim();
  const selfVid = String(self.vid || self.userId || "").trim();
  let name = parsed.id || "";
  const fromFlag = Boolean(file?.isSelf || cv.isCreator);
  if (fromFlag) {
    name = String(self.englishName || self.english_name || name).trim() || name;
  }
  const isSelf = fromFlag || isOwnDoc({ name, viewerId, creatorVid, selfVid });

  let avatar = "";
  if (isSelf) {
    avatar = String(self.userPic || self.avatar || cv.userPic || "").trim();
  }
  if (!avatar && name && Array.isArray(viewers)) {
    const hit = viewers.find((item) => item && (item.id === name || item.name === parsed.name));
    if (hit) avatar = hit.avatar || "";
  }

  const createdAt =
    parseLooseTime(cv.metaCreateTime) ||
    parseLooseTime(cv.createdDate) ||
    parseLooseTime(page?.createdAt) ||
    parseLooseTime(file?.createTime);
  const updatedAt =
    parseLooseTime(cv.lastModifyTime) ||
    parseLooseTime(page?.updatedAt) ||
    createdAt;

  const displayName = String(parsed.name || "").trim();

  if (!name && !createdAt && !updatedAt) return null;
  return {
    name,
    displayName,
    avatar,
    createdAt,
    updatedAt,
    isSelf,
    viewerId,
    creatorVid,
  };
}

function collectDocTitle() {
  const doc = document.getElementById("melo-doc-title");
  const fromDoc = cleanText(doc?.innerText || doc?.textContent);
  if (fromDoc) return fromDoc;

  const smart = document.querySelector(
    "#root-editable .sc-text-input-content, #sc-page-content .sc-text-input-content, #root-editable .textInput__pIjhc, #sc-page-content .textInput__pIjhc"
  );
  const fromSmart = cleanText(smart?.innerText || smart?.textContent);
  if (fromSmart) return fromSmart;

  return cleanText(document.title)
    .replace(/\s*[-–—_|]\s*(腾讯文档|企业微信文档|企业微信|微信文档|WeCom|WeChat Work|Tencent Docs)\s*$/i, "")
    .trim();
}

function publish() {
  // 等原生输入事务和 IME 提交完成，再扫描文本流、布局树和刷新附加 UI。
  // 500ms 只是编辑器自己的提交窗口；插件再等长一点，避免下一次按键正好落在这轮扫描里。
  if (editing.isEditing()) return;
  const idle = editing.idleFor();
  if (idle < UI_IDLE_MS) {
    schedulePublish(UI_IDLE_MS - idle);
    return;
  }
  hookRuntimeUpdates();
  hookEditorUpdates();
  hookMarkdownGuard();
  applyWebLayoutIfNeeded();
  repairListMarker();
  const viewers = collectViewers() || [];
  const total = collectTotalCount(viewers.length);
  if (viewers.length) primed = true;
  queueSnapshot({
    source: MSG_SOURCE,
    viewers,
    total,
    refs: collectRefDocs(),
    docMeta: collectDocMeta(viewers),
    docTitle: collectDocTitle(),
    path: `${location.pathname}${location.search}`,
  });
}

// 采集和 UI 更新拆成两个任务：采集任务结束后把下一拍让给编辑器，
// 先让隐藏输入框把这一拍的字符 flush 掉，再执行 content 侧的 DOM/布局更新。
function queueSnapshot(detail) {
  pendingSnapshot = detail;
  if (snapshotTimer) return;
  snapshotTimer = window.setTimeout(function () {
    snapshotTimer = 0;
    const next = pendingSnapshot;
    pendingSnapshot = null;
    if (!next) return;
    document.dispatchEvent(new CustomEvent(SNAPSHOT_EVENT, { bubbles: true, detail: next }));
  }, 0);
}

function schedulePublish(delay = 80) {
  if (tickTimer) return;
  tickTimer = window.setTimeout(function () {
    tickTimer = 0;
    publish();
  }, Math.max(80, delay));
}

function textOf(el) {
  return String(el.innerText || el.textContent || "").replace(/\s+/g, "");
}

function isOurUi(el) {
  return Boolean(el.closest(`#${CREATE_PLUS_ID}, #wxdoc-titlebar-tools, #${REFS_ROOT_ID}, #wxdoc-online-viewers, #${SEARCH_ROOT_ID}, #${SEARCH_PANEL_ID}, #${SEARCH_SETTINGS_ID}, #${DOC_META_ROOT_ID}, #${MENTION_ROOT_ID}, #${FOOTER_ROOT_ID}, #${FOOTER_SPACE_ID}, #${WANDER_ROOT_ID}`));
}

function reactHandler(el) {
  const propsKey = Object.keys(el).find(function (name) {
    return name.startsWith("__reactProps");
  });
  const props = propsKey ? el[propsKey] : null;
  const direct = props && (props.onClick || props.onMouseDown || props.onPointerDown);
  if (typeof direct === "function") return direct;
  const fiberKey = Object.keys(el).find(function (name) {
    return name.startsWith("__reactFiber") || name.startsWith("__reactInternalInstance");
  });
  let fiber = fiberKey ? el[fiberKey] : null;
  for (let i = 0; fiber && i < 6; i += 1) {
    const memo = fiber.memoizedProps || fiber.pendingProps;
    const handler = memo && (memo.onClick || memo.onMouseDown || memo.onPointerDown);
    if (typeof handler === "function") return handler;
    fiber = fiber.return;
  }
  return null;
}

function clickNative(el) {
  if (!el) return false;
  const handler = reactHandler(el);
  if (handler) {
    try {
      handler({
        preventDefault() {},
        stopPropagation() {},
        target: el,
        currentTarget: el,
        button: 0,
        nativeEvent: { isTrusted: true, target: el },
      });
      return true;
    } catch {
      /* 走 DOM click */
    }
  }
  if (typeof el.click === "function") {
    el.click();
    return true;
  }
  return false;
}

function findByExactText(label) {
  const nodes = document.querySelectorAll("button, a, [role='menuitem'], [role='option'], [role='button'], li, div, span");
  let best = null;
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    if (isOurUi(el)) continue;
    if (textOf(el) !== label) continue;
    const clickable = el.closest("button, a, [role='menuitem'], [role='option'], [role='button']") || el;
    if (!best || clickable.innerText.length < best.innerText.length) best = clickable;
  }
  return best;
}

function hookHistory() {
  ["pushState", "replaceState"].forEach(function (name) {
    const raw = history[name];
    if (typeof raw !== "function" || raw.__wxwb) return;
    function wrapped() {
      const ret = raw.apply(this, arguments);
      schedulePublish();
      return ret;
    }
    wrapped.__wxwb = true;
    history[name] = wrapped;
  });
  window.addEventListener("popstate", schedulePublish);
}

const MENTION_QUERY_RE = /@([^\s@]{0,40})$/;
const MELO_INPUT_ID = "melo-hidden-editor";
const MELO_CARET_SETTLE_MS = 80;
let mentionActive = false;
let mentionTimer = 0;
let savedMention = null;
let savedSmartAnchor = null;
let forgetMentionTimer = 0;
let meloCaretTimer = 0;
let meloModelTimer = 0;
let mentionQueryUntil = 0;
let mentionEnabled = true;
let lastMeloCaret = "";
const nativeItemCache = new Map();

function nativeItemKey(text) {
  return cleanText(text).replace(/\s+/g, "");
}

// 原生联系人面板可能在我们的 pointerdown/click 之后被编辑器自己的“点外面关闭”收掉。
// 面板还在时把 item 元素记下来，真正选人时即使面板已卸载也能复用它的插入入口。
function cacheNativeItems() {
  const panel = nativeMentionPanel();
  if (!panel) return;
  if (nativeItemCache.size > 80) nativeItemCache.clear();
  panel.querySelectorAll(".od_editor_atPopPanel_item").forEach(function (item) {
    const node = item.querySelector(".od_editor_atPopPanel_item_text") || item;
    const key = nativeItemKey(node.textContent || "");
    if (key) nativeItemCache.set(key, item);
  });
  const more = panel.querySelector(".od_editor_atPopPanel_more");
  if (more) nativeItemCache.set("__more__", more);
}

function focusMeloInput() {
  const input = document.getElementById(MELO_INPUT_ID);
  if (!input || document.activeElement === input) return;
  try {
    input.focus({ preventScroll: true });
  } catch {
    /* 编辑器可能暂时不可聚焦 */
  }
}

function mentionFromText(node, offset) {
  if (!node || node.nodeType !== Node.TEXT_NODE) return null;
  const parent = node.parentElement;
  if (!parent || !editorLike(parent) || isOurUi(parent)) return null;
  const before = node.data.slice(Math.max(0, offset - 41), offset);
  const matched = before.match(MENTION_QUERY_RE);
  if (!matched) return null;
  const caretRange = document.createRange();
  caretRange.setStart(node, offset);
  caretRange.setEnd(node, offset);
  const caret = caretRange.getBoundingClientRect();
  return {
    query: matched[1],
    node,
    start: offset - matched[0].length,
    end: offset,
    caret: { top: caret.top, left: caret.left, bottom: caret.bottom },
  };
}

function readMentionFromSelection() {
  const sel = document.getSelection();
  if (!sel || !sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const node = range.startContainer;
  // 画布输入框只存放尚未提交的临时文字，不能用它代替正文模型选区。
  const el = node.nodeType === 1 ? node : node.parentElement;
  if (el?.closest(`#${MELO_INPUT_ID}`)) return null;
  if (node.nodeType === Node.TEXT_NODE) return mentionFromText(node, range.startOffset);
  if (node.nodeType === 1 && range.startOffset > 0) {
    const prev = node.childNodes[range.startOffset - 1];
    if (prev && prev.nodeType === Node.TEXT_NODE) return mentionFromText(prev, prev.data.length);
  }
  return null;
}

// 普通文档正文画在 canvas 上，输入只经过一个用完即清空的隐藏 div，DOM 里读不到 @。
// 关键字改从编辑器文本流按光标位置读，面板跟着画布光标走。
function meloEditor(requireFocus = true) {
  const input = document.getElementById(MELO_INPUT_ID);
  if (!input || (requireFocus && document.activeElement !== input)) return null;
  const state = window.pad?.editor?._state;
  const pool = state?.getTextStream?.()?.textPool;
  if (!pool || typeof pool.subText !== "function" || typeof state.moveTo !== "function") return null;
  return { input, state, pool };
}

function meloCaret(input) {
  const caret = document.querySelector(".melo-caret")?.getBoundingClientRect();
  const box = caret && caret.height > 0 ? caret : input.getBoundingClientRect();
  return { top: box.top, left: box.left, bottom: box.bottom };
}

function readMentionFromMelo() {
  const melo = meloEditor();
  const range = melo?.state.selection?.gcpRange;
  if (!range || range.len !== 0) return null;
  const end = Number(range.gcpBegin) || 0;
  const before = String(melo.pool.subText(Math.max(0, end - 41), Math.min(41, end)) || "");
  // 文本流里夹着段落符和域标记，已插入提及的显示文字也带 @，只看最后一个控制符之后的文字。
  const matched = before.split(/[\u0000-\u001f]/).pop().match(MENTION_QUERY_RE);
  if (!matched) return null;
  return {
    melo: true,
    query: matched[1],
    start: end - matched[0].length,
    end,
    text: matched[0],
    caret: meloCaret(melo.input),
  };
}

function readMention() {
  return readMentionFromSelection() || readMentionFromMelo();
}

function locateMelo(captured, allowRestore) {
  const melo = meloEditor(false);
  if (!melo || !captured?.text || captured.docId !== parseDocPath(location.pathname)?.id) return null;
  // 失焦后可恢复输入框，但不能搜索附近同名 @ 并误替换其他正文。
  if (String(melo.pool.subText(captured.start, captured.text.length)) !== captured.text) return null;
  const range = melo.state.selection?.gcpRange;
  const end = captured.start + captured.text.length;
  const aligned = Boolean(range && ((range.len === 0 && range.gcpBegin === end) ||
    (range.gcpBegin === captured.start && range.len === captured.text.length)));
  // 鼠标点面板时模型选区可能先被编辑器挪走；文本仍然对得上就重新选中，效果和回车一致。
  if (!aligned && !allowRestore) return null;
  return { melo, start: captured.start, len: captured.text.length };
}

// 选中 @ 关键字后粘贴，编辑器会把选区整段换成文档链接。
function selectMeloMention(captured, allowRestore) {
  const located = locateMelo(captured, allowRestore);
  if (!located) return null;
  located.melo.input.focus({ preventScroll: true });
  located.melo.state.moveTo(located.start, located.len);
  const range = located.melo.state.selection?.gcpRange;
  if (range?.gcpBegin !== located.start || range.len !== located.len) return null;
  return located.melo;
}

// 粘贴入口可能因为权限/只读直接拒绝。只要模型里还留着非折叠选区，
// 下一次按键就会把整段 @ 关键字替换掉；插入结束必须把光标收成 caret。
function collapseMeloCaret() {
  const melo = meloEditor(false);
  const range = melo?.state.selection?.gcpRange;
  if (!range) return;
  if (Number(range.len) === 0) return;
  const at = Number(range.gcpBegin) + Number(range.len);
  try {
    melo.state.moveTo(at, 0);
  } catch {
    /* 选区和模型对不上时保持原样 */
  }
}

// 智能文档的编辑器服务注册在页面的依赖注入容器里，window.__getInstance 按名字取实例。
function smartCanvas() {
  const get = window.__getInstance;
  if (typeof get !== "function") return null;
  try {
    const canvas = {
      selection: get("TextSelectionStore"),
      trigger: get("CharTriggerController"),
      link: get("LinkController"),
      data: get("DataService"),
    };
    const ready =
      typeof canvas.link?.insertLinkFromDialog === "function" &&
      typeof canvas.link.updateLinkInfoByApi === "function" &&
      typeof canvas.trigger?.endTrigger === "function" &&
      typeof canvas.data?.dispatch === "function";
    return ready ? canvas : null;
  } catch {
    return null;
  }
}

// 块内容是 [文字, 格式] 片段数组，链接、提及这类内嵌元素各占一个占位字符。
function canvasText(title) {
  let text = "";
  for (const token of Array.from(title || [])) text += String(token?.[0] ?? "");
  return text;
}

// 页面上读到的 @ 关键字必须和模型里光标前的文字对得上，才按模型位置替换。
function restoredCanvasRange() {
  const anchor = savedSmartAnchor;
  if (!anchor || anchor.docId !== parseDocPath(location.pathname)?.id) return null;
  const store = anchor.store;
  if (!store || !Array.isArray(store.title)) return null;
  if (canvasText(store.title).slice(anchor.start, anchor.end) !== anchor.text) return null;
  return { store, start: anchor.start, end: anchor.end, text: anchor.text };
}

function rememberSmartAnchor(hit) {
  if (hit?.melo) return;
  const canvas = smartCanvas();
  if (!canvas) return;
  const range = canvasMentionRange(canvas, captureOf(hit));
  if (!range) return;
  savedSmartAnchor = { ...range, docId: parseDocPath(location.pathname)?.id || "" };
}

function canvasMentionRange(canvas, captured) {
  const text = cleanText(captured?.text);
  const selection = canvas.selection?.multiSelection;
  const store = selection?.start?.store;
  if (!text.startsWith("@") || !store || selection.end?.store !== store) return null;
  const end = Number(selection.end.index);
  const start = end - text.length;
  if (Number(selection.start.index) !== end || start < 0) return null;
  if (canvasText(store.title).slice(start, end) !== text) return null;
  return { store, start, end, text };
}

// execCommand 插进 DOM 的文字不会进智能文档的模型，既不保存也不同步。
// 这里照编辑器自己「插入链接」的流程走：先把 @ 关键字整段换成链接，再补拉文档信息，
// 补到文档类型后链接才显示成带文档图标的原生样式，否则只是通用链接图标。
function insertCanvasLink(canvas, captured, url, title, allowRestore) {
  const range = canvasMentionRange(canvas, captured) || (allowRestore ? restoredCanvasRange() : null);
  if (!range) return false;
  const { store, start, end } = range;
  const name = title || url;
  savedSmartAnchor = null;
  // 结束 @ 触发，编辑器会随之收起原生联系人面板。
  canvas.trigger.endTrigger();
  let quoted = false;
  try {
    canvas.data.dispatch(function (command) {
      quoted = canvas.link.insertLinkFromDialog({
        selection: { start: { store, index: start }, end: { store, index: end } },
        text: name,
        link: url,
        command,
      });
    });
  } catch {
    return false;
  }
  if (canvasText(store.title).slice(start, end) === range.text) return false;
  // 返回 true 时插入的是页面引用，编辑器会自己转换，不用补拉。
  if (quoted) return true;
  window.setTimeout(async function () {
    try {
      await canvas.link.updateLinkInfoByApi({
        type: "IconLink",
        linkUrl: url,
        linkName: name,
        store,
        selection: { startIndex: start, endIndex: start + 1 },
      });
    } catch {
      /* 拉不到文档信息时保留通用链接图标 */
    }
  }, 0);
  return true;
}

function dispatchMention(detail) {
  document.dispatchEvent(
    new CustomEvent(MENTION_EVENT, {
      bubbles: true,
      detail: { source: MSG_SOURCE, ...detail },
    })
  );
}

function captureOf(hit) {
  if (hit.melo) return { melo: true, start: hit.start, text: hit.text, docId: parseDocPath(location.pathname)?.id };
  return {
    node: hit.node,
    start: hit.start,
    text: hit.node.data.slice(hit.start, hit.end),
  };
}

function rememberMention(hit) {
  window.clearTimeout(forgetMentionTimer);
  if (!hit?.node && !hit?.melo) return;
  savedMention = captureOf(hit);
}

function mentionTarget() {
  const hit = readMention();
  if (hit) return captureOf(hit);
  if (savedMention?.melo || savedMention?.node?.isConnected) return savedMention;
  return null;
}

function focusSelectionHost() {
  const sel = document.getSelection();
  const node = sel && sel.anchorNode;
  const el = node && (node.nodeType === 1 ? node : node.parentElement);
  const host = el && el.closest("[contenteditable='true']");
  if (host && document.activeElement !== host) host.focus({ preventScroll: true });
}

function armMention(captured, collapseEnd) {
  const located = locateCaptured(captured);
  if (!located) return;
  selectLocated(located, collapseEnd);
  focusSelectionHost();
  selectLocated(located, collapseEnd);
}

function publishMention() {
  if (!mentionEnabled) return;
  window.clearTimeout(meloCaretTimer);
  meloCaretTimer = 0;
  const hit = isDocDetailPage() ? readMention() : null;
  if (!hit) {
    lastMeloCaret = "";
    if (!mentionActive) return;
    mentionActive = false;
    dispatchMention({ active: false });
    forgetMentionTimer = window.setTimeout(function () {
      savedMention = null;
    }, 1000);
    return;
  }
  rememberMention(hit);
  mentionActive = true;
  cacheNativeItems();
  rememberSmartAnchor(hit);
  dispatchMention({
    active: true,
    query: hit.query,
    caret: hit.caret,
  });
  if (!hit.melo) return;
  // 画布光标比文本流晚一两帧才挪到新位置，位置还在变就再读一次。
  const caretKey = `${Math.round(hit.caret.left)},${Math.round(hit.caret.top)}`;
  if (caretKey === lastMeloCaret) return;
  lastMeloCaret = caretKey;
  meloCaretTimer = window.setTimeout(publishMention, MELO_CARET_SETTLE_MS);
}

function onMentionFeatureMessage(event) {
  const detail = event.detail;
  if (!detail || detail.source !== MSG_SOURCE) return;
  mentionEnabled = detail.enabled !== false;
  if (mentionEnabled) return;
  mentionActive = false;
  savedMention = null;
  lastMeloCaret = "";
  window.clearTimeout(mentionTimer);
  mentionTimer = 0;
  window.clearTimeout(meloModelTimer);
  meloModelTimer = 0;
  window.clearTimeout(meloCaretTimer);
  meloCaretTimer = 0;
}

function onPickMention(event) {
  const detail = event.detail;
  if (!detail || detail.source !== MSG_SOURCE) return;
  const panel = nativeMentionPanel();
  const kind = String(detail.kind || "");
  const label = String(detail.label || "").replace(/\s+/g, "");
  let target = null;
  if (kind === "more") {
    target = (panel && panel.querySelector(".od_editor_atPopPanel_more")) || nativeItemCache.get("__more__") || null;
  } else if (panel) {
    const items = panel.querySelectorAll(".od_editor_atPopPanel_item");
    for (let i = 0; i < items.length; i += 1) {
      const node = items[i].querySelector(".od_editor_atPopPanel_item_text") || items[i];
      const text = String(node.textContent || "").replace(/\s+/g, "");
      if (text === label) {
        target = items[i];
        break;
      }
    }
  }
  // 原生面板已被编辑器收起时，用面板还开着时缓存下来的 item 元素继续完成插入。
  if (!target && kind !== "more") target = nativeItemCache.get(nativeItemKey(label)) || null;
  if (!target) return;
  const typed = mentionTarget();
  if (typed && !typed.melo) armMention(typed, true);
  if (typed?.melo) focusMeloInput();
  if (panel) {
    panel.style.setProperty("opacity", "1", "important");
    panel.style.setProperty("pointer-events", "auto", "important");
  }
  try {
    clickNative(target);
  } finally {
    if (panel) {
      panel.style.setProperty("opacity", "0", "important");
      panel.style.setProperty("pointer-events", "none", "important");
    }
  }
  mentionActive = false;
  dispatchMention({ active: false });
  // 通讯录选择器还要靠这段 @ 定位，选完由企微自己替换。列表里的人插入后若 @ 还在，再删掉。
  // 普通文档的画布编辑器选人时会连同 @ 关键字一起换掉，也不认合成的删除按键，不用补删。
  if (kind === "more" || !typed || typed.melo) return;
  window.setTimeout(function () {
    deleteCapturedMention(typed);
  }, 80);
}

function scheduleMention(event) {
  if (!mentionEnabled) return;
  const type = event?.type;
  // 普通敲字不会凭空产生 @：没有正在跟踪的提及就不要每次 keyup / 滚轮 / 回车提交
  // 都去读文本流和选区，把输入事务上的任务队列留给编辑器自己的逐字提交（Markdown 就靠这个）。
  // selectionchange 仍保留，面板要在光标移进已有 @ 关键字时打开；input 无 data 时也保留原行为。
  if (type !== "selectionchange") {
    const data = typeof event?.data === "string" ? event.data : "";
    const key = typeof event?.key === "string" ? event.key : "";
    const sawAt = data.includes("@") || (type === "keyup" && key.includes("@"));
    if (sawAt) mentionQueryUntil = Date.now() + 1200;
    else if (type !== "input" && !mentionActive && !savedMention && Date.now() > mentionQueryUntil) return;
  }
  if (event?.target?.id === MELO_INPUT_ID) {
    // 原生 input 通知先于模型提交；短暂等待后再读，包含删除最后一个字符的场景。
    window.clearTimeout(meloModelTimer);
    meloModelTimer = window.setTimeout(function () {
      meloModelTimer = 0;
      publishMention();
    }, MELO_CARET_SETTLE_MS);
  }
  if (mentionTimer) return;
  mentionTimer = window.setTimeout(function () {
    mentionTimer = 0;
    publishMention();
  }, 16);
}

function escapeHtml(value) {
  return String(value || "").replace(/[&<>"']/g, function (ch) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
  });
}

function nearestIndex(data, text, near) {
  let from = 0;
  let best = -1;
  while (from <= data.length) {
    const at = data.indexOf(text, from);
    if (at < 0) break;
    if (best < 0 || Math.abs(at - near) < Math.abs(best - near)) best = at;
    from = at + 1;
  }
  return best;
}

function locateCaptured(captured) {
  if (!captured?.node?.isConnected || !captured.text) return null;
  const best = nearestIndex(captured.node.data, captured.text, captured.start);
  if (best < 0) return null;
  return { node: captured.node, start: best, end: best + captured.text.length };
}

function selectLocated(located, collapseEnd) {
  const range = document.createRange();
  range.setStart(located.node, collapseEnd ? located.end : located.start);
  range.setEnd(located.node, located.end);
  const sel = document.getSelection();
  if (!sel) return null;
  sel.removeAllRanges();
  sel.addRange(range);
  return range;
}

// 整段删掉之后，原文可能只剩前缀。按原位置上还对得上的那段继续删。
function leftoverMention(captured) {
  const full = locateCaptured(captured);
  if (full) return full;
  const node = captured.node;
  if (!node?.isConnected || !captured.text) return null;
  const data = node.data;
  const start = captured.start;
  if (start < 0 || start >= data.length || data.charAt(start) !== "@") return null;
  let len = 0;
  const max = Math.min(captured.text.length, data.length - start);
  while (len < max && data.charAt(start + len) === captured.text.charAt(len)) len += 1;
  if (!len) return null;
  return { node, start, end: start + len };
}

// 企微编辑器认自己的选区和 beforeinput。先按整段删掉 @ 关键字，删不掉再逐字退格。
function deleteCapturedMention(captured) {
  if (!captured) return false;
  for (let guard = 0; guard < captured.text.length + 2; guard += 1) {
    const located = leftoverMention(captured);
    if (!located) return true;
    const target = located.node.parentElement || document.body;
    selectLocated(located, false);
    let handled = false;
    try {
      handled =
        target.dispatchEvent(
          new InputEvent("beforeinput", {
            bubbles: true,
            cancelable: true,
            inputType: located.end - located.start > 1 ? "deleteByCut" : "deleteContentBackward",
          })
        ) === false;
    } catch {
      handled = false;
    }
    if (!leftoverMention(captured)) return true;
    if (!handled) {
      try {
        document.execCommand("delete");
      } catch {
        /* 编辑器可能禁了 delete */
      }
    }
    if (!leftoverMention(captured)) return true;
    try {
      document.execCommand("insertText", false, "");
    } catch {
      /* 再试逐字退格 */
    }
    if (!leftoverMention(captured)) return true;
    selectLocated(located, true);
    try {
      handled =
        target.dispatchEvent(
          new InputEvent("beforeinput", {
            bubbles: true,
            cancelable: true,
            inputType: "deleteContentBackward",
          })
        ) === false;
    } catch {
      handled = false;
    }
    if (!handled) {
      try {
        document.execCommand("delete");
      } catch {
        /* 最后改文本节点 */
      }
    }
    if (leftoverMention(captured)?.end === located.end && leftoverMention(captured)?.start === located.start) break;
  }
  const left = leftoverMention(captured);
  if (left) {
    const at = left.start;
    left.node.deleteData(left.start, left.end - left.start);
    selectLocated({ node: left.node, start: at, end: at }, true);
  }
  return !leftoverMention(captured);
}

function editorLike(el) {
  return Boolean(
    el.closest("#zoomable-container, #root-editable, #sc-page-content, #melo-container, .surface, [contenteditable='true']")
  );
}

function docLinkHtml(url, title) {
  return `<a href="${escapeHtml(url)}">${escapeHtml(title || url)}</a>`;
}

// 合成 paste 只是把事件交给页面自己的粘贴流程：企微的处理器不认 event.clipboardData，
// 转头去读系统剪贴板，插进来的就成了用户刚复制的那篇文档。内容必须由参数交给编辑器，
// 这个入口还保留原生权限检查、撤销和文档链接识别。
function pasteLinkDirect(url, title) {
  const clipboard = window.pad?.editor?.clipboardManager;
  if (typeof clipboard?.pasteFromDirectCall !== "function") return false;
  try {
    const result = clipboard.pasteFromDirectCall(
      docLinkHtml(url, title),
      url,
      undefined,
      { isKeepTargetStyle: true }
    );
    return Boolean(result?.success);
  } catch {
    return false;
  }
}

// 两种编辑器入口都找不到时只能插纯文本。开放平台的 batch_update 改不到当前光标，
// 插纯文本至少文档地址是对的。
function insertLinkText(url) {
  try {
    return document.execCommand("insertText", false, url);
  } catch {
    return false;
  }
}

function onInsertDoc(event) {
  const detail = event.detail;
  if (!detail || detail.source !== MSG_SOURCE) return;
  const url = String(detail.url || "").trim();
  const title = String(detail.title || "").trim();
  if (!parseDocUrl(url)) return;
  const pointerPick = detail.pick === "pointer";
  const typed = mentionTarget();
  // 普通文档要先选中文本流里的 @ 关键字，直接粘贴才会整段换成文档链接；
  // 选不中就整个放弃，换成别的方式只会在错误的位置留下一段链接。
  // 鼠标点击是 pointerPick：文本仍对得上时允许恢复一次模型选区，和回车一致。
  if (typed?.melo && !selectMeloMention(typed, pointerPick)) return;
  const canvas = typed?.melo ? null : smartCanvas();
  if (canvas) {
    // 智能文档同理：模型里对不上 @ 关键字就不插。
    if (!insertCanvasLink(canvas, typed, url, title, pointerPick)) return;
  } else {
    if (typed && !typed.melo) {
      armMention(typed, false);
      deleteCapturedMention(typed);
    }
    // 普通文档交给编辑器自己的粘贴入口，它自己拒绝（只读、权限外）就不硬插。
    if (typeof window.pad?.editor?.clipboardManager?.pasteFromDirectCall === "function") {
      pasteLinkDirect(url, title);
    } else {
      insertLinkText(url);
    }
    if (typed?.melo) collapseMeloCaret();
    if (typed && !typed.melo) deleteCapturedMention(typed);
  }
  savedMention = null;
  mentionActive = false;
  dispatchMention({ active: false });
}

window.__WECOM_BETTER__ = "1.1.19";
document.addEventListener(HELLO_EVENT, publish);
document.addEventListener(WEB_LAYOUT_EVENT, onWebLayoutMessage);
document.addEventListener(INSERT_DOC_EVENT, onInsertDoc);
document.addEventListener(PICK_MENTION_EVENT, onPickMention);
document.addEventListener(MENTION_FEATURE_EVENT, onMentionFeatureMessage);
document.addEventListener("selectionchange", scheduleMention);
document.addEventListener("keyup", scheduleMention, true);
document.addEventListener("mouseup", scheduleMention, true);
document.addEventListener("input", scheduleMention, true);
document.addEventListener("compositionend", scheduleMention, true);
window.addEventListener("scroll", scheduleMention, true);
window.addEventListener("resize", scheduleMention);
hookHistory();
bootstrapMarkdownGuard();
publish();
window.setTimeout(primeViewersIfNeeded, 800);
window.setTimeout(primeViewersIfNeeded, 2400);
function mutationFromOurUi(mutation) {
  function ours(node) {
    if (!node) return true;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || el.nodeType !== 1) return true;
    return isOurUi(el);
  }
  if (!ours(mutation.target)) return false;
  return [...mutation.addedNodes, ...mutation.removedNodes].every(ours);
}

new MutationObserver(function (mutations) {
  if (mutations.every(mutationFromOurUi)) return;
  schedulePublish();
}).observe(document.documentElement, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["href", "data-link-href", "data-href"],
});
// 输入本身由 watchEditing 的 onIdle 统一兜底；这里不再按每个键抢一次 80ms 定时器。
document.addEventListener("paste", schedulePublish, true);
window.setInterval(publish, POLL_MS);
