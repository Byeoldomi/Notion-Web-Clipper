document.addEventListener('DOMContentLoaded', async () => {
    // 1. Initialize UI
    const urlDisplay = document.getElementById('target-url');
    const titleInput = document.getElementById('page-title');
    const dbDisplay = document.getElementById('db-name');
    const typeSelect = document.getElementById('content-type');
    const statusDiv = document.getElementById('status');
    const sourceBadge = document.getElementById('url-source-badge');

    // 2. Load Settings (Database Info)
    const settings = await chrome.storage.sync.get(['notionApiKey', 'notionDbId']);
    if (settings.notionDbId) {
        dbDisplay.textContent = `Target DB ID: ...${settings.notionDbId.slice(-6)}`;
        // Ideally we would fetch the DB name using the API, but for MVP we just show ID or "Configured"
    } else {
        dbDisplay.textContent = 'Not Configured (Click Gear Icon)';
        dbDisplay.style.color = 'red';
    }

    // 3. Detect URL (Clipboard vs Tab)
    let finalUrl = '';
    let finalTitle = '';

    try {
        // Try clipboard first
        const clipboardText = await navigator.clipboard.readText();
        if (isValidUrl(clipboardText)) {
            finalUrl = clipboardText;
            sourceBadge.textContent = 'From Clipboard';
            urlDisplay.textContent = finalUrl;

            // If clipboard URL matches current tab, we can get title easily
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            if (tab && tab.url === finalUrl) {
                finalTitle = tab.title;
                titleInput.value = finalTitle;
            } else {
                // It's a different URL. We can't easily get title without fetching (CORS issues possible).
                // MVP: Just show URL as title or leave blank
                titleInput.value = "";
                titleInput.placeholder = "Enter Title (External Link)";
            }
        } else {
            throw new Error('Clipboard is not a URL');
        }
    } catch (e) {
        // Fallback to Current Tab
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab) {
            finalUrl = tab.url;
            finalTitle = tab.title;
            sourceBadge.textContent = 'Current Tab';
            urlDisplay.textContent = finalUrl;
            titleInput.value = finalTitle;
        } else {
            urlDisplay.textContent = 'No URL Detected';
        }
    }

    // Settings Button
    document.getElementById('open-options').addEventListener('click', () => {
        if (chrome.runtime.openOptionsPage) {
            chrome.runtime.openOptionsPage();
        } else {
            window.open(chrome.runtime.getURL('options.html'));
        }
    });

    // Clip Button
    document.getElementById('clip-btn').addEventListener('click', async () => {
        if (!settings.notionApiKey || !settings.notionDbId) {
            statusDiv.textContent = 'Please configure settings first.';
            statusDiv.style.color = 'red';
            return;
        }

        const titleToSave = titleInput.value || 'Untitled';
        const urlToSave = finalUrl;
        const categoryToSave = typeSelect.value;

        statusDiv.textContent = 'Clipping...';
        statusDiv.style.color = '#666';

        try {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            let childrenBlocks = [];

            // Case 1: Target URL matches Current Tab URL -> Try to scrape
            if (tab && tab.url === urlToSave) {
                // Check if we can inject scripts (ignore chrome:// urls)
                if (tab.url.startsWith('chrome://') || tab.url.startsWith('edge://')) {
                    // Cannot script these pages
                    childrenBlocks.push({
                        object: 'block', type: 'bookmark', bookmark: { url: urlToSave }
                    });
                } else {
                    try {
                        // 1. Try sending message
                        const response = await chrome.tabs.sendMessage(tab.id, { action: 'clip' });
                        if (response && response.success) {
                            childrenBlocks = convertHtmlToNotionBlocks(response.data.content);
                        } else {
                            throw new Error('Response unsuccessful');
                        }
                    } catch (err) {
                        // 2. If blocked/failed, try injecting script manually (Auto-Fix)
                        console.log('Injection required:', err);
                        statusDiv.textContent = 'Injecting script...';

                        try {
                            await chrome.scripting.executeScript({
                                target: { tabId: tab.id },
                                files: ['content.js']
                            });

                            // Retry message after injection
                            const response = await chrome.tabs.sendMessage(tab.id, { action: 'clip' });
                            if (response && response.success) {
                                childrenBlocks = convertHtmlToNotionBlocks(response.data.content);
                            } else {
                                throw new Error('Still failed after injection');
                            }
                        } catch (injectionErr) {
                            console.error('Injection failed:', injectionErr);
                            // Final Fallback: Just Bookmark
                            childrenBlocks.push({
                                object: 'block',
                                type: 'paragraph',
                                paragraph: { rich_text: [{ text: { content: "Could not scrape content (Protected Page?)" } }] }
                            });
                            childrenBlocks.push({
                                object: 'block', type: 'bookmark', bookmark: { url: urlToSave }
                            });
                        }
                    }
                }
            } else {
                // Case 2: Clipboard URL is different -> Save as Bookmark only
                childrenBlocks.push({
                    object: 'block',
                    type: 'paragraph',
                    paragraph: { rich_text: [{ text: { content: "URL saved from clipboard (Content not scraped)" } }] }
                });
                childrenBlocks.push({
                    object: 'block',
                    type: 'bookmark',
                    bookmark: { url: urlToSave }
                });
            }

            // Send to Notion
            statusDiv.textContent = 'Sending to Notion...';
            await sendToNotion(titleToSave, urlToSave, categoryToSave, childrenBlocks, settings.notionApiKey, settings.notionDbId);

            statusDiv.textContent = 'Saved to Notion!';
            statusDiv.style.color = 'black';

        } catch (error) {
            console.error(error);
            statusDiv.textContent = 'Error: ' + error.message;
            statusDiv.style.color = 'red';
        }
    });
});

