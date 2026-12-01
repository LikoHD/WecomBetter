import { asMs, fetchCreatorAvatar } from "./search.js";
import { watchEditing, UI_IDLE_MS } from "./editing.js";
import { DOC_META_ROOT_ID, FLOAT_LAYER_ID, copyText, isDocDetailPage, parseDocPath } from "./shared.js";

const ui = {
  signature: "",
  mode: "",
  tipTimer: 0,
  docId: "",
  meta: null,
  root: null,
  parts: null,
  deferred: null,
};

let deferTimer = 0;

function flushDeferred() {
  if (!ui.deferred) return;
  const deferred = ui.deferred;
  ui.deferred = null;
  if (parseDocPath(location.pathname)?.id === deferred.docId) renderDocMeta(deferred.meta);
}

const editing = watchEditing({
  onIdle() {
    if (!ui.deferred) return;
    // 输入停 500ms 只是编辑器提交完，插件还要再等一段安静期才动标题附近的节点。
    const wait = UI_IDLE_MS - editing.idleFor();
    if (wait > 0) {
      if (!deferTimer) {
        deferTimer = window.setTimeout(function () {
          deferTimer = 0;
          flushDeferred();
        }, wait);
      }
      return;
    }
    flushDeferred();
  },
});

const CANVAS_GAP = 8;
const META_FALLBACK_H = 26;

const avatarCache = new Map();
let avatarFetching = "";

