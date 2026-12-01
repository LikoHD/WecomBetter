// 两个 content script world 各自记录输入状态，不改选区，也不拦截编辑器事件。
// 输入结束 500ms 只代表编辑器提交完这一拍；插件自己的采集和 UI 摆放还要再等一段，
// 避免和下一次按键抢同一个任务队列（企微的 Markdown 依赖隐藏输入框逐字 flush）。
export const EDIT_IDLE_MS = 500;
export const UI_IDLE_MS = 1500;

function editorInput(target) {
  const el = target?.nodeType === 1 ? target : target?.parentElement;
  if (!el || el.closest?.("[id^='wxdoc-'], #wxov-float-layer")) return false;
  if (el.id === "melo-hidden-editor") return true;
  // 普通文档的标题输入框不在 #root-editable / .surface 里，但它同样是正文编辑的一部分。
  if (el.closest?.("#melo-doc-title")) return true;
  return Boolean(el.isContentEditable && el.closest?.("#root-editable, #sc-page-content, .surface"));
}

// 当前焦点是否还在正文编辑器里。编辑器打开时会自动把焦点放进隐藏输入框，
// 所以这个判断只用来决定要不要在正文附近插/挪插件节点，不能用来判断“用户在打字”。
export function isEditorFocused() {
  const el = document.activeElement;
  if (!el || el.nodeType !== 1) return false;
  if (el.closest?.("[id^='wxdoc-'], #wxov-float-layer")) return false;
  if (el.id === "melo-hidden-editor") return true;
  if (el.closest?.("#melo-doc-title")) return true;
  return Boolean(el.isContentEditable && el.closest?.("#root-editable, #sc-page-content, .surface"));
}

export function watchEditing({ onIdle, onEdit } = {}) {
  let composing = false;
  let until = 0;
  let lastAt = 0;
  let timer = 0;

  function scheduleIdle() {
    window.clearTimeout(timer);
    timer = 0;
    if (composing) return;
    timer = window.setTimeout(function () {
      timer = 0;
      if (composing) return;
      if (Date.now() < until) scheduleIdle();
      else onIdle?.();
    }, Math.max(0, until - Date.now()));
  }

  function onActivity(event) {
    if (!editorInput(event.target)) return;
    if (event.type === "keydown") {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key?.length !== 1 && !["Backspace", "Delete", "Enter", "Tab"].includes(event.key)) return;
    }
    if (event.type === "compositionstart") composing = true;
    if (event.type === "compositionend" || event.type === "focusout") composing = false;
    lastAt = Date.now();
    until = lastAt + EDIT_IDLE_MS;
    onEdit?.();
    scheduleIdle();
  }

  const events = ["keydown", "beforeinput", "input", "compositionstart", "compositionupdate", "compositionend", "focusout"];
  events.forEach((type) => document.addEventListener(type, onActivity, true));

  return {
    isEditing() {
      return composing || Date.now() < until;
    },
    // 输入法合成中：插件不能往编辑器补 on_input，也不能改段落样式，
    // 否则企微会把正在输入的标题临时按正文渲染，合成结束才恢复。
    isComposing() {
      return composing;
    },
    // 距离最后一次正文输入过去了多久；从未输入过返回 Infinity。
    idleFor() {
      return lastAt ? Date.now() - lastAt : Infinity;
    },
    hasEdited() {
      return lastAt > 0;
    },
    isFocused() {
      return isEditorFocused();
    },
    dispose() {
      window.clearTimeout(timer);
      events.forEach((type) => document.removeEventListener(type, onActivity, true));
    },
  };
}