function isValidUrl(string) {
    try {
        new URL(string);
        return true;
    } catch (_) {
        return false;
    }
}

async function sendToNotion(title, url, category, children, apiKey, dbId) {
    // Similar to previous logic, but now generic
    if (children.length === 0) {
        children.push({
            object: 'block',
            type: 'paragraph',
            paragraph: { rich_text: [{ text: { content: "No content." } }] }
        });
    }

    const BATCH_SIZE = 50;
    const initialBatch = children.slice(0, BATCH_SIZE);

    // Create Page
    // Note: Assuming 'Category' property exists in Notion DB as Select
    const properties = {
        Name: { title: [{ text: { content: title } }] },
        URL: { url: url },
        Category: { select: { name: category } }
    };

    const response = await fetch('https://api.notion.com/v1/pages', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'Notion-Version': '2022-06-28'
        },
        body: JSON.stringify({
            parent: { database_id: dbId },
            properties: properties,
            children: initialBatch
        })
    });

    if (!response.ok) {
        const err = await response.json();
        throw new Error(err.message || 'Notion API Error');
    }

    const pageData = await response.json();

    // Append remaining blocks
    if (children.length > BATCH_SIZE) {
        for (let i = BATCH_SIZE; i < children.length; i += BATCH_SIZE) {
            const batch = children.slice(i, i + BATCH_SIZE);
            await fetch(`https://api.notion.com/v1/blocks/${pageData.id}/children`, {
                method: 'PATCH',
                headers: {
                    'Authorization': `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                    'Notion-Version': '2022-06-28'
                },
                body: JSON.stringify({ children: batch })
            });
        }
    }
}

// --------------------------------------------------------------------------
// BLOCK CONVERSION LOGIC (Enhanced for Code Blocks)
// --------------------------------------------------------------------------

function convertHtmlToNotionBlocks(htmlString) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(htmlString, 'text/html');
    return processNodesRecursively(Array.from(doc.body.childNodes));
}

function processNodesRecursively(nodes) {
    let blocks = [];
    nodes.forEach(node => {
        const result = processNode(node);
        if (result) {
            if (Array.isArray(result)) blocks = blocks.concat(result);
            else blocks.push(result);
        }
    });
    return blocks;
}

function processNode(node) {
    if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent.trim();
        return text ? createParagraphBlock(text) : null;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return null;

    const tagName = node.tagName.toLowerCase();

    // Image
    if (tagName === 'img') {
        const src = node.getAttribute('src');
        if (src && (src.startsWith('http') || src.startsWith('https'))) {
            return { object: 'block', type: 'image', image: { type: 'external', external: { url: src } } };
        }
        return null;
    }

    // Headings
    if (['h1', 'h2', 'h3'].includes(tagName)) {
        const type = tagName === 'h1' ? 'heading_1' : (tagName === 'h2' ? 'heading_2' : 'heading_3');
        return { object: 'block', type: type, [type]: { rich_text: getRichTextFromNode(node) } };
    }

    // Code Blocks (PRE or CODE)
    if (tagName === 'pre') {
        // Usually pre contains code. Extract text content.
        const codeContent = node.textContent.substring(0, 2000); // Truncate for safety
        return {
            object: 'block',
            type: 'code',
            code: {
                rich_text: [{ type: 'text', text: { content: codeContent } }],
                language: 'javascript' // Auto-detect hard client side, default to JS or plain text
            }
        };
    }

    // Lists
    if (tagName === 'ul' || tagName === 'ol') {
        const isNumbered = tagName === 'ol';
        let listBlocks = [];
        Array.from(node.children).forEach(child => {
            if (child.tagName.toLowerCase() === 'li') {
                // Flatten children blocks of LI
                if (hasBlockChildren(child)) {
                    const childrenBlocks = processNodesRecursively(Array.from(child.childNodes));
                    childrenBlocks.forEach(b => {
                        if (b.type === 'paragraph') { // Convert para to list item
                            b.type = isNumbered ? 'numbered_list_item' : 'bulleted_list_item';
                            b[b.type] = b.paragraph; delete b.paragraph;
                        }
                        listBlocks.push(b);
                    });
                } else {
                    const richText = getRichTextFromNode(child);
                    if (richText.length > 0) {
                        listBlocks.push({
                            object: 'block',
                            type: isNumbered ? 'numbered_list_item' : 'bulleted_list_item',
                            [isNumbered ? 'numbered_list_item' : 'bulleted_list_item']: { rich_text: richText }
                        });
                    }
                }
            }
        });
        return listBlocks;
    }

    // Containers (div, p, article, etc.)
    if (hasBlockChildren(node)) {
        return processNodesRecursively(Array.from(node.childNodes));
    }

    // Blockquote
    if (tagName === 'blockquote') {
        return { object: 'block', type: 'quote', quote: { rich_text: getRichTextFromNode(node) } };
    }

    // Paragraph / Bookmark
    if (['p', 'div', 'section', 'article', 'li', 'span', 'code'].includes(tagName)) {
        // Special case: <code> block if it's display block? 
        // For inline code, getRichText handles it.
        // For block code not in <pre>, we treat as paragraph unless clearly separate?
        // Let's rely on standard logic.

        const richText = getRichTextFromNode(node);

        const visibleText = richText.filter(t => t.text.content.trim().length > 0);
        if (visibleText.length > 0) {
            const firstLink = visibleText[0].text.link;
            const allShareSameLink = firstLink && visibleText.every(t => t.text.link && t.text.link.url === firstLink.url);

            if (allShareSameLink) {
                return { object: 'block', type: 'bookmark', bookmark: { url: firstLink.url } };
            }
        }

        if (richText.length > 0) {
            return { object: 'block', type: 'paragraph', paragraph: { rich_text: richText } };
        }
    }

    return null;
}

function hasBlockChildren(element) {
    if (!element.children) return false;
    const blockTags = ['img', 'h1', 'h2', 'h3', 'p', 'div', 'ul', 'ol', 'iframe', 'blockquote', 'article', 'section', 'table', 'pre'];
    for (let child of element.children) {
        if (blockTags.includes(child.tagName.toLowerCase())) return true;
    }
    return false;
}

function getRichTextFromNode(element) {
    let annotations = {
        bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default"
    };

    let richTexts = [];
    element.childNodes.forEach(child => {
        if (child.nodeType === Node.TEXT_NODE) {
            const text = child.textContent;
            if (text) {
                richTexts.push({ type: 'text', text: { content: text.substring(0, 2000) }, annotations: { ...annotations } });
            }
        } else if (child.nodeType === Node.ELEMENT_NODE) {
            const tag = child.tagName.toLowerCase();
            let childAnnos = { ...annotations };
            if (tag === 'b' || tag === 'strong') childAnnos.bold = true;
            if (tag === 'i' || tag === 'em') childAnnos.italic = true;
            if (tag === 'code') childAnnos.code = true; // Support inline code

            const isLink = tag === 'a';
            const href = isLink ? child.getAttribute('href') : null;

            const textContent = child.textContent;
            if (textContent) {
                richTexts.push({
                    type: 'text',
                    text: { content: textContent.substring(0, 2000), link: href ? { url: href } : null },
                    annotations: childAnnos
                });
            }
        }
    });
    return richTexts;
}

function createParagraphBlock(text) {
    return { object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: text.substring(0, 2000) } }] } };
}
