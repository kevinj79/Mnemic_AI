const MAX_BYTES = 10 * 1024 * 1024; // 10 MB PDF limit for now

const app = document.getElementById("app");
const wrap = document.getElementById("output-wrap");
const output = document.getElementById("output");
const startStatus = document.getElementById("start-status");
const input = document.getElementById("prompt");
const sendBtn = document.getElementById("send");
const attachBtn = document.getElementById("attach");
const fileInput = document.getElementById("pdf");
const chip = document.getElementById("chip");
const chipName = document.getElementById("chip-name");
const chipRemove = document.getElementById("chip-remove");
const settingsBtn = document.getElementById("open-settings");
const setupForm = document.getElementById("setup-form");
const keyInput = document.getElementById("key");
const modelInput = document.getElementById("model");
const setupError = document.getElementById("setup-error");
const setupSave = document.getElementById("setup-save");
const setupCancel = document.getElementById("setup-cancel");
const sidebar = document.getElementById("sidebar");
const scrim = document.getElementById("scrim");
const chatList = document.getElementById("chat-list");
const toggleSidebarBtn = document.getElementById("toggle-sidebar");
const closeSidebarBtn = document.getElementById("close-sidebar");
const sidebarNewBtn = document.getElementById("sidebar-new");

let attached = null;
let busy = false;
let turnCount = 0;        // finished exchanges in the chat on screen
let currentId = null;     // id of the saved chat on screen, null for a fresh one
let errorEl = null;       // the error message currently shown in the thread, if any
let returnMode = "start"; // where Cancel and a successful settings save send you back to

/* ---------- tiny markdown to HTML converter ---------- */

function escapeHTML(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Escapes first, then adds tags, so the AI's text can never inject HTML.
function inline(s) {
  return escapeHTML(s)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/`(.+?)`/g, "<code>$1</code>");
}

function renderMarkdown(md) {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const lists = []; // currently open lists, innermost last
  let html = "";
  let inCode = false;

  const closeLists = (toIndent = -1) => {
    while (lists.length && lists[lists.length - 1].indent > toIndent) {
      html += `</li></${lists.pop().tag}>`;
    }
  };

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      if (inCode) {
        html += "</code></pre>";
        inCode = false;
      } else {
        closeLists();
        html += "<pre><code>";
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      html += escapeHTML(line) + "\n";
      continue;
    }
    if (!line.trim()) {
      closeLists();
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      closeLists();
      const n = heading[1].length;
      html += `<h${n}>${inline(heading[2])}</h${n}>`;
      continue;
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      closeLists();
      html += "<hr>";
      continue;
    }

    const item = line.match(/^(\s*)([*+-]|\d+[.)])\s+(.*)$/);
    if (item) {
      const indent = item[1].length;
      const tag = /\d/.test(item[2]) ? "ol" : "ul";
      const text = inline(item[3]);
      const top = lists[lists.length - 1];
      if (!top || indent > top.indent) {
        const start = tag === "ol" ? ` start="${parseInt(item[2], 10)}"` : "";
        html += `<${tag}${start}><li>${text}`;
        lists.push({ indent, tag });
      } else {
        closeLists(indent);
        const now = lists[lists.length - 1];
        if (now && now.indent === indent) {
          html += `</li><li>${text}`;
        } else {
          html += `<${tag}><li>${text}`;
          lists.push({ indent, tag });
        }
      }
      continue;
    }

    if (lists.length && /^\s+\S/.test(line)) {
      html += " " + inline(line.trim()); // wrapped continuation of a bullet
      continue;
    }

    closeLists();
    html += `<p>${inline(line)}</p>`;
  }

  if (inCode) html += "</code></pre>";
  closeLists();
  return html;
}

/* ---------- screens ---------- */

function setMode(mode) {
  app.className = mode; // "setup", "start", or "chat"
}

