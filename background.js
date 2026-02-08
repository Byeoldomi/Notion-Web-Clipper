chrome.runtime.onInstalled.addListener(() => {
    console.log('Web Clipper Extension Installed');
});

// Image Fetch Proxy for Content Script (CORS Bypass)
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "fetchImage") {
        fetch(request.url, { referrerPolicy: "no-referrer" })
            .then(response => response.blob())
            .then(blob => {
                const reader = new FileReader();
                reader.onloadend = () => sendResponse({ dataUrl: reader.result });
                reader.readAsDataURL(blob);
            })
            .catch(error => {
                console.error("Background fetch failed:", error);
                sendResponse({ error: error.message });
            });
        return true; // Keep channel open for async response
    }
});
