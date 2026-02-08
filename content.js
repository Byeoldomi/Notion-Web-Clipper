
(function () {
    console.log('[Cliption] Content script loaded.');

    if (window.hasRun) {
        console.log('[Cliption] Content script already loaded.');
        return;
    }
    window.hasRun = true;

    // -------------------------------------------------------------------
    // [Configuration]
    // -------------------------------------------------------------------

    const CONFIG = {
        TIMEOUT_MS: 30000,
        SAFE_TEXT_LENGTH: 50
    };

    const JUNK_SELECTORS = [
        '.adsbygoogle', '.se-ad', '#gfp_sf_align', '.ader-ad',
        'iframe[src*="ad"]', 'iframe[src*="banner"]', 'iframe[src*="ader.naver.com"]',
        'iframe[src*="google.com"]', 'iframe[src*="googlesyndication.com"]', 'iframe[src*="doubleclick.net"]',
        'iframe[src*="recaptcha"]', 'iframe[src*="gstatic.com"]', 'iframe[title*="recaptcha"]',
        'div[id*="google_ads"]', 'div[id*="gpt_unit"]', 'div[class*="ad_"]', 'div[class*="banner"]',
        'script', 'style', '.power_link', '#ad_post_view',
        '.suggestion_one_layer', '.revenue_unit_wrap', '#comment_area', '.post_footer_contents',
        '.products_list', '.sn_target', '.ad_section', '.business_link', '.w_ad_area',
        '.ad_banner', '.ad_wrap', '.ader_area',
        '#category', '.blog2_category', '#blog-category', '.nick', '.buddy_list', '#profile-area',
        '.another_category', '.category_list', '.post_btn_sharing',
        'a[href*="declare"]', '.btn_report', '.report_area',
        '.unsubscribe', '.subscription-info', '.email-footer'
    ];

    const AD_TEXT_PATTERNS = [
        'ader.naver.com', 'HEIZE MOTORS', '광고', '파워링크', 'NAVER 지식iN',
        '주목할 만한 상품', 'NAVER잠깐', '신고하기', 'googlesyndication.com', 'recaptcha'
    ];

    const REMOVABLE_TAGS = ['P', 'SPAN', 'A', 'LI', 'STRONG', 'B', 'EM', 'DIV'];

    const WHITELIST_CLASSES = [
        'se-main-container', 'se_doc_viewer', 'se-viewer', 'post_ct',
        'stb-container', 'maily-content', 'article-content', 'post-content', 'entry-content', 'view-content',
        'tt-body-page', 'letter-body', 'newsletter-body'
    ];
    const WHITELIST_IDS = ['postViewArea', 'main-content', 'article-content', 'pro-entry-content', 'entry-body', 'post-view'];


    // -------------------------------------------------------------------
    // [Core Logic] Message Listener & Extraction
    // -------------------------------------------------------------------

    let currentPhase = 'Idle';
    let latestSafeContent = null;

    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        console.log('[Cliption] Message received:', request);

        if (request.action === 'clip') {
            (async () => {
                const safeSendResponse = (response) => {
                    try {
                        if (chrome.runtime.lastError) {
                            console.warn('[Cliption] Runtime error before sendResponse:', chrome.runtime.lastError);
                        }
                        sendResponse(response);
                    } catch (e) {
                        console.warn('[Cliption] Failed to send response (Port closed?):', e.message);
                    }
                };

                try {
                    const extractionPromise = extractContent();

                    const timeoutPromise = new Promise((resolve) =>
                        setTimeout(async () => {
                            console.warn(`[Cliption] Timed out during phase: ${currentPhase}`);

                            if (currentPhase === 'Complete' || currentPhase === 'Serializing') {
                                console.log('[Cliption] Task completed/serializing. Prioritizing latestSafeContent immediately.');
                                if (latestSafeContent) {
                                    resolve(latestSafeContent);
                                    return;
                                }
                                resolve({ timeout: true, checkCompletion: true });
                            } else if (currentPhase.includes('Cleaning')) {
                                resolve({ timeout: true, checkCompletion: true, isCleaning: true });
                            } else if (latestSafeContent) {
                                console.log('[Cliption] Returning interim result due to timeout.');
                                resolve(latestSafeContent);
                            } else {
                                resolve({
                                    timeout: true,
                                    title: document.title,
                                    url: window.location.href,
                                    content: getTimeoutFallbackContent(currentPhase),
                                    isRaw: true
                                });
                            }
                        }, CONFIG.TIMEOUT_MS)
                    );

                    let result = await Promise.race([extractionPromise, timeoutPromise]);

                    if (result.timeout && result.checkCompletion) {
                        const gracePeriod = result.isCleaning ? 5000 : 3000;
                        try {
                            console.log(`[Cliption] Attempting to recover result (${gracePeriod}ms grace)...`);
                            const recoveryPromise = new Promise((res, rej) => {
                                extractionPromise.then(res).catch(rej);
                                setTimeout(() => rej(new Error('Hard Timeout')), gracePeriod);
                            });
                            result = await recoveryPromise;
                            console.log('[Cliption] Recovered result successfully!');
                        } catch (e) {
                            console.warn('[Cliption] Recovery failed, using latestSafeContent if available.');
                            if (latestSafeContent) result = latestSafeContent;
                        }
                    }

                    if (!result || !result.content || (isSecurityScript(result.content) && !result.isRaw)) {
                        console.warn('[Cliption] Extraction returned empty or security script during phase:', currentPhase);
                        const fallbackMsg = isSecurityScript(result.content) ?
                            "Security script/ad detected. Original content inaccessible due to security policies (e.g., iframe protections)." :
                            "No content found.";

                        console.log('[Cliption] Activating Raw Text Fallback Mode (Ultimate).');

                        let rawTextDump = "";
                        const fallbackElement = findLargestTextBlockElement(document.body);
                        if (fallbackElement) {
                            rawTextDump = fallbackElement.innerText || fallbackElement.textContent || "";
                            if (rawTextDump.length < 200) {
                                rawTextDump = document.body.innerText || document.body.textContent || "";
                            }
                        } else {
                            rawTextDump = document.body.innerText || document.body.textContent || "";
                        }

                        const formattedRawText = rawTextDump
                            .replace(/</g, '&lt;')
                            .split('\n')
                            .map(line => line.trim())
                            .filter(line => line.length > 0)
                            .join('\n\n');

                        const fallback = {
                            title: document.title,
                            url: window.location.href,
                            content: `<div style="white-space: pre-wrap; font-family: sans-serif; line-height: 1.6; padding: 20px; color: #333; border-left: 5px solid #ff9800; background: #fff8e1;">
                                <h3 style="margin-top:0; color: #e65100;">⚠️ [System] ${fallbackMsg}</h3>
                                <p style="color: #666; font-size: 0.9em; margin-bottom: 20px;">
                                    Could not extract structured content. Below is the raw text found on the page.
                                </p>
                                <hr style="border: 0; border-top: 1px solid #ffcc80; margin: 20px 0;">
                                <div style="font-size: 1em;">${formattedRawText}</div>
                            </div>`,
                            isRaw: true,
                            error: fallbackMsg
                        };
                        safeSendResponse({ success: true, data: fallback });
                        return;
                    }

                    console.log('[Cliption] Extraction success! Length:', result.content.length);
                    safeSendResponse({ success: true, data: result });

                } catch (error) {
                    console.error(`[Cliption] Extraction CRITICAL Error during phase ${currentPhase}:`, error);
                    safeSendResponse({
                        success: true,
                        data: {
                            title: document.title,
                            url: window.location.href,
                            content: getRawFallbackContent(error.message + ` (Phase: ${currentPhase})`),
                            isRaw: true,
                            error: error.message
                        }
                    });
                }
            })();
            return true;
        }
    });

    function isSecurityScript(content) {
        if (!content) return true;
        if (content.match(/var\s+clients\s*=/)) return true;
        if (content.includes('window.addEventListener("message"')) return true;
        if (content.includes('g-recaptcha-response')) return true;

        const keyPhrases = [
            'googlesyndication.com', 'recaptcha', 'sodar', 'doubleclick.net', 'gstatic.com',
            'show_ads.js', 'gpt.js', 'h.js'
        ];

        if (keyPhrases.some(phrase => content.includes(phrase))) return true;

        return (content.match(/var\s+[a-zA-Z0-9_]+\s*=/g) || []).length > 20;
    }

    function getTimeoutFallbackContent(phase = 'Unknown') {
        return `<div style="padding:10px; border:2px solid orange; background:#fff3e0; color:#d84315; margin-bottom:20px; font-weight:bold;">
            ⚠️ [System] Content processing timed out during [${phase}]. Showing raw content.
        </div>` + getRawFallbackContent();
    }

    function getRawFallbackContent(errorMessage = null) {
        const el = document.body || document.documentElement;
        const msg = errorMessage ? `Error: ${errorMessage}\n\n` : '';
        const rawText = el.innerText || el.textContent || "";
        return `<p style="white-space: pre-wrap;">${msg}${rawText.replace(/</g, '&lt;')}</p>`;
    }

    function findLargestTextBlockElement(root) {
        let maxLen = 0;
        let maxNode = null;

        function traverse(node) {
            if (node.nodeType === Node.ELEMENT_NODE) {
                if (['SCRIPT', 'STYLE', 'svg', 'iframe', 'nav', 'header', 'footer', 'noscript'].includes(node.tagName)) return;
                if (isSecurityElement(node)) return;

                const text = node.innerText || "";
                if (isSecurityScript(text)) return;

                if (text.length > maxLen) {
                    maxLen = text.length;
                    maxNode = node;
                }
                Array.from(node.children).forEach(traverse);
            }
        }
        traverse(root);
        return maxNode;
    }

    async function extractContent() {
        console.time('[Cliption] Full Extraction');

        currentPhase = 'Searching Candidates';
        console.time('[Cliption] Searching');
        let candidates = [];

        let naverContainer = document.querySelector('.se-main-container') ||
            document.querySelector('#postViewArea') ||
            document.querySelector('#entry-body');

        if (window.location.hostname.includes('blog.naver.com')) {
            const mainFrame = document.querySelector('iframe#mainFrame');
            if (mainFrame) {
                try {
                    const frameDoc = mainFrame.contentDocument || mainFrame.contentWindow.document;
                    if (frameDoc) {
                        naverContainer = frameDoc.querySelector('.se-main-container') ||
                            frameDoc.querySelector('#postViewArea') ||
                            frameDoc.querySelector('#entry-body');
                        if (naverContainer) {
                            console.log('[Cliption] Found Naver Main Container inside iframe.');
                            const proxyElement = document.createElement('div');
                            proxyElement.innerHTML = naverContainer.innerHTML;
                            proxyElement.className = naverContainer.className;
                            proxyElement.id = naverContainer.id;
                            candidates.push({ element: proxyElement, html: naverContainer.innerHTML, score: 9999999, baseURI: frameDoc.baseURI });
                        }
                    }
                } catch (e) {
                    console.warn('[Cliption] Naver MainFrame Access Blocked:', e);
                    console.log('[Cliption] Trying explicit top-level search for Naver classes due to blocked iframe.');
                    const fallbackSelectors = ['.se-main-container', '#postViewArea', '#entry-body', '.se_doc_viewer', '.se-viewer'];
                    fallbackSelectors.forEach(sel => {
                        const el = document.querySelector(sel);
                        if (el) {
                            candidates.push({ element: el, html: el.innerHTML, score: 800000, baseURI: document.baseURI });
                        }
                    });
                }
            }
        }

        if (naverContainer && candidates.length === 0) {
            candidates.push({ element: naverContainer, html: naverContainer.innerHTML, score: 9999999, baseURI: document.baseURI });
        } else if (candidates.length === 0) {
            const mainFrame = document.querySelector('iframe#mainFrame');
            if (mainFrame) {
                try {
                    const frameDoc = mainFrame.contentDocument || mainFrame.contentWindow.document;
                    if (frameDoc) {
                        const iframeCandidates = searchCandidates(frameDoc, true);
                        candidates.push(...iframeCandidates);
                    }
                } catch (e) {
                    console.warn('[Cliption] MainFrame Access Error (Security/Cross-Origin?):', e);
                    const topLevelCandidates = searchCandidates(document);
                    candidates.push(...topLevelCandidates);
                }
            }

            if (candidates.length === 0 || (candidates[0] && candidates[0].score < 800000)) {
                const docCandidates = searchCandidates(document);
                candidates.push(...docCandidates);
            }
        }
        console.timeEnd('[Cliption] Searching');

        candidates.sort((a, b) => b.score - a.score);
        candidates = candidates.filter(c => !isSecurityScript(c.html));
        const topCandidates = candidates.slice(0, 3);

        if (topCandidates.length === 0) {
            console.warn('[Cliption] No good candidates found. Trying exhaustive fallback (Optimized Density Scan).');

            // [New] Forced fallback via explicit selector search first
            const fallbackSelectors = ['article', 'main', '.content', '#content', '.post', '.entry'];
            fallbackSelectors.forEach(sel => {
                const el = document.querySelector(sel);
                if (el && !isSecurityElement(el) && el.textContent.length > 200) {
                    topCandidates.push({ element: el, html: el.innerHTML, score: 500000, baseURI: document.baseURI });
                }
            });

            if (topCandidates.length === 0) {
                const largestBlock = findLargestTextBlockElement(document.body);
                if (largestBlock && largestBlock.innerText.length > 200) {
                    console.log('[Cliption] Creating candidate from largest text block.');
                    topCandidates.push({
                        element: largestBlock,
                        html: largestBlock.innerHTML,
                        score: 500000,
                        baseURI: document.baseURI
                    });
                } else {
                    const fallbackCandidates = searchCandidates(document, false, true);
                    const cleanFallbacks = fallbackCandidates.filter(c => !isSecurityScript(c.html));
                    cleanFallbacks.sort((a, b) => b.score - a.score);

                    if (cleanFallbacks.length > 0) {
                        topCandidates.push(cleanFallbacks[0]);
                    } else {
                        console.warn('[Cliption] Exhaustive search failed.');
                        return {
                            title: document.title,
                            url: window.location.href,
                            content: null,
                            isRaw: true
                        };
                    }
                }
            }
        }

        console.log(`[Cliption] Found ${topCandidates.length} potential candidates. Top score: ${topCandidates[0].score}`);
        let finalContainer = null;
        let baseURI = document.baseURI;
        let usedFallback = false;

        currentPhase = 'Cleaning Candidates';

        for (let i = 0; i < topCandidates.length; i++) {
            const candidate = topCandidates[i];
            const isTopCandidate = (i === 0 || candidate === topCandidates[0]);
            console.log(`[Cliption] Cleaning candidate #${i + 1} (Score: ${candidate.score})`);

            await new Promise(r => setTimeout(r, 0));

            const result = await cleanCandidate(candidate, isTopCandidate);

            if (result.isValid) {
                const isScript = isSecurityScript(result.container.textContent);
                if (isScript) {
                    console.warn(`[Cliption] Candidate #${i + 1} cleaned but still looks like a security script. Discarding.`);
                    continue;
                }

                if (result.isConservative && !isTopCandidate) {
                    console.warn(`[Cliption] Candidate #${i + 1} triggered Stop Loss.`);
                } else if (result.isForcedTop) {
                    console.warn(`[Cliption] Candidate #1 forced usage with minimal cleaning.`);
                }

                finalContainer = result.container;
                baseURI = candidate.baseURI || document.baseURI;

                latestSafeContent = {
                    title: document.title,
                    url: window.location.href,
                    content: finalContainer.innerHTML,
                    isRaw: result.isConservative || result.isForcedTop
                };

                break;
            } else {
                console.warn(`[Cliption] Candidate #${i + 1} failed cleaning (empty/invalid).`);
            }
        }

        if (!finalContainer) {
            currentPhase = 'Safety Net Recovery';
            console.warn('[Cliption] All candidates failed. Activating Safety Net.');
            const best = topCandidates[0];
            const safetyNet = createMinimalCleanContainer(best.html, best.baseURI || document.baseURI);

            if (!isSecurityScript(safetyNet.textContent)) {
                finalContainer = safetyNet;
                usedFallback = true;

                latestSafeContent = {
                    title: document.title,
                    url: window.location.href,
                    content: safetyNet.innerHTML,
                    isRaw: true
                };
            } else {
                console.warn('[Cliption] Safety Net also contains security script.');
            }
        }

        currentPhase = 'Final Checks';

        if (!finalContainer || (finalContainer.textContent.trim().length === 0 && finalContainer.querySelectorAll('img').length === 0)) {
            return {
                title: document.title,
                url: window.location.href,
                content: null,
                isRaw: true
            };
        }

        currentPhase = 'Serializing';
        await new Promise(r => setTimeout(r, 0));

        await finalOptimize(finalContainer);

        let finalContent = finalContainer.innerHTML;

        latestSafeContent = {
            title: document.title,
            url: window.location.href,
            content: finalContent,
            isRaw: usedFallback
        };

        console.timeEnd('[Cliption] Full Extraction');
        currentPhase = 'Complete';

        return {
            title: document.title,
            url: window.location.href,
            content: finalContent,
            isRaw: usedFallback
        };
    }

    async function finalOptimize(container) {
        container.querySelectorAll('style, link[rel="stylesheet"]').forEach(el => el.remove());
        await new Promise(r => setTimeout(r, 0));

        const allEls = container.querySelectorAll('*');
        const chunkSize = 500;
        for (let i = 0; i < allEls.length; i += chunkSize) {
            const chunk = Array.from(allEls).slice(i, i + chunkSize);
            chunk.forEach(el => {
                el.removeAttribute('class');
                el.removeAttribute('style');
                Array.from(el.attributes).forEach(attr => {
                    if (attr.name.startsWith('data-') && !attr.name.includes('src')) el.removeAttribute(attr.name);
                    if (attr.name.startsWith('aria-')) el.removeAttribute(attr.name);
                });
            });
            if (i > 0) await new Promise(r => setTimeout(r, 0));
        }

        container.querySelectorAll('svg').forEach(el => el.remove());
    }

    async function cleanCandidate(candidate, isTopCandidate) {
        const baseURI = candidate.baseURI || document.baseURI;
        const safeHTML = candidate.html;

        const isTrusted = (candidate.score > 800000);

        const workContainer = document.createElement('div');
        workContainer.innerHTML = safeHTML;

        workContainer.querySelectorAll('script, style').forEach(el => el.remove());
        const originalTextLen = workContainer.textContent.length;

        await new Promise(r => setTimeout(r, 0));
        stripDataAttributes(workContainer);

        const totalTextLength = workContainer.textContent.length;
        removeSelectors(workContainer, JUNK_SELECTORS, totalTextLength, isTopCandidate);

        await new Promise(r => setTimeout(r, 0));

        if (!isTrusted) {
            removeAdTexts(workContainer, AD_TEXT_PATTERNS, isTopCandidate);
        } else {
            console.log('[Cliption] Skipping removeAdTexts for trusted candidate.');
        }

        cleanupStructure(workContainer, isTopCandidate);

        const cleanedTextLen = workContainer.textContent.length;

        if (originalTextLen > 200 && cleanedTextLen < (originalTextLen * 0.2)) {
            console.warn(`[Cliption] STOP LOSS TRIGGERED: Cleaning removed >80% text (${originalTextLen} -> ${cleanedTextLen}). Reverting to Conservative Mode.`);
            return { isValid: true, container: createMinimalCleanContainer(safeHTML, baseURI), isConservative: true };
        }

        await new Promise(r => setTimeout(r, 0));
        processImages(workContainer, baseURI);

        const extractedText = workContainer.textContent.trim();
        const extractedImages = workContainer.querySelectorAll('img').length;

        let isValid = (extractedText.length > 50 || extractedImages >= 1);

        if (isValid && isSecurityScript(extractedText)) {
            console.warn('[Cliption] Result matched security script pattern.');
            isValid = false;
        } else if (isTopCandidate && !isValid && (extractedText.length > 0 || extractedImages > 0)) {
            console.warn('[Cliption] Top #1 is marginally valid. Accepting to avoid fallback.');
            isValid = true;
        }

        if (isValid) {
            return { isValid: true, container: workContainer, isConservative: false };
        } else {
            if (isTopCandidate) {
                if (isSecurityScript(safeHTML) || isSecurityScript(workContainer.textContent)) {
                    return { isValid: false, container: workContainer };
                }
                console.warn('[Cliption] Top #1 candidate invalid. Forcing Conservative Mode.');
                return { isValid: true, container: createMinimalCleanContainer(safeHTML, baseURI), isForcedTop: true };
            }
            return { isValid: false, container: workContainer };
        }
    }

    function createMinimalCleanContainer(html, baseURI) {
        const container = document.createElement('div');
        container.innerHTML = html;
        container.querySelectorAll('script, style, link, meta, noscript, svg, iframe').forEach(el => el.remove());
        stripDataAttributes(container);
        processImages(container, baseURI);
        normalizeLinks(container, baseURI);
        return container;
    }

    function stripDataAttributes(container) {
        const xpath = document.evaluate('//comment()', container, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        for (let i = 0; i < xpath.snapshotLength; i++) {
            xpath.snapshotItem(i).remove();
        }

        container.querySelectorAll('[hidden], [style*="display: none"], [style*="display:none"]').forEach(el => el.remove());

        const allEls = container.querySelectorAll('*');
        allEls.forEach(el => {
            Array.from(el.attributes).forEach(attr => {
                if (attr.name.startsWith('data-') && !attr.name.startsWith('data-src') && !attr.name.startsWith('data-source')) {
                    el.removeAttribute(attr.name);
                }
                if (attr.name.startsWith('on')) {
                    el.removeAttribute(attr.name);
                }
            });
        });
    }

    function searchCandidates(doc, isIframe = false, forceInclude = false) {
        let results = [];
        const baseURI = doc.baseURI || document.baseURI;

        const knownSelectors = [
            '.se-main-container', '#postViewArea', '#entry-body', '.se_doc_viewer', '.se-viewer', '.post_ct',
            '.email-body', '.newsletter-content', 'div[class*="maily"]',
            '.stb-container', '.post-content', '.article-body', '.entry-content', '.news-view-body', '.view-content',
            'article', '[role="main"]', '.tt-body-page', '.letter-body', '.newsletter-body', '#content', '.content'
        ];

        for (const sel of knownSelectors) {
            const el = doc.querySelector(sel);
            if (el) {
                if (isSecurityElement(el)) continue;
                results.push({ element: isIframe ? null : el, html: el.innerHTML, score: 999999, baseURI: baseURI });
            }
        }

        const elements = Array.from(doc.querySelectorAll('section, main, div, td, table, article'));
        elements.forEach(el => {
            if (!el.textContent || el.textContent.length < 50) return; // Lowered threshold 

            if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return;
            if (isSecurityElement(el)) return;
            if (el.matches && JUNK_SELECTORS.some(sel => { try { return el.matches(sel); } catch (e) { return false; } })) return;

            const score = getScore(el);
            if (forceInclude || score > 50) {
                results.push({ element: isIframe ? null : el, html: el.innerHTML, score: score, baseURI: baseURI });
            }
        });

        if (!isIframe) {
            doc.querySelectorAll('iframe').forEach(frame => {
                const src = frame.src || '';
                if (src.includes('google') || src.includes('recaptcha') || src.includes('doubleclick') || src.includes('sodar') || src.includes('facebook') || src.includes('ad')) return;

                if (isSecurityElement(frame)) return;

                try {
                    const frameDoc = frame.contentDocument || frame.contentWindow.document;
                    if (frameDoc) {
                        const innerResults = searchCandidates(frameDoc, true, forceInclude);
                        results.push(...innerResults);
                    }
                } catch (e) { }
            });
        }

        return results;
    }

    function isSecurityElement(el) {
        if (!el) return false;
        try {
            const id = el.id ? el.id.toLowerCase() : '';
            const cls = el.className ? (typeof el.className === 'string' ? el.className.toLowerCase() : '') : '';
            if (id.includes('recaptcha') || id.includes('googlesyndication') || id.includes('sodar') || id.includes('dable')) return true;
            if (cls.includes('recaptcha') || cls.includes('google_ads') || cls.includes('dable')) return true;
            if (el.tagName === 'IFRAME') {
                const src = el.src || '';
                if (src.includes('recaptcha') || src.includes('google') || src.includes('clarity') || src.includes('pixel') || src.includes('doubleclick')) return true;
            }
        } catch (e) { }
        return false;
    }

    function getScore(el) {
        if (!el || el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return 0;
        if (isSecurityElement(el)) return -9999;

        const id = el.id ? el.id.toLowerCase() : '';
        const cls = el.className ? (typeof el.className === 'string' ? el.className.toLowerCase() : '') : '';
        if (id.includes('ad_') || cls.includes('ad_') || cls.includes('banner') || cls.includes('revenue')) return 0;
        if (el.matches && JUNK_SELECTORS.some(sel => { try { return el.matches(sel); } catch (e) { return false; } })) return 0;

        const textContent = el.innerText || el.textContent || "";
        let textLen = textContent.length;

        const codeKeywords = ['var ', 'function', 'const ', 'let ', 'window.', 'document.', 'return ', 'if(', 'for(', 'while(', 'JSON.', '=>', '({', '})'];
        let codeMatches = 0;
        codeKeywords.forEach(kw => {
            if (textContent.includes(kw)) codeMatches++;
        });

        if (codeMatches > 5 && textLen < 500) {
            return -9999;
        }

        if (textLen < 30) return 0;


        const paragraphs = el.getElementsByTagName('p');
        let pScore = 0;
        let validP = 0;
        for (let i = 0; i < Math.min(paragraphs.length, 50); i++) {
            if (paragraphs[i].textContent.length > 30) {
                validP++;
                pScore += 50;
            }
        }

        const imgs = el.getElementsByTagName('img');
        let imgScore = imgs.length * 200;

        if (textLen > 200) {
            const links = el.getElementsByTagName('a');
            let linkLen = 0;
            for (let i = 0; i < Math.min(links.length, 50); i++) {
                linkLen += links[i].textContent.length;
            }
            const linkDensity = linkLen / textLen;
            if (linkDensity > 0.5) {
                textLen = textLen * (1 - linkDensity);
            }
        }

        let score = textLen + pScore + imgScore;

        if (el.tagName === 'ARTICLE' || el.tagName === 'MAIN' || el.tagName === 'SECTION') score += 5000;
        if (WHITELIST_CLASSES.some(c => cls.includes(c)) || WHITELIST_IDS.includes(id)) score += 5000;

        // [New] Boost for content-like classes
        if (cls.includes('content') || cls.includes('body') || cls.includes('post') || cls.includes('entry') || cls.includes('article')) score += 2000;

        return score;
    }

    function removeSelectors(container, selectors, totalLength, isTopCandidate = false) {
        selectors.forEach(sel => {
            if (isTopCandidate) {
            }

            const elements = container.querySelectorAll(sel);
            elements.forEach(el => {
                if (el === container) return;

                if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') {
                    el.remove();
                    return;
                }

                if (WHITELIST_CLASSES.some(cls => el.classList.contains(cls)) ||
                    WHITELIST_IDS.includes(el.id)) return;

                const elLen = el.textContent ? el.textContent.length : 0;

                if (totalLength > 100 && elLen > (totalLength * 0.3)) {
                    console.warn(`[Cliption] Skipped removal of ${sel} (contains ${elLen}/${totalLength} chars)`);
                    return;
                }

                el.remove();
            });
        });
    }

    function removeAdTexts(container, patterns, isTopCandidate = false) {
        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null, false);
        let node;
        const nodesToRemove = new Set();

        while (node = walker.nextNode()) {
            const text = node.nodeValue;
            if (!text) continue;
            if (patterns.some(p => text.includes(p))) {
                let parent = node.parentNode;
                if (parent && parent !== container) {
                    if (parent === container) continue;

                    if (WHITELIST_CLASSES.some(cls => parent.classList.contains(cls)) ||
                        WHITELIST_IDS.includes(parent.id)) continue;

                    const parentTextLen = parent.textContent ? parent.textContent.length : 0;
                    if (parentTextLen > CONFIG.SAFE_TEXT_LENGTH) {
                        patterns.forEach(p => {
                            if (node.nodeValue.includes(p)) {
                                if (isTopCandidate) console.log(`[Cliption] Removing text pattern "${p}" from safe block (Top Candidate).`);
                                node.nodeValue = node.nodeValue.replace(p, '');
                            }
                        });
                    } else if (REMOVABLE_TAGS.includes(parent.tagName)) {
                        nodesToRemove.add(parent);
                    } else {
                        node.nodeValue = '';
                    }
                }
            }
        }
        nodesToRemove.forEach(el => el.remove());

        const blocks = container.querySelectorAll('div, section, p, h3, h4, strong, b');
        blocks.forEach(el => {
            const text = el.textContent.trim();
            if (patterns.includes(text) || text.startsWith('NAVER잠깐')) {
                if (WHITELIST_CLASSES.some(cls => el.classList.contains(cls)) ||
                    WHITELIST_IDS.includes(el.id)) return;
                if (el === container) return;
                if (isTopCandidate && el.textContent.length > 100) {
                    console.warn(`[Cliption] Protected potential ad block due to length: ${el.tagName}`);
                    return;
                }
                el.remove();
            }
        });
    }

    function processImages(container, baseURI) {
        const imgs = Array.from(container.querySelectorAll('img'));
        imgs.forEach(img => {
            let src = img.getAttribute('data-source') || img.getAttribute('data-lazy-src') || img.src;
            if (src && (src.includes('shopping-phinf') || src.includes('shop-phinf') || src.includes('sticker'))) {
                img.remove();
                return;
            }
            if (src) {
                try {
                    src = new URL(src, baseURI).href;
                } catch (e) {
                    img.remove();
                    return;
                }
                if (src.includes('pstatic.net') || src.includes('blog.naver.com') || src.includes('post-phinf')) {
                    const proxyUrl = `https://images.weserv.nl/?url=${encodeURIComponent(src)}&output=webp&w=800&q=80`;
                    img.setAttribute('src', proxyUrl);
                    img.src = proxyUrl;
                    img.setAttribute('data-original-src', src);
                    img.removeAttribute('width');
                    img.removeAttribute('height');
                    img.style.width = 'auto';
                    img.style.height = 'auto';
                } else {
                    img.setAttribute('src', src);
                    img.src = src;
                }
                img.style.maxWidth = '100%';
                img.style.display = 'block';
            } else {
                img.remove();
            }
        });
    }

    function normalizeLinks(container, baseURI) {
        container.querySelectorAll('a').forEach(a => {
            try {
                if (a.href) {
                    a.href = new URL(a.href, baseURI).href;
                }
            } catch (e) { }
        });
    }

    function cleanupStructure(container, isTopCandidate = false) {
        for (let i = 0; i < 3; i++) {
            const emptyNodes = container.querySelectorAll('p, div, span, strong, b, em, i, u');
            emptyNodes.forEach(el => {
                if (WHITELIST_CLASSES.some(cls => el.classList.contains(cls)) ||
                    WHITELIST_IDS.includes(el.id)) return;
                if (el.children.length === 0 && !el.textContent.trim() && el.querySelectorAll('img').length === 0) {
                    if (el === container) return;
                    el.remove();
                }
            });
        }
        container.querySelectorAll('hr').forEach(hr => hr.remove());
        container.querySelectorAll('a').forEach(a => {
            const hasImg = a.querySelector('img');
            const hasText = a.textContent.trim();
            if (!hasImg && !hasText) {
                a.remove();
            }
        });
    }

})();