function openSetup(canCancel, currentModel = "") {
  returnMode = app.classList.contains("chat") ? "chat" : "start";
  keyInput.value = "";
  keyInput.placeholder = canCancel ? "Leave blank to keep your current key" : "Paste your key";
  modelInput.value = currentModel;
  setupError.hidden = true;
  setupCancel.hidden = !canCancel;
  setMode("setup");
  keyInput.focus();
}

async function boot() {
  const saved = await window.api.getSettings();
  if (saved.configured) {
    setMode("start");
    input.focus();
  } else {
    openSetup(false);
  }
}

/* ---------- thread helpers ---------- */

const loadingHTML = (label) =>
  `<div class="loading"><span>${label}</span><span class="dots"><i></i><i></i><i></i></span></div>`;

// On the start screen the dots sit under the box. Once chatting, they sit at the bottom of the thread.
function showLoading(label) {
  if (app.classList.contains("start")) {
    startStatus.innerHTML = loadingHTML(label);
    return { remove: () => (startStatus.innerHTML = "") };
  }
  const el = document.createElement("div");
  el.innerHTML = loadingHTML(label);
  output.append(el);
  wrap.scrollTop = wrap.scrollHeight;
  return el;
}

function clearError() {
  errorEl?.remove();
  errorEl = null;
  startStatus.innerHTML = "";
}

function showError(message) {
  clearError();
  if (app.classList.contains("start")) {
    startStatus.innerHTML = `<p class="error">${escapeHTML(message)}</p>`;
    return;
  }
  errorEl = document.createElement("p");
  errorEl.className = "error";
  errorEl.textContent = message;
  output.append(errorEl);
  wrap.scrollTop = wrap.scrollHeight;
}

function addUserMessage(text, fileName) {
  const el = document.createElement("div");
  el.className = "msg user";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  if (fileName) {
    const label = document.createElement("span");
    label.className = "file";
    label.textContent = `Attached: ${fileName}`;
    bubble.append(label);
  }
  bubble.append(document.createTextNode(text || "Summarize this document."));
  el.append(bubble);
  output.append(el);
  return el;
}

function addAIMessage(markdown) {
  const el = document.createElement("div");
  el.className = "msg ai";
  el.innerHTML = renderMarkdown(markdown);
  output.append(el);
  return el;
}

function resetThread() {
  output.innerHTML = "";
  turnCount = 0;
  errorEl = null;
  startStatus.innerHTML = "";
}

function setBusy(value) {
  busy = value;
  sendBtn.disabled = value;
  attachBtn.disabled = value;
  chipRemove.disabled = value;
  sidebarNewBtn.disabled = value;
  settingsBtn.disabled = value;
  flashBtn.disabled = value;
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function clearAttachment() {
  attached = null;
  fileInput.value = ""; // lets you pick the same file again later
  chip.hidden = true;
}

/* ---------- chats and sidebar ---------- */

async function startNewChat({ keepDraft = false } = {}) {
  await window.api.newChat();
  resetThread();
  currentId = null;
  if (!keepDraft) {
    input.value = "";
    clearAttachment();
  }
  setMode("start");
}

async function openChat(id) {
  if (busy) return;
  const chat = await window.api.openChat(id);
  if (!chat) {
    refreshSidebar(); // the file was unreadable or gone, so it drops off the list
    return;
  }
  closeSidebar();
  resetThread();
  for (const m of chat.messages) {
    if (m.role === "user") addUserMessage(m.text, m.file);
    else addAIMessage(m.text);
  }
  turnCount = Math.floor(chat.messages.length / 2);
  currentId = chat.id;
  clearAttachment();
  setMode("chat");
  wrap.scrollTop = wrap.scrollHeight;
  input.focus();
}

async function removeChat(id) {
  if (busy) return;
  if (!confirm("Delete this chat? This can't be undone.")) return;
  await window.api.deleteChat(id);
  if (id === currentId) await startNewChat();
  refreshSidebar();
}

async function refreshSidebar() {
  const chats = await window.api.listChats();
  chatList.innerHTML = "";
  if (!chats.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "No saved chats yet.";
    chatList.append(empty);
    return;
  }
  for (const c of chats) {
    const row = document.createElement("div");
    row.className = "chat-row" + (c.id === currentId ? " active" : "");

    const open = document.createElement("button");
    open.className = "chat-open";
    open.textContent = c.title;
    open.title = c.title;
    open.addEventListener("click", () => openChat(c.id));

    const del = document.createElement("button");
    del.className = "chat-delete";
    del.textContent = "×";
    del.setAttribute("aria-label", "Delete chat");
    del.addEventListener("click", () => removeChat(c.id));

    row.append(open, del);
    chatList.append(row);
  }
}

function openSidebar() {
  refreshSidebar();
  refreshDecks();
  sidebar.classList.add("open");
  scrim.classList.add("open");
}

function closeSidebar() {
  sidebar.classList.remove("open");
  scrim.classList.remove("open");
}

toggleSidebarBtn.addEventListener("click", () => {
  if (sidebar.classList.contains("open")) closeSidebar();
  else openSidebar();
});
closeSidebarBtn.addEventListener("click", closeSidebar);
scrim.addEventListener("click", closeSidebar);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeSidebar();
});

