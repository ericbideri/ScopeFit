// content.js — lets the popup pull the current text selection or visible article text
// from the page the user is on, so they can load a guide or draft without copy-pasting.

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "GET_SELECTION") {
    const selection = window.getSelection ? String(window.getSelection()) : "";
    sendResponse({ text: selection });
  }
  if (msg.type === "GET_PAGE_TEXT") {
    // crude readable-text grab: body innerText, trimmed
    const text = document.body ? document.body.innerText : "";
    sendResponse({ text: (text || "").slice(0, 60000) });
  }
  return true; // keep the message channel open for async sendResponse
});
