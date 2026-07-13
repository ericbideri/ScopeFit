// background.js — minimal service worker.
// The heavy lifting happens in the popup; this exists for install hooks and to keep
// the extension well-formed under Manifest V3.

chrome.runtime.onInstalled.addListener(() => {
  console.log("ScopeFit installed.");
});