sidebarNewBtn.addEventListener("click", async () => {
  if (busy) return;
  closeSidebar();
  await startNewChat();
  input.focus();
});

/* ---------- sending ---------- */

async function submit() {
  if (busy) return;
  if (flashMode) return submitFlashcards();
  const text = input.value.trim();
  if (!text && !attached) return;

  const file = attached;
  setBusy(true);

  // Attaching a PDF to a conversation that's already going starts a new chat.
  if (file && turnCount > 0) await startNewChat({ keepDraft: true });
  clearError();

  const userEl = addUserMessage(text, file?.name);
  const loadingEl = showLoading(file ? "Reading your PDF" : "Thinking");

  // On failure the question disappears again and your text stays in the box, so you can just resend.
  const fail = (message) => {
    loadingEl.remove();
    userEl.remove();
    if (turnCount === 0) setMode("start"); // nothing saved yet, so go back to the start screen
    showError(message);
  };

  try {
    const pdf = file ? await fileToBase64(file) : null;
    const result = await window.api.askAI({ prompt: text, pdf, fileName: file?.name });

    if (result && result.ok) {
      loadingEl.remove();
      addAIMessage(result.text);
      turnCount += 1;
      currentId = result.id;
      input.value = "";
      clearAttachment();
      if (!app.classList.contains("chat")) setMode("chat");
      userEl.scrollIntoView({ block: "start" }); // question at the top, answer right below it
    } else {
      fail(result?.error ?? "Something went wrong. Try again.");
    }
  } catch (err) {
    fail(err.message);
  } finally {
    setBusy(false);
    input.focus();
  }
}

/* ---------- events ---------- */

attachBtn.addEventListener("click", () => fileInput.click());

fileInput.addEventListener("change", () => {
  const file = fileInput.files[0];
  if (!file) return;
  if (file.size > MAX_BYTES) {
    clearAttachment();
    showError("That file is over 10 MB. Try a smaller one.");
    return;
  }
  attached = file;
  chipName.textContent = file.name;
  chip.hidden = false;
  clearError();
});

chipRemove.addEventListener("click", clearAttachment);

sendBtn.addEventListener("click", submit);
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit();
  }
});

settingsBtn.addEventListener("click", async () => {
  if (busy) return;
  const saved = await window.api.getSettings();
  openSetup(true, saved.model);
});

setupCancel.addEventListener("click", () => setMode(returnMode));

setupForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  setupSave.disabled = true;
  setupSave.textContent = "Checking...";
  setupError.hidden = true;

  const result = await window.api.saveSettings({ key: keyInput.value, model: modelInput.value });

  setupSave.disabled = false;
  setupSave.textContent = "Continue";
  if (result && result.ok) {
    keyInput.value = "";
    setMode(returnMode);
    input.focus();
  } else {
    setupError.textContent = result?.error ?? "Something went wrong. Try again.";
    setupError.hidden = false;
  }
});

boot();