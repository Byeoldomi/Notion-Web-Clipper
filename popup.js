document.getElementById('open-options').addEventListener('click', () => {
    if (chrome.runtime.openOptionsPage) {
        chrome.runtime.openOptionsPage();
    } else {
        window.open(chrome.runtime.getURL('options.html'));
    }
});

document.getElementById('clip-btn').addEventListener('click', async () => {
    const statusDiv = document.getElementById('status');
    statusDiv.textContent = 'Clipping...';

    const { notionApiKey, notionDbId } = await chrome.storage.sync.get(['notionApiKey', 'notionDbId']);

    if (!notionApiKey || !notionDbId) {
        statusDiv.textContent = '설정이 필요합니다. 아래 설정 버튼을 눌러주세요.';
        statusDiv.style.color = 'red';
        return;
    }

    try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

        if (!tab) {
            statusDiv.textContent = '활성화된 탭이 없습니다.';
            return;
        }

        const response = await chrome.tabs.sendMessage(tab.id, { action: 'clip' });

        if (response && response.success) {
            statusDiv.textContent = 'Formatting & Sending...';
            statusDiv.style.color = '#666';

            await sendToNotion(response.data, notionApiKey, notionDbId);

            statusDiv.textContent = 'Notion에 저장되었습니다!';
            statusDiv.style.color = 'green';
        } else {
            statusDiv.textContent = '클리핑 실패.';
        }
    } catch (error) {
        console.error('Clipping/Saving failed:', error);
        statusDiv.style.color = 'red';
        if (error.message.includes('Could not establish connection')) {
            statusDiv.textContent = '오류: 페이지를 새로고침 후 다시 시도해주세요.';
        } else {
            statusDiv.textContent = '오류: ' + error.message;
        }
    }
});

async function sendToNotion(data, apiKey, dbId) {
    const htmlContent = data.content || '';
    const childrenBlocks = convertHtmlToNotionBlocks(htmlContent);

    if (childrenBlocks.length === 0) {
        childrenBlocks.push({
            object: 'block',
            type: 'paragraph',
            paragraph: {
                rich_text: [{ text: { content: "No extracted content found." } }]
            }
        });
    }

    const BATCH_SIZE = 50;
    const initialBatch = childrenBlocks.slice(0, BATCH_SIZE);

    const response = await fetch('https://api.notion.com/v1/pages', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'Notion-Version': '2022-06-28'
        },
        body: JSON.stringify({
            parent: { database_id: dbId },
            properties: {
                Name: {
                    title: [
                        {
                            text: {
                                content: data.title || 'Untitled'
                            }
                        }
                    ]
                },
                URL: {
                    url: data.url
                }
            },
            children: initialBatch
        })
    });

    if (!response.ok) {
        const errorData = await response.json();
        throw new Error(`Notion API Error: ${errorData.message || response.statusText}`);
    }

    const pageData = await response.json();
    const pageId = pageData.id;

    if (childrenBlocks.length > BATCH_SIZE) {
        for (let i = BATCH_SIZE; i < childrenBlocks.length; i += BATCH_SIZE) {
            const batch = childrenBlocks.slice(i, i + BATCH_SIZE);
            await appendChildrenToBlock(pageId, batch, apiKey);
        }
    }

    return pageData;
}

async function appendChildrenToBlock(blockId, children, apiKey) {
    const response = await fetch(`https://api.notion.com/v1/blocks/${blockId}/children`, {
        method: 'PATCH',
        headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'Notion-Version': '2022-06-28'
        },
        body: JSON.stringify({
            children: children
        })
    });

    if (!response.ok) {
        console.error('Failed to append blocks', await response.json());
    }
}

