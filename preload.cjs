const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  askAI: (payload) => ipcRenderer.invoke("ask-ai", payload),
  resetChat: () => ipcRenderer.invoke("reset-chat"),
  getSettings: () => ipcRenderer.invoke("get-settings"),
  saveSettings: (payload) => ipcRenderer.invoke("save-settings", payload),
});