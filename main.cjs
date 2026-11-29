const { app, BrowserWindow, ipcMain, safeStorage } = require("electron");
const { randomUUID } = require("crypto");
const path = require("path");
const fs = require("fs");

const API_ROOT = "https://generativelanguage.googleapis.com/v1beta";
const MODEL_PATTERN = /^gemini-[a-z0-9]+([.-][a-z0-9]+)*$/i;
const MAX_MESSAGES = 20; // recent messages sent to the AI. The saved transcript keeps everything.

const STUDY_RULES =
  "You are Mnemic, a study assistant. The user is studying the attached document. Base your answers on it and don't add information that isn't in it. If the user asks about something the document doesn't cover, say so. Unless the user asks for a different format, use clear headers and bullet points.";

/* ---------- saved chats ---------- */

const chatsDir = () => path.join(app.getPath("userData"), "chats");
const chatFile = (id) => path.join(chatsDir(), `${id}.json`);
const pdfFile = (id) => path.join(chatsDir(), `${id}.pdf`);

// The window sends us chat ids, so only accept the exact shape we generate.
const isValidId = (id) => typeof id === "string" && /^[0-9a-f-]{36}$/.test(id);

function newBlankChat() {
  return {
    id: randomUUID(),
    title: "New chat",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    pdfName: null,
    messages: [], // { role: "user" | "model", text, file? }
  };
}

// The chat on screen. A blank chat isn't saved to disk until it gets its first answer.
let current = newBlankChat();