// Improved function that converts HTML to array of Notion Blocks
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
            if (Array.isArray(result)) {
                blocks = blocks.concat(result);
            } else {
                blocks.push(result);
            }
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

    // 1. Handle Images explicitly
    if (tagName === 'img') {
        const src = node.getAttribute('src');
        if (src && (src.startsWith('http') || src.startsWith('https'))) {
            return {
                object: 'block',
                type: 'image',
                image: {
                    type: 'external',
                    external: { url: src }
                }
            };
        }
        return null; // Skip invalid images
    }

    // 2. Headings
    if (['h1', 'h2', 'h3'].includes(tagName)) {
        const type = tagName === 'h1' ? 'heading_1' : (tagName === 'h2' ? 'heading_2' : 'heading_3');
        const richText = getRichTextFromNode(node);
        if (richText.length === 0) return null;

        return {
            object: 'block',
            type: type,
            [type]: { rich_text: richText }
        };
    }

    // 3. Lists (Recursive)
    if (tagName === 'ul' || tagName === 'ol') {
        const isNumbered = tagName === 'ol';
        let listBlocks = [];

        Array.from(node.children).forEach(child => {
            if (child.tagName.toLowerCase() === 'li') {
                // Determine if LI has block children or just text
                if (hasBlockChildren(child)) {
                    // Complexity: Notion list items can have children blocks, but here we simplify by flattening
                    // If LI has images/divs, likely simpler to just output them as blocks, 
                    // losing list nesting semantic for the sake of content visibility.
                    // Or keep top text as LI and append others? 
                    // Let's flatten for robustness.
                    const childrenBlocks = processNodesRecursively(Array.from(child.childNodes));
                    childrenBlocks.forEach((b, index) => {
                        // Force first block to be list item, others normal?
                        // For simplicity, just make them all list items or flatten.
                        // Let's treat valid text-only LI as LI, others as blocks.
                        if (b.type === 'paragraph') {
                            b.type = isNumbered ? 'numbered_list_item' : 'bulleted_list_item';
                            if (isNumbered) { b.numbered_list_item = b.paragraph; delete b.paragraph; }
                            else { b.bulleted_list_item = b.paragraph; delete b.paragraph; }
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

    // 4. Containers (div, p, article, section, blockquote, etc.)
    // Check if it contains block-breaking elements (like images or headings nested inside)
    if (hasBlockChildren(node)) {
        // FLATTEN: Process children and return array
        return processNodesRecursively(Array.from(node.childNodes));
    }

    // 5. Blockquote (Text-only handling)
    if (tagName === 'blockquote') {
        const richText = getRichTextFromNode(node);
        return {
            object: 'block',
            type: 'quote',
            quote: { rich_text: richText }
        };
    }

    // 6. Default Paragraph / Bookmark for containers treated as leaves
    if (['p', 'div', 'section', 'article', 'li', 'span'].includes(tagName)) {
        const richText = getRichTextFromNode(node);

        // Filter out empty whitespace nodes for logic checks
        const visibleText = richText.filter(t => t.text.content.trim().length > 0);

        // Bookmark Check
        // 1. Single visible link item
        // 2. OR Multiple items but ALL have the same link URL (e.g. bolded link parts)
        if (visibleText.length > 0) {
            const firstLink = visibleText[0].text.link;
            const allShareSameLink = firstLink && visibleText.every(t => t.text.link && t.text.link.url === firstLink.url);

            if (allShareSameLink) {
                return {
                    object: 'block',
                    type: 'bookmark',
                    bookmark: { url: firstLink.url }
                };
            }
        }

        if (richText.length > 0) {
            return {
                object: 'block',
                type: 'paragraph',
                paragraph: { rich_text: richText }
            };
        }
    }

    // Default fallback
    const richText = getRichTextFromNode(node);
    if (richText.length > 0) {

        // Filter whitespace for bookmark check
        const visibleText = richText.filter(t => t.text.content.trim().length > 0);

        if (visibleText.length > 0) {
            const firstLink = visibleText[0].text.link;
            const allShareSameLink = firstLink && visibleText.every(t => t.text.link && t.text.link.url === firstLink.url);

            if (allShareSameLink) {
                return {
                    object: 'block',
                    type: 'bookmark',
                    bookmark: { url: firstLink.url }
                };
            }
        }

        return {
            object: 'block',
            type: 'paragraph',
            paragraph: {
                rich_text: richText
            }
        };
    }

    return null;
}

// Helper to detect if a node has children that should be their own blocks (imgs, headings, divs, etc.)
function hasBlockChildren(element) {
    if (!element.children) return false;
    const blockTags = ['img', 'h1', 'h2', 'h3', 'p', 'div', 'ul', 'ol', 'iframe', 'blockquote', 'article', 'section', 'table'];
    for (let child of element.children) {
        if (blockTags.includes(child.tagName.toLowerCase())) {
            return true;
        }
    }
    return false;
}

function getRichTextFromNode(element) {
    let annotations = {
        bold: false,
        italic: false,
        strikethrough: false,
        underline: false,
        code: false,
        color: "default"
    };

    // Very simplistic rich text parser that handles only immediate text nodes and simple inline tags
    // Flattening capability limited for simplicity

    let richTexts = [];

    // Traverse child nodes (flatten inline)
    element.childNodes.forEach(child => {
        if (child.nodeType === Node.TEXT_NODE) {
            const text = child.textContent; // Don't trim too aggressively in middle of sentence
            if (text) {
                richTexts.push({
                    type: 'text',
                    text: { content: text.substring(0, 2000) },
                    annotations: { ...annotations }
                });
            }
        } else if (child.nodeType === Node.ELEMENT_NODE) {
            const tag = child.tagName.toLowerCase();
            const isBold = tag === 'b' || tag === 'strong';
            const isItalic = tag === 'i' || tag === 'em';
            const isLink = tag === 'a';

            let childAnnos = { ...annotations };
            if (isBold) childAnnos.bold = true;
            if (isItalic) childAnnos.italic = true;

            const href = isLink ? child.getAttribute('href') : null;

            // Recursively get text from this inline element
            const textContent = child.textContent;
            if (textContent) {
                richTexts.push({
                    type: 'text',
                    text: {
                        content: textContent.substring(0, 2000),
                        link: href ? { url: href } : null
                    },
                    annotations: childAnnos
                });
            }
        }
    });

    // Merge adjacent text nodes with same style to reduce blocks? (Optional optimization)
    // For now, return raw to ensure order
    return richTexts;
}

function createParagraphBlock(text) {
    return {
        object: 'block',
        type: 'paragraph',
        paragraph: {
            rich_text: [{
                type: 'text',
                text: { content: text.substring(0, 2000) }
            }]
        }
    };
}
