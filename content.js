chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'clip') {
        console.log('Web Clipper: Received clip request');

        const result = extractContent();

        console.log('Web Clipper: Clipped data', result);

        sendResponse({ success: true, data: result });
    }
    return true;
});

function extractContent() {
    // 1. Try to find the best title
    let title = document.title;
    const h1 = document.querySelector('h1');
    if (h1 && h1.innerText.trim().length > 0) {
        title = h1.innerText.trim();
    }

    // 2. Clone the document body to manipulate it without affecting the page
    const clone = document.body.cloneNode(true);

    // 3. Remove known noise elements
    const noiseTags = ['script', 'style', 'nav', 'footer', 'aside', 'noscript', 'iframe', 'header', 'form', 'button', 'svg', 'canvas'];
    noiseTags.forEach(tag => {
        clone.querySelectorAll(tag).forEach(el => el.remove());
    });

    // 4. Remove elements by class/id names that indicate noise
    const noisePatterns = /menu|sidebar|ad-|banner|social|share|comment|footer|header|navigation|toc|related|cookie|popup|newsletter-signup/i;

    function cleanBySelector(selector) {
        clone.querySelectorAll(selector).forEach(el => {
            const cls = el.className;
            const id = el.id;
            if (
                (typeof cls === 'string' && noisePatterns.test(cls)) ||
                (typeof id === 'string' && noisePatterns.test(id))
            ) {
                el.remove();
            }
        });
    }
    cleanBySelector('div, section, aside, ul, ol');

    // 5. Find the main content candidate
    let contentEl = clone.querySelector('article') || clone.querySelector('[role="main"]') || clone.querySelector('main');

    if (!contentEl) {
        const divs = clone.querySelectorAll('div');
        let maxP = 0;
        let bestDiv = null;

        divs.forEach(div => {
            const pCount = div.querySelectorAll('p').length;
            if (pCount > maxP) {
                maxP = pCount;
                bestDiv = div;
            }
        });

        if (bestDiv && maxP > 2) {
            contentEl = bestDiv;
        }
    }

    if (!contentEl) {
        contentEl = clone;
    }

    // 6. Return HTML content with ABSOLUTE URLs
    const allElements = contentEl.querySelectorAll('*');
    allElements.forEach(el => {
        // Convert relative URLs to absolute
        if (el.tagName === 'A' && el.href) {
            el.setAttribute('href', el.href); // el.href is always absolute
        }
        if (el.tagName === 'IMG' && el.src) {
            el.setAttribute('src', el.src); // el.src is always absolute
        }

        // Clean up other attributes to keep HTML simple
        // We only keep href, src, and maybe style/class if we wanted to (but here we strip them)
        const allowedAttrs = ['href', 'src'];
        // Optimization: Don't remove all attributes if not needed, but cleaner is safer for parsing
        // But we must preserve the ones we just set

        // Naive attribute cleaning (creates array from attributes to avoid iterator invalidation)
        Array.from(el.attributes).forEach(attr => {
            if (!allowedAttrs.includes(attr.name)) {
                el.removeAttribute(attr.name);
            }
        });
    });

    return {
        title: title,
        url: window.location.href,
        content: contentEl.innerHTML
    };
}
