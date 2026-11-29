/* Flashcards. The Flashcard mode on the composer, the card viewer, and the saved deck list.
   This file loads after renderer.js and shares its top-level names (app, input, setMode, and so on). */

const flashBtn = document.getElementById("flash-btn");
const flashHint = document.getElementById("fc-hint");
const deckList = document.getElementById("deck-list");
const deckBackBtn = document.getElementById("deck-back");
const deckTitleEl = document.getElementById("deck-title");
const deckFocusEl = document.getElementById("deck-focus");
const deckCountEl = document.getElementById("deck-count");
const cardEl = document.getElementById("card");
const cardFront = document.getElementById("card-front");
const cardBack = document.getElementById("card-back");
const prevBtn = document.getElementById("prev");
const nextBtn = document.getElementById("next");
const shuffleBtn = document.getElementById("shuffle");

const NORMAL_PLACEHOLDER = input.placeholder;

let flashMode = false;
let currentDeckId = null;
let cardOrder = []; // the cards as currently shown, possibly shuffled
let cardIndex = 0;

/* ---------- Flashcard mode on the composer ---------- */

function setFlashMode(on) {
  flashMode = on;
  flashBtn.classList.toggle("active", on);
  flashBtn.setAttribute("aria-pressed", String(on));
  flashHint.hidden = !on;
  sendBtn.textContent = on ? "Make cards" : "Send";
  input.placeholder = on
    ? "What should the cards focus on? For a language, give your level (A1, A2...)"
    : NORMAL_PLACEHOLDER;
}

flashBtn.addEventListener("click", () => {
  if (busy) return;
  setFlashMode(!flashMode);
  input.focus();
});

async function submitFlashcards() {
  const focus = input.value.trim();
  if (!attached) {
    showError("Flashcards need a PDF. Attach one first.");
    return;
  }
  if (!focus) {
    showError(
      "Add a short note on what to focus on. For a language, give your level (A1, A2, B1). For history, try events, acts, or laws. For science, try vocab or how something works."
    );
    return;
  }

  const file = attached;
  clearError();
  setBusy(true);
  const loadingEl = showLoading("Building your flashcards");

  try {
    const pdf = await fileToBase64(file);
    const result = await window.api.generateFlashcards({ pdf, fileName: file.name, focus });
    loadingEl.remove();

    if (result && result.ok) {
      input.value = "";
      clearAttachment();
      setFlashMode(false);
      showDeck(result.deck);
    } else {
      showError(result?.error ?? "Something went wrong. Try again.");
    }
  } catch (err) {
    loadingEl.remove();
    showError(err.message);
  } finally {
    setBusy(false);
  }
}

/* ---------- card viewer ---------- */

function showDeck(deck) {
  currentDeckId = deck.id;
  cardOrder = [...deck.cards];
  cardIndex = 0;
  deckTitleEl.textContent = deck.title;
  deckFocusEl.textContent = `${deck.focus} · ${deck.cards.length} cards`;
  setMode("deck");
  renderCard();
  cardEl.focus();
}

function renderCard() {
  const card = cardOrder[cardIndex];
  // Snap back to the front without animating, so the next answer never flashes by mid-flip.
  cardEl.classList.add("no-anim");
  cardEl.classList.remove("flipped");
  cardFront.textContent = card.front;
  cardBack.textContent = card.back;
  void cardEl.offsetWidth;
  cardEl.classList.remove("no-anim");

  deckCountEl.textContent = `${cardIndex + 1} / ${cardOrder.length}`;
  prevBtn.disabled = cardIndex === 0;
  nextBtn.disabled = cardIndex === cardOrder.length - 1;
}

function flipCard() {
  cardEl.classList.toggle("flipped");
}

function stepCard(step) {
  const next = cardIndex + step;
  if (next < 0 || next >= cardOrder.length) return;
  cardIndex = next;
  renderCard();
}

// Fisher-Yates shuffle. Only changes the order for this session, the saved deck keeps its order.
function shuffleCards() {
  for (let i = cardOrder.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [cardOrder[i], cardOrder[j]] = [cardOrder[j], cardOrder[i]];
  }
  cardIndex = 0;
  renderCard();
}

function leaveDeck() {
  currentDeckId = null;
  const mode = turnCount > 0 ? "chat" : "start";
  setMode(mode);
  if (mode === "chat") wrap.scrollTop = wrap.scrollHeight;
  input.focus();
}

cardEl.addEventListener("click", flipCard);
prevBtn.addEventListener("click", () => stepCard(-1));
nextBtn.addEventListener("click", () => stepCard(1));
shuffleBtn.addEventListener("click", shuffleCards);
deckBackBtn.addEventListener("click", leaveDeck);

document.addEventListener("keydown", (e) => {
  if (!app.classList.contains("deck")) return;
  if (sidebar.classList.contains("open")) return;
  if (e.key === "ArrowRight") {
    stepCard(1);
  } else if (e.key === "ArrowLeft") {
    stepCard(-1);
  } else if (e.key === " " || e.key === "Enter") {
    if (e.target.closest("button")) return; // let a focused button do its own thing
    e.preventDefault();
    flipCard();
  }
});

/* ---------- saved decks in the sidebar ---------- */

async function refreshDecks() {
  const decks = await window.api.listDecks();
  deckList.innerHTML = "";
  if (!decks.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "No flashcard decks yet.";
    deckList.append(empty);
    return;
  }
  for (const d of decks) {
    const row = document.createElement("div");
    const isOpen = d.id === currentDeckId && app.classList.contains("deck");
    row.className = "chat-row" + (isOpen ? " active" : "");

    const open = document.createElement("button");
    open.className = "chat-open";
    open.textContent = d.title;
    open.title = `${d.title} (${d.count} cards)`;
    open.addEventListener("click", () => openDeck(d.id));

    const del = document.createElement("button");
    del.className = "chat-delete";
    del.textContent = "×";
    del.setAttribute("aria-label", "Delete deck");
    del.addEventListener("click", () => removeDeck(d.id));

    row.append(open, del);
    deckList.append(row);
  }
}

async function openDeck(id) {
  if (busy) return;
  const deck = await window.api.openDeck(id);
  if (!deck) {
    refreshDecks(); // the file was unreadable or gone, so it drops off the list
    return;
  }
  closeSidebar();
  showDeck(deck);
}

async function removeDeck(id) {
  if (busy) return;
  if (!confirm("Delete this deck? This can't be undone.")) return;
  await window.api.deleteDeck(id);
  if (id === currentDeckId && app.classList.contains("deck")) leaveDeck();
  refreshDecks();
}