export function formatPrettyDate(ts) {
  const ms = asMs(ts);
  if (!ms) return "";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diff = Math.round((start - day) / 86400000);
  if (diff === 0) return "今天";
  if (diff === 1) return "昨天";
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

function letterOf(name) {
  return String(name || "?")
    .trim()
    .slice(0, 1)
    .toUpperCase();
}

function fallbackNode(name) {
  const span = document.createElement("span");
  span.className = "wxdm-fallback";
  span.textContent = letterOf(name);
  return span;
}

function avatarNode(meta) {
  if (!meta.avatar) return fallbackNode(meta.name);
  const img = document.createElement("img");
  img.className = "wxdm-photo";
  img.src = meta.avatar;
  img.alt = "";
  img.referrerPolicy = "no-referrer";
  img.addEventListener("error", function () {
    img.replaceWith(fallbackNode(meta.name));
  });
  return img;
}

function ensureTipLayer() {
  let layer = document.getElementById(FLOAT_LAYER_ID);
  if (!layer) {
    layer = document.createElement("div");
    layer.id = FLOAT_LAYER_ID;
    document.body.appendChild(layer);
  }
  return layer;
}

function hideTip() {
  clearTimeout(ui.tipTimer);
  document.querySelector(`#${FLOAT_LAYER_ID} .wxdm-tip`)?.remove();
}

function showTip(anchor, id) {
  if (!id) return;
  const layer = ensureTipLayer();
  layer.querySelector(".wxdm-tip")?.remove();
  const card = document.createElement("div");
  card.className = "wxov-card wxdm-tip";
  const text = document.createElement("span");
  text.className = "wxov-tip-id";
  text.textContent = id;
  card.appendChild(text);
  layer.appendChild(card);
  const rect = anchor.getBoundingClientRect();
  card.style.left = `${rect.left + rect.width / 2}px`;
  card.style.top = `${rect.bottom + 8}px`;
}

async function copyId(id, anchor) {
  if (!id) return;
  const ok = await copyText(id);
  if (ok) showTip(anchor, id);
  clearTimeout(ui.tipTimer);
  ui.tipTimer = window.setTimeout(hideTip, 1400);
}

function bindAvatar(btn) {
  btn.addEventListener("mouseenter", function () {
    showTip(btn, btn.dataset.id);
  });
  btn.addEventListener("focus", function () {
    showTip(btn, btn.dataset.id);
  });
  btn.addEventListener("mouseleave", hideTip);
  btn.addEventListener("blur", hideTip);
  btn.addEventListener("click", function (event) {
    event.preventDefault();
    event.stopPropagation();
    copyId(btn.dataset.id, btn);
  });
}

function findSmartTitle() {
  const title = document.querySelector(
    "#root-editable .sc-text-input-content, #sc-page-content .sc-text-input-content, #root-editable .textInput__pIjhc, #sc-page-content .textInput__pIjhc"
  );
  if (!title || title.closest(`#${DOC_META_ROOT_ID}`)) return null;
  // 只用标题文字定位。根据兄弟节点高度向上找容器，会在编辑器重绘时选到不同层级。
  return title;
}

function dropExtraMeta(keep) {
  document.querySelectorAll(`#${DOC_META_ROOT_ID}`).forEach(function (el) {
    if (el !== keep) el.remove();
  });
}

function attachToHtml(root) {
  if (root.parentElement !== document.documentElement) {
    document.documentElement.appendChild(root);
  }
  dropExtraMeta(root);
}

function keepLastPlace(root, mode) {
  if (!root || ui.mode !== mode || !document.documentElement.contains(root)) return false;
  return mode !== "doc" || root.style.position === "fixed" || root.style.position === "absolute";
}

function parkPending(root) {
  attachToHtml(root);
  root.setAttribute("data-pending", "1");
}

function markPlaced(root, mode) {
  root.removeAttribute("data-pending");
  ui.mode = mode;
  return true;
}

function hasDocPages() {
  return Boolean(document.querySelector(".melo-page-container-view, .melo-page-main-view"));
}

// 画布文档真正稳定的容器：.melo-doc-view 是所有分页的共同父节点，滚动时不会被虚拟化
// 回收，也不裁剪子元素（page-0 自身是 overflow:hidden 且会被复用成 page-2/page-3）。
function findDocCanvas() {
  const view = document.querySelector(".melo-doc-view");
  if (!view) return null;
  const rect = view.getBoundingClientRect();
  return rect.width > 40 ? view : null;
}

function findDocTitleAnchor() {
  const input = document.getElementById("melo-doc-title");
  if (input && !input.closest("#workbench-titlebar")) {
    const rect = input.getBoundingClientRect();
    if (rect.width > 40 && rect.height > 16 && rect.top > 70) return { el: input, mode: "text" };
  }
  const canvas = findDocCanvas();
  if (canvas) {
    // 画布文档：以首页第一段的段落框作为标题锚点，只用来量位置；
    // 元信息本身必须挂在编辑器 DOM 之外，否则会触发编辑器的
    // ResizeObserver / MutationObserver，输入时反复重排（标题格式就会抖）。
    const page = canvas.querySelector(".melo-page-container-view.page-0");
    const para = page?.querySelector(".paragraph-drag-cover");
    if (para) return { el: para, mode: "canvas" };
    return { el: canvas, mode: "canvas" };
  }
  if (hasDocPages()) return null;
  if (input) return { el: input, mode: "bar" };
  return null;
}

function contentFloor() {
  const content = document.getElementById("workbench-content-container");
  if (content) return content.getBoundingClientRect().top + 8;
  const bar = document.getElementById("workbench-titlebar");
  return (bar?.getBoundingClientRect().bottom || 0) + 8;
}

function alignDocOverlay(root, anchor) {
  const title = anchor?.el || anchor;
  const mode = anchor?.mode || "text";
  const rect = title.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (mode === "canvas") {
    // 画布文档只拿标题段落的位置当锚点，元信息本身挂在编辑器 DOM 之外用 fixed 跟随。
    // 以前把节点 absolute 塞进 .melo-doc-view，输入时编辑器会因为它反复重排，
    // 控制台报 ResizeObserver loop，标题样式也会跟着抖。
    const floor = contentFloor();
    if (rect.bottom <= floor || rect.top >= window.innerHeight) return false;
    root.dataset.mode = "doc";
    root.style.position = "fixed";
    root.style.width = "max-content";
    root.style.zIndex = "200";
    attachToHtml(root);
    const height = root.offsetHeight || META_FALLBACK_H;
    const top = Math.round(rect.top - height - CANVAS_GAP);
    // 标题上方没有足够留白时宁可不显示，也不要压在标题上。
    if (top < floor) return false;
    const left = Math.max(8, Math.round(rect.left));
    root.style.left = `${left}px`;
    root.style.top = `${top}px`;
    root.style.maxWidth = `${Math.max(280, Math.round(window.innerWidth - left - 24))}px`;
    dropExtraMeta(root);
    return true;
  }
  // 以下是非画布（浮层）路径才用的定位；画布路径已在上面 return，不必付这几次强制重排。
  const floor = contentFloor();
  const left = Math.round(rect.left);
  let top = Math.round(Math.max(floor, rect.bottom + 8));
  if (mode === "bar") {
    top = Math.round(Math.max(floor + 152, rect.bottom + 10));
  }
  root.dataset.mode = "doc";
  root.style.position = "fixed";
  root.style.left = `${left}px`;
  root.style.top = `${top}px`;
  root.style.width = "max-content";
  root.style.maxWidth = `${Math.max(280, Math.round(window.innerWidth - left - 24))}px`;
  root.style.zIndex = "200";
  attachToHtml(root);
  return true;
}

function alignSmartpage(root, title) {
  const rect = title.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const scroll = document.getElementById("sc-scroll-container");
  const viewport = scroll?.getBoundingClientRect();
  const floor = Math.max(contentFloor(), viewport?.top || 0);
  const bottom = Math.min(window.innerHeight, viewport?.bottom ?? window.innerHeight);
  const left = Math.max(8, viewport?.left || 0, rect.left);
  const right = Math.min(window.innerWidth - 8, viewport?.right ?? window.innerWidth, rect.right);
  if (right - left < 40 || rect.top >= bottom || rect.bottom <= floor) return false;

  // 元信息必须在编辑器管理的 DOM 之外。即使 contenteditable=false，插进块列表仍会
  // 改变原生节点索引、触发编辑器 MutationObserver，并在选区附近增加额外的文本节点。
  // 固定定位跟随标题，只占用已有的上方留白，不修改正文节点、样式或块间距。
  root.dataset.mode = "smartpage";
  root.style.position = "fixed";
  root.style.left = `${left}px`;
  root.style.width = "max-content";
  root.style.maxWidth = `${right - left}px`;
  root.style.zIndex = "200";
  attachToHtml(root);
  const height = root.offsetHeight || META_FALLBACK_H;
  const top = rect.top - height - CANVAS_GAP;
  // 标题滚出可见区域或上方没有足够留白时隐藏，不能卡在工具栏下盖住正在编辑的块。
  if (top < floor) return false;
  root.style.top = `${top}px`;
  return true;
}

export function placeDocMeta(root) {
  if (!root) return false;
  if (editing.isEditing() || editing.idleFor() < UI_IDLE_MS) return false;
  const kind = parseDocPath(location.pathname)?.kind || "";
  if (kind === "smartpage") {
    const title = findSmartTitle();
    if (title && alignSmartpage(root, title)) {
      return markPlaced(root, "smartpage");
    }
    // 标题可能在页面切换或虚拟化时消失，旧坐标不能继续显示在正文上。
    parkPending(root);
    return false;
  }

  const title = findDocTitleAnchor();
  if (title && alignDocOverlay(root, title)) return markPlaced(root, "doc");
  // 画布容器还没渲染出来：保留上次位置或停放，等它就位再插回去。
  if (keepLastPlace(root, "doc")) return true;
  parkPending(root);
  return false;
}

function heldRoot() {
  return document.getElementById(DOC_META_ROOT_ID) || ui.root;
}

function ensureRoot() {
  let root = heldRoot();
  if (!root) {
    root = document.createElement("div");
    root.id = DOC_META_ROOT_ID;
    root.setAttribute("data-empty", "1");
    root.setAttribute("contenteditable", "false");
  }
  ui.root = root;
  dropExtraMeta(root);
  return root;
}

function makeSep(extraClass) {
  const sep = document.createElement("span");
  sep.className = `wxdm-sep ${extraClass}`;
  sep.setAttribute("aria-hidden", "true");
  sep.textContent = "|";
  return sep;
}

function buildRow() {
  const row = document.createElement("div");
  row.className = "wxdm-row";

  const person = document.createElement("span");
  person.className = "wxdm-person";
  const face = document.createElement("button");
  face.type = "button";
  face.className = "wxdm-avatar";
  face.setAttribute("aria-label", "复制创建人 Id");
  bindAvatar(face);
  const name = document.createElement("span");
  name.className = "wxdm-name";
  person.append(face, name);

  const updated = document.createElement("span");
  updated.className = "wxdm-time wxdm-updated";
  const created = document.createElement("span");
  created.className = "wxdm-time wxdm-created";
  const sepUpdated = makeSep("wxdm-sep-updated");
  const sepCreated = makeSep("wxdm-sep-created");

  row.append(person, sepUpdated, updated, sepCreated, created);
  return { row, person, face, name, updated, created, sepUpdated, sepCreated };
}

function ensureParts(root) {
  if (ui.parts && root.contains(ui.parts.row)) return ui.parts;
  const parts = buildRow();
  root.replaceChildren(parts.row);
  ui.parts = parts;
  return parts;
}

function patchAvatar(face, meta) {
  const img = face.querySelector(".wxdm-photo");
  const fallback = face.querySelector(".wxdm-fallback");
  if (meta.avatar) {
    if (img) {
      if (img.getAttribute("src") !== meta.avatar) img.src = meta.avatar;
      return;
    }
    face.replaceChildren(avatarNode(meta));
    return;
  }
  const letter = letterOf(meta.name);
  if (fallback) {
    if (fallback.textContent !== letter) fallback.textContent = letter;
    return;
  }
  face.replaceChildren(fallbackNode(meta.name));
}

function fill(root, meta) {
  const parts = ensureParts(root);
  const hasPerson = Boolean(meta.name || meta.avatar);
  const updated = formatPrettyDate(meta.updatedAt);
  const created = formatPrettyDate(meta.createdAt);

  parts.person.hidden = !hasPerson;
  if (hasPerson) {
    patchAvatar(parts.face, meta);
    parts.face.dataset.id = meta.name || "";
    parts.face.setAttribute("aria-label", meta.name ? `复制 ${meta.name}` : "复制创建人 Id");
    parts.name.textContent = meta.name || "";
    parts.name.hidden = !meta.name;
  }

  parts.updated.textContent = updated ? `最近编辑 ${updated}` : "";
  parts.created.textContent = created ? `创建于 ${created}` : "";
  parts.updated.hidden = !updated;
  parts.created.hidden = !created;
  parts.sepUpdated.hidden = !(hasPerson && updated);
  parts.sepCreated.hidden = !((hasPerson || updated) && created);
  root.setAttribute("data-empty", hasPerson || updated || created ? "0" : "1");
}

function hasPaint(meta) {
  return Boolean(meta && (meta.name || meta.createdAt || meta.updatedAt));
}

function metaSignature(meta) {
  return `${meta.name}\t${meta.avatar}\t${meta.createdAt}\t${meta.updatedAt}`;
}

function mergeMeta(prev, next) {
  if (!next || typeof next !== "object") return prev;
  if (!prev) return next;
  return {
    name: next.name || prev.name,
    avatar: next.avatar || prev.avatar,
    createdAt: next.createdAt || prev.createdAt,
    updatedAt: next.updatedAt || prev.updatedAt,
    creatorVid: next.creatorVid || prev.creatorVid,
  };
}

function ensureCreatorAvatar(meta) {
  const vid = String(meta?.creatorVid || "").trim();
  const name = String(meta?.name || "").trim();
  const key = vid || name;
  if (!key || meta?.avatar || !ui.docId) return;
  if (avatarCache.has(key)) {
    const url = avatarCache.get(key);
    if (url) renderDocMeta({ avatar: url });
    return;
  }
  if (avatarFetching === key) return;
  avatarFetching = key;
  const docId = ui.docId;
  fetchCreatorAvatar(docId, vid, name)
    .then(function (url) {
      avatarCache.set(key, url || "");
      if (url && ui.docId === docId) renderDocMeta({ avatar: url });
    })
    .catch(function () {
      avatarCache.set(key, "");
    })
    .then(function () {
      if (avatarFetching === key) avatarFetching = "";
    });
}

export function unmountDocMeta() {
  hideTip();
  heldRoot()?.remove();
  ui.signature = "";
  ui.mode = "";
  ui.docId = "";
  ui.meta = null;
  ui.root = null;
  ui.parts = null;
  ui.deferred = null;
  window.clearTimeout(deferTimer);
  deferTimer = 0;
}

export function renderDocMeta(meta) {
  if (!isDocDetailPage()) {
    unmountDocMeta();
    return;
  }

  const docId = parseDocPath(location.pathname)?.id || "";
  // 头像请求的异步回调也会直接渲染，不能绕过 content.js 的输入保护。
  // 和正文采集一样，等插件安静期过去再动标题附近的节点。
  if (editing.isEditing() || editing.idleFor() < UI_IDLE_MS) {
    const previous = ui.deferred?.docId === docId ? ui.deferred.meta : null;
    ui.deferred = { docId, meta: mergeMeta(previous, meta) };
    return;
  }
  const existing = heldRoot();
  if (ui.docId && ui.docId !== docId) {
    ui.meta = null;
    ui.signature = "";
    ui.mode = "";
    if (existing) existing.setAttribute("data-empty", "1");
  }
  ui.docId = docId;

  const next = mergeMeta(ui.meta, meta);
  if (!hasPaint(next)) {
    if (existing) placeDocMeta(existing);
    return;
  }

  const root = ensureRoot();
  ui.meta = next;
  const signature = metaSignature(next);
  if (signature !== ui.signature || !ui.parts || !root.contains(ui.parts.row)) {
    ui.signature = signature;
    fill(root, next);
  }
  placeDocMeta(root);
  ensureCreatorAvatar(next);
}