// Write to a temp file, then rename, so a crash mid-save can't leave a half-written file.
function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function listChats() {
  let files = [];
  try {
    files = fs.readdirSync(chatsDir()).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const chats = [];
  for (const f of files) {
    try {
      const chat = JSON.parse(fs.readFileSync(path.join(chatsDir(), f), "utf8"));
      chats.push({ id: f.slice(0, -5), title: chat.title, updatedAt: chat.updatedAt });
    } catch {
      // skip anything unreadable
    }
  }
  return chats.sort((a, b) => b.updatedAt - a.updatedAt);
}

function readPdf(chat) {
  if (!chat.pdfName) return null;
  try {
    return fs.readFileSync(pdfFile(chat.id)).toString("base64");
  } catch {
    return null;
  }
}

function trim(turns) {
  const kept = [...turns];
  while (kept.length > MAX_MESSAGES) kept.splice(0, 2); // drop the oldest exchange
  return kept;
}

function makeTitle(typed, pdfName) {
  const base = pdfName ? pdfName.replace(/\.pdf$/i, "") : typed;
  const clean = base.replace(/\s+/g, " ").trim();
  if (!clean) return "New chat";
  return clean.length > 50 ? `${clean.slice(0, 50)}...` : clean;
}

ipcMain.handle("new-chat", () => {
  current = newBlankChat();
  return true;
});

ipcMain.handle("list-chats", () => listChats());

ipcMain.handle("open-chat", (event, id) => {
  if (!isValidId(id)) return null;
  try {
    const chat = JSON.parse(fs.readFileSync(chatFile(id), "utf8"));
    current = chat;
    return { id: chat.id, messages: chat.messages };
  } catch {
    return null;
  }
});

ipcMain.handle("delete-chat", (event, id) => {
  if (!isValidId(id)) return false;
  for (const file of [chatFile(id), pdfFile(id)]) {
    try {
      fs.unlinkSync(file);
    } catch {
      // already gone
    }
  }
  if (current.id === id) current = newBlankChat();
  return true;
});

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

async function callGemini(turns, pdf, { system = pdf ? STUDY_RULES : null, json = false, timeoutMs = 120000 } = {}) {
  const settings = loadSettings();
  if (!settings) return { ok: false, error: "No API key saved yet. Open Settings to add one." };

  const contents = turns.map((t) => ({ role: t.role, parts: [{ text: t.text }] }));
  // The PDF rides on the very first message, so it sits at the start of every request.
  if (pdf) contents[0].parts.unshift({ inline_data: { mime_type: "application/pdf", data: pdf } });

  const body = { contents };
  if (system) body.system_instruction = { parts: [{ text: system }] };
  if (json) body.generationConfig = { responseMimeType: "application/json" };

  try {
    const res = await fetch(`${API_ROOT}/models/${settings.model}:generateContent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": settings.key,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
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
      error:
        err.name === "TimeoutError"
          ? "The request timed out. The PDF may be large or dense, or the model may be busy. Try a smaller PDF or a faster model in Settings."
          : `Network error: ${err.message}`,
    };
  }
}

ipcMain.handle("ask-ai", async (event, { prompt, pdf, fileName }) => {
  const typed = String(prompt ?? "").trim();
  const userText = typed || "Summarize this document.";

  // Safety net, a new PDF always means a new chat.
  if (pdf && current.messages.length > 0) current = newBlankChat();
  const chat = current;

  const activePdf = pdf || readPdf(chat);
  const turns = [
    ...chat.messages.map((m) => ({ role: m.role, text: m.text })),
    { role: "user", text: userText },
  ];

  const result = await callGemini(trim(turns), activePdf);
  if (!result.ok) return result; // a failed request changes nothing

  const name = fileName || "document.pdf";
  chat.messages.push(
    { role: "user", text: userText, ...(pdf ? { file: name } : {}) },
    { role: "model", text: result.text }
  );
  if (pdf) chat.pdfName = name;
  if (chat.messages.length === 2) chat.title = makeTitle(typed, pdf ? name : null);
  chat.updatedAt = Date.now();

  try {
    if (pdf) writeAtomic(pdfFile(chat.id), Buffer.from(pdf, "base64"));
    writeAtomic(chatFile(chat.id), JSON.stringify(chat));
  } catch (err) {
    console.error("Couldn't save chat:", err); // you still get your answer, it just won't be saved
  }

  return { ...result, id: chat.id };
});

/* ---------- flashcard decks ---------- */

const decksDir = () => path.join(app.getPath("userData"), "decks");
const deckFile = (id) => path.join(decksDir(), `${id}.json`);

const FLASHCARD_RULES = `You make study flashcards from the attached document.
The user will tell you what to focus on. Use only information found in the document.

Reply with JSON only, shaped exactly like this:
{"title": "short deck title", "cards": [{"front": "...", "back": "..."}]}

Guidelines
- Make roughly 10 to 20 cards, fewer if the document doesn't support that many. Never pad.
- Plain text only, no markdown and no asterisks.
- Keep fronts short, a term, a name, or a short question. Keep backs concise but complete enough to study from.
- Vocabulary or terms, put the term on the front and its definition on the back.
- Language material, the user will give a level such as A1, A2, B1, or HSK 3. Pick words from the text that match that level or sit slightly above it. Put the word in its dictionary form on the front, written in the language's normal script. On the back, use separate lines in this order. First the pronunciation, then the English meaning, then one short example sentence in the original language, then that sentence's pronunciation. Pronunciation means pinyin with tone marks for Chinese (like nǐ hǎo, never tone numbers), romaji for Japanese, Revised Romanization for Korean, and a Latin-letter transliteration for other languages that don't use the Latin alphabet, such as Russian, Arabic, Hindi, or Thai. For languages written in the Latin alphabet, such as Spanish, French, or German, skip the pronunciation lines unless the user asks for them. If the user asks for a specific system, such as IPA or zhuyin, use that instead. Separate the lines with a line break inside the back text.
- History, when the focus is events, acts, or laws, put the name (or a question like "What did the X Act do?") on the front, and the key facts and the date on the back.
- How things work, such as drugs, body systems, or processes, put the name or a short question on the front and what it does on the back.`;

// Turns the AI's reply into a clean list of cards, or null if it isn't usable.
function parseDeck(text) {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let data;
  try {
    data = JSON.parse(cleaned);
  } catch {
    return null;
  }
  const list = Array.isArray(data) ? data : data?.cards;
  if (!Array.isArray(list)) return null;

  const cards = list
    .map((c) => ({ front: String(c?.front ?? "").trim(), back: String(c?.back ?? "").trim() }))
    .filter((c) => c.front && c.back)
    .slice(0, 100);
  if (!cards.length) return null;

  return { title: String(data?.title ?? "").trim(), cards };
}

ipcMain.handle("generate-flashcards", async (event, { pdf, fileName, focus }) => {
  const note = String(focus ?? "").trim();
  if (!pdf) return { ok: false, error: "Flashcards need a PDF. Attach one first." };
  if (!note) return { ok: false, error: "Add a short note on what to focus on." };

  const result = await callGemini(
    [{ role: "user", text: `Focus for these flashcards: ${note}` }],
    pdf,
    { system: FLASHCARD_RULES, json: true, timeoutMs: 300000 }
  );
  if (!result.ok) return result;

  const parsed = parseDeck(result.text);
  if (!parsed) return { ok: false, error: "The AI's reply wasn't in the expected format. Try again." };

  const source = fileName || "document.pdf";
  const deck = {
    id: randomUUID(),
    title: parsed.title || source.replace(/\.pdf$/i, ""),
    focus: note,
    source,
    createdAt: Date.now(),
    cards: parsed.cards,
  };

  try {
    writeAtomic(deckFile(deck.id), JSON.stringify(deck));
  } catch (err) {
    console.error("Couldn't save deck:", err); // you still get the cards, they just won't be saved
  }
  return { ok: true, deck };
});

ipcMain.handle("list-decks", () => {
  let files = [];
  try {
    files = fs.readdirSync(decksDir()).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const decks = [];
  for (const f of files) {
    try {
      const deck = JSON.parse(fs.readFileSync(path.join(decksDir(), f), "utf8"));
      decks.push({ id: f.slice(0, -5), title: deck.title, count: deck.cards.length, createdAt: deck.createdAt });
    } catch {
      // skip anything unreadable
    }
  }
  return decks.sort((a, b) => b.createdAt - a.createdAt);
});

ipcMain.handle("open-deck", (event, id) => {
  if (!isValidId(id)) return null;
  try {
    return JSON.parse(fs.readFileSync(deckFile(id), "utf8"));
  } catch {
    return null;
  }
});

ipcMain.handle("delete-deck", (event, id) => {
  if (!isValidId(id)) return false;
  try {
    fs.unlinkSync(deckFile(id));
  } catch {
    // already gone
  }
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

app.whenReady().then(() => {
  console.log("Data folder:", app.getPath("userData"));
  createWindow();
});