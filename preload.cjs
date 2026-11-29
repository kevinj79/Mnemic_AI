const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  askAI: (payload) => ipcRenderer.invoke("ask-ai", payload),
  newChat: () => ipcRenderer.invoke("new-chat"),
  listChats: () => ipcRenderer.invoke("list-chats"),
  openChat: (id) => ipcRenderer.invoke("open-chat", id),
  deleteChat: (id) => ipcRenderer.invoke("delete-chat", id),
  generateFlashcards: (payload) => ipcRenderer.invoke("generate-flashcards", payload),
  listDecks: () => ipcRenderer.invoke("list-decks"),
  openDeck: (id) => ipcRenderer.invoke("open-deck", id),
  deleteDeck: (id) => ipcRenderer.invoke("delete-deck", id),
  getSettings: () => ipcRenderer.invoke("get-settings"),
  saveSettings: (payload) => ipcRenderer.invoke("save-settings", payload),
});