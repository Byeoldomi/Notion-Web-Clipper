console.log('[Cliption] Content script loaded.');

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    console.log('[Cliption] Message received:', request);
    if (request.action === 'clip') {
        // [New] Async 처리를 위해 비동기 함수 호출 후 응답
        (async () => {
            try {
                const result = await extractContent();
                console.log('[Cliption] Extraction result:', result);
                sendResponse({ success: true, data: result });
            } catch (error) {
                console.error('[Cliption] Extraction Error:', error);
                sendResponse({ success: false, error: error.message });
            }
        })();
        return true; // 비동기 응답을 위해 true 리턴 필수
    }
});

async function extractContent() {
    console.log("[Cliption] Extracting from:", window.location.href);

    // [New] 광고성 컨테이너 강력 배제 (ID/Class 기반 & Selector 재활용)
    const junkSelectors = [
        '.adsbygoogle', '.se-ad', '#gfp_sf_align', '.ader-ad',
        'iframe[src*="ad"]', 'iframe[src*="banner"]',
        'script', 'style',
        '.power_link', '#ad_post_view',
        '.suggestion_one_layer',
        '.revenue_unit_wrap',
        '#comment_area', '.post_footer_contents',
        // [New] 쇼핑 관련 셀렉터 추가 (명확한 경우만)
        '.products_list', '.sn_target',
        // [New] 네이버 파워링크/비즈 사이트 관련
        '.ad_section', '.business_link', '.w_ad_area',
        // [New] ader.naver.com (사용자 신고 광고)
        'iframe[src*="ader.naver.com"]', 'a[href*="ader.naver.com"]', '.ader_area',
        // [New] 기타 흔한 광고 클래스
        '.ad_banner', '.ad_content', '.ad_wrap'
    ];

    // [New] iframe 내부까지 샅샅이 뒤지는 보강 로직 (재귀적 탐색)
    function searchCandidate(doc, isIframe = false) {
        // [New] 우선적으로 문서 내의 명백한 광고 요소 제거 (탐색 전 청소)
        junkSelectors.forEach(sel => {
            const ads = doc.querySelectorAll(sel);
            ads.forEach(ad => {
                // 부모 요소까지 같이 날려야 하는 경우 (예: 링크를 감싼 박스)
                // 하지만 위험하므로 본인만 삭제하거나 display:none
                ad.remove();
            });
        });

        // [New] 텍스트 기반 강력 청소 (ader.naver.com 등)
        const allTextNodes = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, null, false);
        let node;
        while (node = allTextNodes.nextNode()) {
            if (node.nodeValue && (
                node.nodeValue.includes('ader.naver.com') ||
                node.nodeValue.includes('HEIZE MOTORS')  // 사용자 신고 특정 광고주
            )) {
                // 부모 노드(P, DIV, A 등) 삭제
                let parent = node.parentNode;
                if (parent && parent !== doc.body) {
                    // [Safety] 너무 큰 영역을 날리지 않도록 주의 (P, SPAN, A, LI 정도만)
                    const safeTags = ['P', 'SPAN', 'A', 'LI', 'STRONG', 'B', 'EM', 'DIV'];
                    if (safeTags.includes(parent.tagName)) {
                        // console.log('Removing text-based ad:', parent);
                        parent.remove();
                    } else {
                        // DIV나 SECTION 같은 큰 컨테이너라면 텍스트만 지움
                        node.nodeValue = '';
                    }
                }
            }
        }

        // 1. 우선순위 높은 컨테이너 탐색
        let container = doc.querySelector('.se-main-container') ||
            doc.querySelector('#postViewArea') ||
            doc.querySelector('.se_doc_viewer') ||
            doc.querySelector('.se-viewer') ||
            doc.querySelector('.post_ct');

        // [Fix] 컨테이너가 찾았더라도, 그 안에 텍스트가 너무 적으면(광고일 수 있음) 패스? -> 너무 엄격함. 해제.
        if (container) {
            return { element: container, score: 999999 + container.innerText.length };
        }

        // 2. 없으면 가장 텍스트가 많은 블록 찾기 (Fallback)
        const candidateTags = ['div', 'article', 'section', 'main', 'td', 'li']; // [Fix] li 추가 (목록형 광고 대비)
        const allCandidates = [];
        candidateTags.forEach(tag => {
            allCandidates.push(...Array.from(doc.querySelectorAll(tag)));
        });

        // 3. iframe 내부 재귀 탐색
        if (!isIframe) { // 무한 루프 방지 (1뎁스만)
            const iframes = doc.querySelectorAll('iframe');
            iframes.forEach(frame => {
                // [Fix] iframe 자체가 광고면 내부를 들여다보지 말 것! (재귀 방지)
                // junkSelectors에 걸리거나, src에 'ad', 'banner' 등이 포함되면 스킵
                if (junkSelectors.some(sel => {
                    try { return frame.matches(sel); } catch (e) { return false; }
                })) {
                    // console.log('Skipping ad iframe:', frame.src);
                    return;
                }

                if (frame.src && (frame.src.includes('ader.naver.com') || frame.src.includes('ad.'))) {
                    return;
                }

                try {
                    const frameDoc = frame.contentDocument || frame.contentWindow.document;
                    if (frameDoc) {
                        const result = searchCandidate(frameDoc, true);
                        if (result && result.element) {
                            // iframe 내부 요소는 직접 반환 불가 (DOM 트리 다름) -> frameDoc.body 전체를 후보로?
                            // 아니면 여기서 내용을 추출? 복잡함.
                            // 가장 간단한 방법: iframe document의 body를 후보로 추가.
                            allCandidates.push(frameDoc.body);
                        }
                    }
                } catch (e) { }
            });
        }

        const best = allCandidates.reduce((best, el) => {
            // style, script 태그는 제외
            if (!el || el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return best;

            // [Fix] 광고성 컨테이너 배제 (오탐 방지: product 등 제거)
            const id = el.id ? el.id.toLowerCase() : '';
            const cls = el.className ? (typeof el.className === 'string' ? el.className.toLowerCase() : '') : '';

            // 'product'는 본문일 수 있으므로 제거. 'ad_', 'banner' 등 명확한 것만.
            if (id.includes('ad_') || id.includes('banner') ||
                cls.includes('ad_') || cls.includes('banner') || cls.includes('revenue') ||
                id === 'ad' || cls === 'ad') {
                return best;
            }

            // [New] junkSelectors에 포함되면 즉시 탈락 (본인이 광고 컨테이너인 경우)
            // matches() 지원 여부 확인
            if (el.matches && junkSelectors.some(sel => {
                try { return el.matches(sel); } catch (e) { return false; }
            })) {
                return best;
            }

            // [New] 텍스트 내용 검사 (ader.naver.com 등)
            if (el.innerText && (
                el.innerText.includes('ader.naver.com') ||
                el.innerText.includes('HEIZE MOTORS')
            )) {
                return best;
            }

            // 텍스트 길이 비교
            const textLen = el.innerText ? el.innerText.length : 0;
            if (textLen > (best ? best.score : 0)) {
                return { element: el, score: textLen };
            }
            return best;
        }, null);

        return best;
    }

    const bestCandidate = searchCandidate(document);
    let mainContainer = bestCandidate ? bestCandidate.element : null;

    if (!mainContainer) {
        console.error('[Cliption] No suitable content container found even after global search.');
        // [Fix] body가 광고 덩어리일 수도 있으므로 최소한의 필터링 후 사용?
        // 일단 body 반환하되, junkSelectors가 나중에 처리하도록 둠.
        mainContainer = document.body;
    } else {
        console.log('[Cliption] Best container found:', mainContainer.tagName, mainContainer.id, mainContainer.className, 'Score:', bestCandidate ? bestCandidate.score : 0);
    }

    // 2. 광고 및 불필요 요소 제거 (Relaxed & Logged)
    junkSelectors.forEach(sel => {
        const elements = mainContainer.querySelectorAll(sel);
        if (elements.length > 0) {
            console.log(`[Cliption] Removing ${elements.length} elements matching selector: ${sel}`);
            elements.forEach(el => el.remove());
        }
    });

    // 텍스트 기반 삭제 (휴리스틱 강화)
    const nodes = mainContainer.querySelectorAll('div, section, p, h3, h4, strong, b');
    nodes.forEach(el => {
        if (!el.isConnected) return;
        const text = el.innerText.trim();

        // [New] 사용자 요청 "주목할 만한 상품" 등 다시 포함 (단, 정확도 높임)
        if (text === '광고' ||
            text.includes('파워링크') ||
            text.includes('NAVER 지식iN') ||
            text.includes('주목할 만한 상품') ||
            text.startsWith('NAVER잠깐')) {

            console.log(`[Cliption] Removing element with text (Heuristic): ${text.substring(0, 30)}...`);
            el.remove();

            // 만약 이 요소가 섹션 헤더였다면, 그 부모 컨테이너(섹션 전체)도 날려야 할 수 있음
            // 하지만 위험하므로 일단 본인만 삭제
        }
    });

    const imgs = Array.from(mainContainer.querySelectorAll('img'));
    console.log(`[Cliption] Processing ${imgs.length} images...`);

    // 3. 이미지 처리 및 절대경로 변환 (통합)
    // [Fix] 노션 API는 Data URL을 지원하지 않거나(용량 문제) 거부할 수 있음.
    // 또한 네이버 이미지는 Referrer 차단으로 인해 프록시가 필수임.
    imgs.forEach(img => {
        let src = img.getAttribute('data-source') || img.getAttribute('data-lazy-src') || img.src;

        // [New] 쇼핑 광고 이미지 필터링 (shopping-phinf)
        if (src && (src.includes('shopping-phinf') || src.includes('shop-phinf'))) {
            // console.log(`[Cliption] Filtering Shopping Image: ${src.substring(0, 30)}...`);
            img.remove();
            return;
        }

        if (src) {
            // 1. 절대 경로로 변환 (필수)
            try {
                src = new URL(src, document.baseURI).href;
            } catch (e) {
                // Invalid URL -> Skip or remove
                img.remove();
                return;
            }

            // 2. 네이버 이미지 프록시 처리 (weserv.nl)
            if (src.includes('pstatic.net') || src.includes('blog.naver.com') || src.includes('post-phinf')) {
                // SSL 대응: 그냥 전체 주소를 인코딩해서 넘기면 됨.
                // output=webp, w=800, q=80 최적화
                const proxyUrl = `https://images.weserv.nl/?url=${encodeURIComponent(src)}&output=webp&w=800&q=80`;

                img.setAttribute('src', proxyUrl);
                img.src = proxyUrl;
                img.setAttribute('data-original-src', src);

                // 가로/세로 속성 제거 (반응형 보장)
                img.removeAttribute('width');
                img.removeAttribute('height');
                img.style.width = 'auto';
                img.style.height = 'auto';

                // console.log(`[Cliption] Image Proxied: ${src.substring(0, 30)}... -> ${proxyUrl.substring(0, 50)}...`);
            } else {
                img.setAttribute('src', src);
                img.src = src;
            }

            // 가로 사이즈 제한 해제 (공통)
            img.style.maxWidth = '100%';
            img.style.display = 'block';
        } else {
            // src가 없는 이미지는 제거 (투명 gif 등)
            img.remove();
        }
    });

    // 4. 최종적으로 빈 태그(p, div, span) 및 hr 제거 (Aggressive Cleanup)
    // [Fix] 이전에 누락된 로직 복구
    for (let i = 0; i < 3; i++) {
        const emptyNodes = mainContainer.querySelectorAll('p, div, span, strong, b, em, i, u');
        emptyNodes.forEach(el => {
            // 자식 요소가 없고, 텍스트도 공백인 경우 (이미지, 비디오 등은 제외)
            if (el.children.length === 0 && !el.innerText.trim()) {
                el.remove();
            }
        });
    }

    // [New] HR 태그 제거 (구분선이 찌꺼기로 남는 경우 많음)
    mainContainer.querySelectorAll('hr').forEach(hr => hr.remove());

    // [New] 링크 중에 텍스트도 없고 이미지도 없는 "투명 링크" 제거
    mainContainer.querySelectorAll('a').forEach(a => {
        const hasImg = a.querySelector('img');
        const hasText = a.innerText.trim();
        if (!hasImg && !hasText) {
            a.remove();
        }
    });

    // 4. 링크 및 이미지 URL 절대 경로 변환 (Invalid URL 방지)
    const links = mainContainer.querySelectorAll('a');
    links.forEach(a => {
        try {
            if (a.href) {
                a.href = new URL(a.href, document.baseURI).href;
            }
        } catch (e) {
            console.error('Link normalization failed:', a.href);
        }
    });

    imgs.forEach(img => {
        try {
            if (img.src) {
                img.src = new URL(img.src, document.baseURI).href;
                img.setAttribute('src', img.src);
            }
        } catch (e) { }
    });

    const finalContent = mainContainer.innerHTML;
    console.log('[Cliption] Final content length:', finalContent.length);

    // 5. 최종 결과 반환
    return {
        title: document.title,
        url: window.location.href,
        content: finalContent,
        isRaw: true
    };
}
