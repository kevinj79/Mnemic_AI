const { app, BrowserWindow, ipcMain, safeStorage } = require("electron");
const path = require("path");
const fs = require("fs");

const API_ROOT = "https://generativelanguage.googleapis.com/v1beta";
const MODEL_PATTERN = /^gemini-[a-z0-9]+([.-][a-z0-9]+)*$/i;
const MAX_MESSAGES = 20; // 10 back-and-forth exchanges kept in memory

const STUDY_RULES =
  "You are Mnemic, a study assistant. The user is studying the attached document. Base your answers on it and don't add information that isn't in it. If the user asks about something the document doesn't cover, say so. Unless the user asks for a different format, use clear headers and bullet points.";

/* ---------- conversation memory (lives only while the app is open) ---------- */

let doc = null;   // base64 of the PDF being studied
let history = []; // plain text turns, { role: "user" | "model", text }

function trim(turns) {
  const kept = [...turns];
  while (kept.length > MAX_MESSAGES) kept.splice(0, 2); // drop the oldest exchange
  return kept;
}

/* ---------- saved settings (key + model) ---------- */

const settingsPath = () => path.join(app.getPath("userData"), "settings.json");

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath(), "utf8"));
    const key = raw.encrypted
      ? safeStorage.decryptString(Buffer.from(raw.key, "base64"))
      : raw.key;
    return key && raw.model ? { key, model: raw.model } : null;
  } catch {
    return null;
  }
}

function saveSettings({ key, model }) {
  const encrypted = safeStorage.isEncryptionAvailable();
  const stored = encrypted ? safeStorage.encryptString(key).toString("base64") : key;
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify({ model, key: stored, encrypted }), { mode: 0o600 });
}

// The window only ever learns whether a key exists and which model is set, never the key itself.
ipcMain.handle("get-settings", () => {
  const saved = loadSettings();
  return { configured: Boolean(saved), model: saved?.model ?? "" };
});

ipcMain.handle("save-settings", async (event, payload) => {
  const existing = loadSettings();
  const key = String(payload?.key ?? "").trim() || existing?.key || "";
  const model = String(payload?.model ?? "").trim();

  if (!key) return { ok: false, error: "Paste your API key to continue." };
  if (!MODEL_PATTERN.test(model)) {
    return {
      ok: false,
      error: "Model names start with gemini- (like gemini-xxx-xxx). Copy it exactly from AI Studio.",
    };
  }

  try {
    const res = await fetch(`${API_ROOT}/models/${model}`, {
      headers: { "x-goog-api-key": key },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 404) {
      return { ok: false, error: "Google doesn't recognize that model name. Check it against the picker in AI Studio." };
    }
    if ([400, 401, 403].includes(res.status)) {
      return { ok: false, error: "Google rejected that API key. Make sure you copied all of it." };
    }
  } catch {
    return { ok: false, error: "Couldn't reach Google to check your key. Check your connection and try again." };
  }

  saveSettings({ key, model });
  return { ok: true };
});

/* ---------- talking to Gemini ---------- */

async function callGemini(turns, pdf) {
  const settings = loadSettings();
  if (!settings) return { ok: false, error: "No API key saved yet. Open Settings to add one." };

  const contents = turns.map((t) => ({ role: t.role, parts: [{ text: t.text }] }));
  // The PDF rides on the very first message, so it sits at the start of every request.
  if (pdf) contents[0].parts.unshift({ inline_data: { mime_type: "application/pdf", data: pdf } });

  const body = { contents };
  if (pdf) body.system_instruction = { parts: [{ text: STUDY_RULES }] };

  try {
    const res = await fetch(`${API_ROOT}/models/${settings.model}:generateContent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": settings.key,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    });
    const data = await res.json();
    if (!res.ok) {
      return { ok: false, error: `Error ${res.status}: ${data.error?.message ?? "unknown"}` };
    }
    const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("");
    return text ? { ok: true, text } : { ok: false, error: "The AI returned no text." };
  } catch (err) {
    return {
      ok: false,
      error: err.name === "TimeoutError" ? "The request timed out. Try again." : `Network error: ${err.message}`,
    };
  }
}

ipcMain.handle("ask-ai", async (event, { prompt, pdf }) => {
  const userText = String(prompt ?? "").trim() || "Summarize this document.";
  const activeDoc = pdf || doc;
  const earlier = pdf ? [] : history; // a new PDF starts a fresh conversation
  const turns = [...earlier, { role: "user", text: userText }];

  const result = await callGemini(turns, activeDoc);

  // Only remember the exchange if it worked, so a failed request leaves nothing half-saved.
  if (result.ok) {
    doc = activeDoc;
    history = trim([...turns, { role: "model", text: result.text }]);
  }
  return result;
});

ipcMain.handle("reset-chat", () => {
  doc = null;
  history = [];
  return true;
});

/* ---------- window ---------- */

function createWindow() {
  const win = new BrowserWindow({
    width: 1000,
    height: 760,
    minWidth: 380,
    minHeight: 420,
    webPreferences: { preload: path.join(__dirname, "preload.cjs") },
  });
  win.loadFile("index.html");
}

app.whenReady().then(createWindow);
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});