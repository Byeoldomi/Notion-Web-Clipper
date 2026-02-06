chrome.runtime.onInstalled.addListener(() => {
    console.log('Web Clipper Extension Installed');
});

// Example: Listen for bookmark creation (optional future feature)
chrome.bookmarks.onCreated.addListener((id, bookmark) => {
    console.log('New bookmark created:', bookmark);
});
