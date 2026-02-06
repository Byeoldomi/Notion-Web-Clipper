document.addEventListener('DOMContentLoaded', () => {
    // 저장된 설정 로드
    chrome.storage.sync.get(['notionApiKey', 'notionDbId'], (items) => {
        if (items.notionApiKey) {
            document.getElementById('notion-api-key').value = items.notionApiKey;
        }
        if (items.notionDbId) {
            document.getElementById('notion-db-id').value = items.notionDbId;
        }
    });
});

document.getElementById('save-settings').addEventListener('click', () => {
    const apiKey = document.getElementById('notion-api-key').value.trim();
    const dbId = document.getElementById('notion-db-id').value.trim();
    const statusDiv = document.getElementById('status');

    if (!apiKey || !dbId) {
        statusDiv.textContent = 'API Key와 Database ID를 모두 입력해주세요.';
        statusDiv.style.color = 'red';
        return;
    }

    chrome.storage.sync.set({
        notionApiKey: apiKey,
        notionDbId: dbId
    }, () => {
        statusDiv.textContent = '설정이 저장되었습니다!';
        statusDiv.style.color = 'green';
        setTimeout(() => { statusDiv.textContent = ''; }, 2000);
    });
});
