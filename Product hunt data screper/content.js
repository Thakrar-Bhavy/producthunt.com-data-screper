// content.js
// Passive listener - main logic is injected by background.js via scripting API
// This file intentionally minimal to avoid conflicts

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Reserved for future use
});
