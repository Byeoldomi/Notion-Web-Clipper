document.addEventListener('DOMContentLoaded', async () => {
    // 0. Referrer 차단 회피 (팝업 자체)
    document.head.innerHTML += '<meta name="referrer" content="no-referrer">';

    // 1. Initialize UI
    const urlDisplay = document.getElementById('target-url');
    const titleInput = document.getElementById('page-title');
    const dbDisplay = document.getElementById('db-name');
    // const typeSelect obsolete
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
        const categoryToSave = document.querySelector('input[name="contentType"]:checked')?.value || 'Newsletter';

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
                        // 1. Try sending message to ALL frames
                        await new Promise(resolve => setTimeout(resolve, 100));

                        // 크롬 확장 프로그램에서 모든 프레임에 메시지를 보내려면 탭 ID만 지정하고 frameId 옵션을 빼면 됨 (하지만 리스너가 하나만 응답할 수도 있음)
                        // 더 확실한 방법: chrome.tabs.sendMessage는 응답을 하나만 기다림.
                        // 따라서, 각 프레임이 스스로를 식별해서 응답하도록 하거나, content script가 실행된 모든 프레임에서 응답을 수집해야 함.
                        // 하지만 sendMessage는 단일 응답만 처리함.
                        // 대안: executeScript로 모든 프레임에 스크립트를 쏘고 결과를 수집? 아님.
                        // 간단한 방법: sendMessage에 옵션은 없지만, content script가 메시지를 받으면 무조건 응답함.
                        // 여러 프레임이 있으면 경쟁적으로 응답할 수 있음.

                        // 정확한 해결책: chrome.tabs.sendMessage 대신 chrome.tabs.executeScript? 아니면 프레임별로 순회?
                        // Manifest V3에서는 chrome.scripting.executeScript를 사용함.
                        // 하지만 이미 content script가 로드되어 있다면 sendMessage를 써야 함.

                        // V3의 sendMessage는 특정 frameId를 지정하지 않으면 'top frame'으로 감 (문서상). 
                        // 그러나 옵션 객체 {frameId: ...}를 줄 수 있음.
                        // 모든 프레임을 순회하며 메시지를 보내고 응답을 수집하는 것이 가장 확실함.

                        const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
                        let bestContent = '';
                        let bestTitle = '';
                        let maxLen = 0;
                        let successCount = 0;

                        if (!frames || frames.length === 0) {
                            // Fallback to simple sendMessage if permissions missing for webNavigation
                            try {
                                const response = await chrome.tabs.sendMessage(tab.id, { action: 'clip' });
                                if (response && response.success) {
                                    bestContent = response.data.content;
                                    bestTitle = response.data.title;
                                } else {
                                    throw new Error(response.error || 'No content received');
                                }
                            } catch (err) {
                                console.error('Simple sendMessage failed:', err);
                                document.body.innerHTML += `<div style="color:red; padding:10px;">Error: ${err.message}</div>`;
                                return;
                            }
                        } else {
                            // [New] Retry Logic: Try up to 3 times to get content from frames
                            for (let attempt = 1; attempt <= 3; attempt++) {
                                console.log(`[Popup] Attempt ${attempt} to fetch content from frames...`);

                                const promises = frames.map(frame =>
                                    chrome.tabs.sendMessage(tab.id, { action: 'clip' }, { frameId: frame.frameId })
                                        .catch(err => ({ success: false, error: err.message }))
                                );

                                const results = await Promise.all(promises);
                                maxLen = 0; // Reset maxLen for this scope
                                successCount = 0;

                                results.forEach(res => {
                                    if (res && res.success && res.data) {
                                        if (res.data.isAd || res.data.isTooShort || !res.data.content) {
                                            // console.log('Skipping frame:', res.data);
                                            return;
                                        }

                                        const content = res.data.content;
                                        const title = res.data.title || '';

                                        // [New] 우선순위 로직: 제목에 '네이버 블로그'가 있거나, 본문 컨테이너 클래스가 있는 경우 가산점
                                        let score = content.length;
                                        if (title.includes('네이버 블로그') || content.includes('se-main-container')) {
                                            score += 100000; // 엄청난 가산점 부여
                                        }

                                        if (score > maxLen) {
                                            maxLen = score;
                                            bestResult = res.data;
                                            successCount++; // 유효한 응답 카운트
                                        }
                                    }
                                });

                                if (bestResult) {
                                    bestContent = bestResult.content;
                                    bestTitle = bestResult.title;
                                    console.log(`[Popup] Content found on attempt ${attempt}. Length: ${maxLen}`);
                                    break; // Success!
                                }

                                // If failed, wait before retrying (unless last attempt)
                                if (attempt < 3) {
                                    console.log(`[Popup] No content found on attempt ${attempt}. Retrying in 500ms...`);
                                    await new Promise(resolve => setTimeout(resolve, 500));
                                }
                            }

                            if (successCount === 0 && !bestContent) {
                                document.body.innerHTML += `<div style="color:red; padding:10px;">Error: Failed to extract content from any frame after 3 attempts. Check console.</div>`;
                                console.error('All frame messages failed or returned no content.');
                                return;
                            }
                        }

                        if (bestContent) {
                            console.log('[Web Clipper] Final HTML to convert (Preview):', bestContent.substring(0, 500) + '...');
                            console.log('[Web Clipper] Img tags in final HTML:', (bestContent.match(/<img/g) || []).length);
                            console.log('[Web Clipper] Best Content Length:', maxLen);
                            console.log('Image tags found in popup:', (bestContent.match(/<img/g) || []).length);
                            childrenBlocks = convertHtmlToNotionBlocks(bestContent);

                            if (bestTitle && titleInput.value === 'Untitled') {
                                titleInput.value = bestTitle;
                                titleToSave = bestTitle;
                            }
                        } else {
                            throw new Error('No content received from any frame');
                        }

                    } catch (err) {
                        // 2. If blocked/failed, try injecting script manually (Auto-Fix)
                        console.log('Injection required or failed:', err);

                        // ... (Injection logic remains similar, but maybe redundant if we already tried all frames)
                        // For brevity/robustness, keep the error handling but maybe skip re-injection if it's complex.
                        // Let's assume re-injection is for the top frame mostly.

                        statusDiv.textContent = 'Injecting script...';
                        try {
                            await chrome.scripting.executeScript({
                                target: { tabId: tab.id, allFrames: true }, // Inject into ALL frames
                                files: ['content.js']
                            });

                            // Retry gathering from all frames
                            await new Promise(resolve => setTimeout(resolve, 100));
                            // ... (Repeat logic? Or simple retry)
                            // For simplicity in this tool call, let's just retry a simple message to top frame or hope user clicks again.
                            // Actually, let's just try sending to top frame as fallback.
                            const response = await chrome.tabs.sendMessage(tab.id, { action: 'clip' });
                            if (response && response.success) {
                                childrenBlocks = convertHtmlToNotionBlocks(response.data.content);
                            } else {
                                throw new Error('Still failed after injection');
                            }
                        } catch (injectionErr) {
                            console.error('Injection failed:', injectionErr);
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
    // 1) 네이버 이미지 문제 해결을 위해 메타 태그 주입
    // 이렇게 하면 DOMParser가 파싱할 때 이 컨텍스트를 일부 브라우저가 인지하거나,
    // 최소한 HTML 구조상 명시적으로 포함됨
    const htmlWithMeta = '<meta name="referrer" content="no-referrer">' + htmlString;

    const parser = new DOMParser();
    const doc = parser.parseFromString(htmlWithMeta, 'text/html');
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

    // Video / Embed (Link Marker from content.js)
    if (tagName === 'a' && node.getAttribute('data-clipper-video') === 'true') {
        const href = node.getAttribute('href');
        if (href) {
            return {
                object: 'block',
                type: 'embed',
                embed: { url: href }
            };
        }
    }

    // Image
    if (tagName === 'img') {
        let src = node.getAttribute('src');
        if (src && (src.startsWith('http') || src.startsWith('https') || src.startsWith('data:'))) {
            // Basic Notion block limitation check?
            // Note: Notion API supports 'caption' in image block, but our recursive parser 
            // treats sibling caption <p> as a separate block.
            // This is actually fine and safer for layout.
            return {
                object: 'block',
                type: 'image',
                image: {
                    type: 'external',
                    external: { url: src }
                    // caption: [] // We could populate if we looked ahead/behind, but separate block is robust.
                }
            };
        }
        return null;
    }

    // Video / Embed (Iframe)
    if (tagName === 'iframe') {
        const src = node.getAttribute('src');
        if (src) {
            // Basic check for video platforms
            if (src.includes('youtube.com') || src.includes('youtu.be') || src.includes('vimeo.com')) {
                return {
                    object: 'block',
                    type: 'embed',
                    embed: {
                        url: src
                    }
                };
            }
            // Other embeds - create a bookmark or embed block? Notion embed requires specific providers.
            // Safer to just bookmark or ignore for now, but user asked for YouTube specifically.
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
