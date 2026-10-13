// ==UserScript==
// @name         ChatGPT Web Enhanced: Copy & Bookmark
// @namespace    https://831.moe/
// @version      1.6.4
// @description  Copy selected text as Markdown, bookmark selections, and jump to them later. Works on ChatGPT Web.
// @author       cgluWxh
// @match        https://chat.openai.com/*
// @match        https://chatgpt.com/*
// @match        https://www.chatgpt.com/*
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @run-at       document-start
// @connect      app.831.moe
// @require      https://app.831.moe/console/moengine-sdk.global.js
// @updateURL    https://raw.githubusercontent.com/cgluWxh/GPTWeb-Enhanced/main/GPTWeb-Enhanced.user.js
// ==/UserScript==

(() => {
  'use strict';

  const interceptedChatGptAuth = {
    token: '',
    accountId: '',
  };

  installChatGptFetchInterceptor();
  const fetchInterceptorGuard = setInterval(
    installChatGptFetchInterceptor,
    1000
  );
  setTimeout(() => clearInterval(fetchInterceptorGuard), 30000);

  const appendCss = (css) => {
    const style = document.createElement('style');
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  };

  appendCss(`
    div.\\[position-visibility\\:anchors-visible\\][popover] {
      display: none !important;
    }
  `);

  function installChatGptFetchInterceptor() {
    const pageWindow =
      typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const nativeFetch = pageWindow.fetch;

    if (
      typeof nativeFetch !== 'function' ||
      nativeFetch.__tmBookmarkAuthInterceptor
    ) {
      return;
    }

    const wrappedFetch = function (input, init) {
      try {
        const rawUrl =
          typeof input === 'string' || input instanceof URL
            ? String(input)
            : input?.url || '';
        const url = new URL(rawUrl, location.origin);

        if (
          url.origin === location.origin &&
          url.pathname.startsWith('/backend-api/')
        ) {
          captureChatGptAuthHeaders(input?.headers);
          captureChatGptAuthHeaders(init?.headers);
        }
      } catch {
        // Authentication capture must never interfere with ChatGPT requests.
      }

      const responsePromise = nativeFetch.apply(this, arguments);

      try {
        const rawUrl =
          typeof input === 'string' || input instanceof URL
            ? String(input)
            : input?.url || '';
        const url = new URL(rawUrl, location.origin);

        if (
          url.origin === location.origin &&
          url.pathname === '/backend-api/f/conversation'
        ) {
          observeOutlineConversationRequest(input, init, responsePromise);
        }
      } catch {
        // Outline updates are best-effort and must not affect the request.
      }

      void Promise.resolve(responsePromise).then(response => {
        try {
          const url = new URL(response.url, location.origin);
          if (url.origin !== location.origin ||
              !/^\/backend-api\/conversations?\//.test(url.pathname) ||
              !/json/i.test(response.headers.get('content-type') || '')) return;
          const conversationId = decodeURIComponent(url.pathname.split('/')[2]);
          void response.clone().json().then(payload => {
            ingestConversationPayload(conversationId, payload, url.searchParams.has('before'));
          }).catch(() => {});
        } catch {
          // Response observation must not affect the page's fetch.
        }
      }).catch(() => {});
      return responsePromise;
    };

    try {
      Object.defineProperty(wrappedFetch, '__tmBookmarkAuthInterceptor', {
        value: true,
      });
      Object.defineProperty(wrappedFetch, 'name', { value: 'fetch' });
      wrappedFetch.toString = nativeFetch.toString.bind(nativeFetch);
      pageWindow.fetch = wrappedFetch;
    } catch (error) {
      console.debug('[Text Bookmarks] Unable to wrap page fetch:', error);
    }
  }

  function captureChatGptAuthHeaders(headers) {
    if (!headers) return;

    const authorization = readHeaderValue(headers, 'authorization');
    const accountId = readHeaderValue(headers, 'chatgpt-account-id');
    let captured = false;

    if (/^Bearer\s+\S+/i.test(authorization)) {
      interceptedChatGptAuth.token = authorization.replace(
        /^Bearer\s+/i,
        ''
      );
      captured = true;
    }
    if (accountId) {
      interceptedChatGptAuth.accountId = accountId;
      captured = true;
    }
    if (captured && !interceptedChatGptAuth.reported) {
      interceptedChatGptAuth.reported = true;
      console.debug('[Text Bookmarks] Captured ChatGPT request authentication');
    }
  }

  function readHeaderValue(headers, name) {
    try {
      if (typeof headers.get === 'function') {
        return headers.get(name) || '';
      }

      if (Array.isArray(headers)) {
        const entry = headers.find(
          item =>
            Array.isArray(item) &&
            String(item[0]).toLowerCase() === name
        );
        return entry ? String(entry[1]) : '';
      }

      for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === name) return String(value);
      }
    } catch {
      // Cross-realm Request/Headers objects can occasionally reject access.
    }

    return '';
  }

  function observeOutlineConversationRequest(input, init, responsePromise) {
    void readConversationRequestPayload(input, init)
      .then(async payload => {
        if (!payload || payload.action !== 'next') return;

        const conversationId =
          payload.conversation_id || getConversationId();

        if (!conversationId || conversationId !== getConversationId()) return;

        const response = await responsePromise;
        if (!response?.ok) return;

        const messages = Array.isArray(payload.messages)
          ? payload.messages
          : [];
        indexConversationMessages(conversationId, messages);
        upsertOutlineMessages(conversationId, messages, false, false);
      })
      .catch(error => {
        console.debug('[Text Bookmarks] Outline request ignored:', error);
      });
  }

  async function readConversationRequestPayload(input, init) {
    const body = init?.body;

    if (typeof body === 'string') {
      try { return JSON.parse(body); } catch { return null; }
    }

    if (body && typeof body === 'object' && !(body instanceof ReadableStream)) {
      return body;
    }

    if (typeof input?.clone === 'function') {
      try { return JSON.parse(await input.clone().text()); } catch { return null; }
    }

    return null;
  }

  // Content roots are not necessarily the elements that actually scroll.
  const SCROLL_ROOT_SELECTOR = [
    '[data-scroll-root]', '[data-app-action-timeline-scroll]',
    '.thread-scroll-container', '[data-conversation-transcript]',
    '[data-web-mobile-conversation]', '[data-mobile-thread-content]',
    'main', '[role="main"]',
  ].join(',');
  const STORAGE_PREFIX = 'tm-text-bookmarks:';
  const DATA_VERSION_KEY = `${STORAGE_PREFIX}data-version`;
  const DATA_VERSION = 2;
  const MESSAGE_SELECTOR = [
    '[data-message-id]', '[data-chatgpt-search-message-ids]',
    '[data-message-author-role]', '[data-chatgpt-search-unit-key]',
    '[class~="group/user-message"]', '[data-turn="user"]',
    '[data-turn="assistant"]', '[data-turn-key]', '[data-content-search-turn-key]',
  ].join(',');
  const TURN_CONTAINER_SELECTOR = [
    '[data-turn-id-container]:not([data-turn-id-container="client-created-root"])',
    '[data-testid^="conversation-turn-"]', '[data-turn-key]',
    '[data-content-search-turn-key]', '[data-turn="user"]',
    '[data-turn="assistant"]',
  ].join(',');
  const CONVERSATION_PAGE_SIZE = 10;
  const MAX_CONVERSATION_PAGES = 50;
  const DOM_PAGE_LOAD_TIMEOUT = 5000;
  const MESSAGE_MOUNT_TIMEOUT = 5000;
  const HIGHLIGHT_NAVIGATION_THROTTLE = 250;
  const IGNORED_TEXT_SELECTOR = [
    'script', 'style', 'noscript', 'textarea', 'input', 'select',
    'button', 'svg', '[aria-hidden="true"]', '.select-none',
    // KaTeX renders the same formula twice. Keep the visible .katex-html only.
    '.katex-mathml',
  ].join(',');

  const MAX_TITLE_LENGTH = 100;
  const OUTLINE_PREVIEW_LENGTH = 100;
  const OUTLINE_QUOTE_LENGTH = 40;
  const CONTEXT_LENGTH = 80;

  // Cloud sync (MoEngine). Set CLOUD_BASE_URL to your engine's public origin.
  // The engine must be reachable with the same scheme as this page (https).
  const CLOUD_BASE_URL = 'https://app.831.moe';
  const CLOUD_APP_ID = 'gptweb';
  const CLOUD_TOKEN_KEY = 'tm-bookmarks:cloud:token';
  const CLOUD_COLLECTION = 'bookmarks';
  const CLOUD_DB_NAME = 'moengine-gptweb';

  let cloudClient = null;
  let cloudKv = null;
  let bookmarkImportInput = null;

  migrateBookmarkData();

  let currentUrlKey = getUrlKey();
  let bookmarks = [];
  let pendingSelection = null;

  let bookmarkButton = null;
  let bookmarkWindow = null;
  let bookmarkList = null;
  let emptyMessage = null;
  let bookmarkPanel = null;
  let outlinePanel = null;
  let outlineList = null;
  let outlineEmptyMessage = null;
  let outlineLoadMoreSentinel = null;
  let bookmarkTabButton = null;
  let outlineTabButton = null;

  let highlightCleanupTimer = null;
  let autoExpandTimer = null;
  const replyTurnMonitorTimers = new Set();
  const conversationApiCache = new Map();
  const outlineHistoricalPageCache = new Map();
  const outlineMessages = new Map();
  const persistentHighlightRanges = new Map();
  const observedTurnContainers = new WeakSet();
  const intersectingTurnContainers = new Set();
  let persistentBookmarkHighlight = null;
  let persistentReplyHighlight = null;
  let persistentHighlightObserver = null;
  let persistentHighlightMutationObserver = null;
  let persistentHighlightRefreshTimer = null;
  let lastHighlightNavigationAt = -Infinity;
  let highlightNavigationInFlight = false;
  let highlightSingleClickTimer = null;
  let suppressNextHighlightDoubleClick = false;
  let outlineLoadedConversationId = '';
  let outlineLoadingPromise = null;
  let outlineLoadGeneration = 0;
  let outlineStatusMessage = '';
  let outlineNextBefore = null;
  let outlineLoadedPageCount = 0;
  let outlineHasMore = false;
  let outlinePageLoading = false;
  let outlineIntersectionObserver = null;
  let consumedBookmarkDeepLink = '';
  let activeBookmarkDeepLink = '';
  let sessionAuthPromise = null;
  let navigationConversationId = getConversationId();
  let navigationUrl = location.href;
  let navigationGeneration = 0;
  let outlineActiveId = '';
  let outlineActiveFrame = null;
  let outlineScrollHost = null;
  let outlineManualActiveUntil = 0;
  let outlineActiveTimer = null;
  let outlineJumpSequence = 0;
  let outlineMessageOrder = [];
  let outlineOrderConversationId = '';
  let outlineApiReady = false;
  let outlineDomTimer = null;
  let outlineDomRoot = null;
  let outlineDomSequence = 0;
  const outlineDomIds = new WeakMap();

  if (document.body) {
    init();
  } else {
    const bodyObserver = new MutationObserver(() => {
      if (!document.body) return;
      bodyObserver.disconnect();
      init();
    });
    bodyObserver.observe(document, { childList: true, subtree: true });
  }

  function init() {
    injectStyles();
    createBookmarkButton();
    createBookmarkWindow();

    document.addEventListener('mouseup', handleSelectionEnd, true);
    document.addEventListener(
      'dblclick',
      handlePersistentHighlightDoubleClick,
      true
    );
    document.addEventListener('keyup', handleKeyboardSelection, true);
    document.addEventListener('mousedown', handleDocumentMouseDown, true);
    document.addEventListener('selectionchange', handleSelectionChange);
    installUrlChangeListener();
    initializePersistentHighlights();
    document.addEventListener('scroll', event => {
      if (event.target.closest?.('#tm-bookmark-window')) return;
      queueOutlineActiveUpdate();
    }, { passive: true, capture: true });
    window.addEventListener('resize', queueOutlineActiveUpdate, { passive: true });

    renderBookmarks();
    syncWindowCollapsedAfterUrlSettles();
    void initializeBookmarks();
  }

  /**
   * Cloud sync / MoEngine adapter
   */

  function isCloudLoggedIn() {
    return Boolean(localStorage.getItem(CLOUD_TOKEN_KEY));
  }

  function getCloudClient() {
    if (typeof MoEngine === 'undefined') {
      throw new Error('MoEngine SDK not loaded');
    }
    if (cloudClient === null) {
      const gmFetch =
        typeof GM !== 'undefined' && typeof GM.xmlHttpRequest === 'function'
          ? MoEngine.createGmFetch(details => GM.xmlHttpRequest(details))
          : undefined;
      cloudClient = MoEngine.createMoEngineClient({
        baseUrl: CLOUD_BASE_URL,
        appId: CLOUD_APP_ID,
        accessToken: () => localStorage.getItem(CLOUD_TOKEN_KEY),
        ...(gmFetch ? { fetch: gmFetch } : {}),
      });
    }
    return cloudClient;
  }

  async function ensureCloudKv() {
    if (cloudKv !== null) return cloudKv;
    const client = getCloudClient();
    cloudKv = await client.openKv({
      collection: CLOUD_COLLECTION,
      storage: new MoEngine.IndexedDbKvStorage({
        dbName: CLOUD_DB_NAME,
        storeName: CLOUD_COLLECTION,
      }),
    });
    return cloudKv;
  }

  async function cloudLoad(urlKey) {
    const kv = await ensureCloudKv();
    const value = await kv.getItem(urlKey);
    return Array.isArray(value) ? value : [];
  }

  async function cloudSave(urlKey, storedBookmarks) {
    const kv = await ensureCloudKv();
    await kv.setItem(urlKey, storedBookmarks);
  }

  async function cloudRemove(urlKey) {
    const kv = await ensureCloudKv();

    if (typeof kv.removeItem === 'function') {
      await kv.removeItem(urlKey);
      return;
    }

    if (typeof kv.deleteItem === 'function') {
      await kv.deleteItem(urlKey);
      return;
    }

    throw new Error('Cloud KV storage does not support key removal');
  }

  async function loadBookmarks(urlKey = currentUrlKey) {
    if (isCloudLoggedIn()) {
      try {
        const cloud = await cloudLoad(urlKey);
        return Array.isArray(cloud) ? cloud : [];
      } catch (error) {
        console.error('[Text Bookmarks] Cloud load failed, falling back to local:', error);
      }
    }
    try {
      const parsed = JSON.parse(localStorage.getItem(getStorageKey(urlKey)));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async function saveBookmarks() {
    try {
      if (isCloudLoggedIn()) {
        if (bookmarks.length) {
          await cloudSave(currentUrlKey, bookmarks);
        } else {
          await cloudRemove(currentUrlKey);
        }
        return;
      }
      const storageKey = getStorageKey();

      if (bookmarks.length) {
        localStorage.setItem(storageKey, JSON.stringify(bookmarks));
      } else {
        localStorage.removeItem(storageKey);
      }
    } catch (error) {
      console.error('[Text Bookmarks] Save failed:', error);
      showToast('Bookmark save failed');
    }
  }

  async function refreshBookmarks(urlKey) {
    bookmarks = await loadBookmarks(urlKey);
    renderBookmarks();
    syncWindowCollapsedAfterUrlSettles();
    resetPersistentHighlights();
    schedulePersistentHighlightRefresh();
    void maybeJumpToLinkedBookmark();
  }

  async function initializeBookmarks() {
    if (!isCloudLoggedIn()) {
      await refreshBookmarks(currentUrlKey);
      return;
    }

    try {
      await getCloudClient().auth.me();
      await refreshBookmarks(currentUrlKey);
    } catch (error) {
      if (error?.status === 401) {
        localStorage.removeItem(CLOUD_TOKEN_KEY);
        cloudClient = null;
        cloudKv = null;
        showToast('Cloud login expired. Please log in again.');
        return;
      }
      console.error('[Text Bookmarks] Cloud login check failed:', error);
      showToast('Unable to verify cloud login');
    }
  }

  async function ssoLogin() {
    if (typeof MoEngine === 'undefined') {
      showToast('MoEngine SDK is not loaded');
      return;
    }
    const client = getCloudClient();
    const state = crypto.randomUUID();
    let engineOrigin;
    try {
      engineOrigin = new URL(CLOUD_BASE_URL).origin;
    } catch {
      showToast('Invalid cloud service URL');
      return;
    }
    // 回调落在引擎自带的固定中继页（全局窄放行），页面把 code/state 经
    // postMessage 交回主窗口；主窗口再用 GM 运输层做 exchange，避免被
    // ChatGPT SPA 清参、也绕开页面 CORS/混合内容。
    const callbackUrl = `${engineOrigin}/console/sso-callback.html`;
    let ssoUrl;
    try {
      ssoUrl = new URL(client.auth.buildSsoLoginUrl(callbackUrl, state));
      if (ssoUrl.origin !== engineOrigin || ssoUrl.protocol !== 'https:') {
        throw new Error('Untrusted SSO origin');
      }
    } catch {
      showToast('Invalid SSO login URL');
      return;
    }
    const popup = window.open(ssoUrl.href, 'moengine-sso', 'width=460,height=640');

    if (!popup) {
      showToast('Popup blocked: allow popups for SSO login');
      return;
    }

    const result = await new Promise(resolve => {
      const deadline = Date.now() + 120000;
      const onMessage = event => {
        const data = event.data;

        if (
          data &&
          data.type === 'moengine:sso' &&
          data.state === state &&
          event.origin === engineOrigin
        ) {
          window.removeEventListener('message', onMessage);
          resolve(data);
        }
      };
      window.addEventListener('message', onMessage);

      const poll = setInterval(() => {
        if (popup.closed || Date.now() > deadline) {
          clearInterval(poll);
          window.removeEventListener('message', onMessage);
          resolve(null);
        }
      }, 500);
    });

    if (!popup.closed) popup.close();

    if (!result || !result.code) {
      showToast('SSO login cancelled or timed out');
      return;
    }

    try {
      const grant = await client.auth.exchange({
        code: result.code,
        callbackUrl,
        deviceName: 'GPTWebEnhanced',
      });
      localStorage.setItem(CLOUD_TOKEN_KEY, grant.access_token);
      cloudClient = null;
      cloudKv = null;
      await migrateLocalToCloud();
      await refreshBookmarks(currentUrlKey);
      showToast('Logged in & synced to cloud');
    } catch (error) {
      console.error('[Text Bookmarks] SSO exchange or cloud sync failed:', error);
      showToast(`SSO login failed: ${error?.message || 'exchange error'}`);
    }
  }

  async function cloudLogout() {
    const client = cloudClient;
    if (client && isCloudLoggedIn()) {
      try {
        await client.auth.logout();
      } catch {
        // Best-effort; token is revoked locally regardless.
      }
    }
    localStorage.removeItem(CLOUD_TOKEN_KEY);
    cloudClient = null;
    cloudKv = null;
    await refreshBookmarks(currentUrlKey);
    showToast('Logged out, using local storage');
  }

  async function migrateLocalToCloud() {
    const entries = [];

    for (let index = 0; index < localStorage.length; index++) {
      const storageKey = localStorage.key(index);

      if (
        !storageKey?.startsWith(STORAGE_PREFIX) ||
        storageKey === DATA_VERSION_KEY
      ) {
        continue;
      }

      const urlKey = storageKey.slice(STORAGE_PREFIX.length);

      if (!urlKey) continue;

      let storedBookmarks;

      try {
        storedBookmarks = JSON.parse(localStorage.getItem(storageKey));
      } catch {
        continue;
      }

      if (Array.isArray(storedBookmarks) && storedBookmarks.length) {
        entries.push([urlKey, storedBookmarks]);
      }
    }

    for (const [urlKey, storedBookmarks] of entries) {
      await cloudSave(urlKey, storedBookmarks);
    }

    if (entries.length) {
      showToast(`Uploaded ${entries.length} bookmark lists to cloud`);
    }
  }

  function showCloudMenu(x, y) {
    removeCloudMenu();

    const loggedIn = isCloudLoggedIn();
    const menu = document.createElement('div');
    menu.id = 'tm-cloud-menu';

    const addItem = (label, fn) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.textContent = label;
      item.addEventListener('click', () => {
        removeCloudMenu();
        void fn();
      });
      menu.appendChild(item);
      return item;
    };

    const authLabel = loggedIn
      ? 'Cloud Sync: Logout'
      : `Cloud Sync: SSO Login (${CLOUD_BASE_URL})`;
    addItem(authLabel, async () => {
      if (loggedIn) {
        await cloudLogout();
      } else {
        await ssoLogin();
      }
    });
    addItem('Export backup', exportBookmarkBackup);
    addItem('Import backup', () => bookmarkImportInput?.click());

    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - 180))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - 140))}px`;
    document.documentElement.appendChild(menu);

    const closeOnOutside = event => {
      if (!menu.contains(event.target)) {
        removeCloudMenu();
        document.removeEventListener('mousedown', closeOnOutside);
      }
    };
    setTimeout(() => {
      document.addEventListener('mousedown', closeOnOutside);
    }, 0);
  }

  function removeCloudMenu() {
    document.querySelector('#tm-cloud-menu')?.remove();
  }

  /**
   * Selection handling
   */

  function handleSelectionEnd(event) {
    // Wait for the selection to be updated before checking it.
    requestAnimationFrame(() => {
      if (!handlePersistentHighlightMouseUp(event)) {
        showBookmarkButtonForCurrentSelection(event.clientX, event.clientY);
      }
    });
  }

  function handlePersistentHighlightMouseUp(event) {
    if (
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey ||
      typeof CSS.highlights?.highlightsFromPoint !== 'function'
    ) {
      return false;
    }

    const target = getParentElement(event.target);

    if (
      !target ||
      bookmarkButton?.contains(target) ||
      bookmarkWindow?.contains(target) ||
      target.closest(
        '#tm-cloud-menu, a, button, input, textarea, select, [contenteditable="true"]'
      )
    ) {
      return false;
    }

    const hit = findPersistentHighlightAtPoint(
      event.clientX,
      event.clientY
    );

    if (!hit) return false;

    const selection = window.getSelection();

    // A mouseup that completes a drag selection must keep the normal
    // selection/bookmark workflow instead of turning into navigation.
    if (
      selection &&
      !selection.isCollapsed &&
      selection.toString().trim() &&
      event.detail <= 1
    ) {
      return false;
    }

    if (event.detail > 1) {
      clearTimeout(highlightSingleClickTimer);
      highlightSingleClickTimer = null;
      suppressNextHighlightDoubleClick = true;
      setTimeout(() => {
        suppressNextHighlightDoubleClick = false;
      }, 0);
      hideBookmarkButton();
      clearBrowserSelection();

      if (highlightNavigationInFlight) return true;

      if (hit.kind === 'target' && !hit.bookmark.replyContent) {
        startReplyFromBookmarkHighlight(hit);
      } else {
        runHighlightNavigation(hit);
      }
      return true;
    }

    clearTimeout(highlightSingleClickTimer);
    highlightSingleClickTimer = window.setTimeout(() => {
      highlightSingleClickTimer = null;
      selectPersistentHighlightRange(
        hit.range,
        event.clientX,
        event.clientY
      );
    }, 220);
    return true;
  }

  function handlePersistentHighlightDoubleClick(event) {
    if (suppressNextHighlightDoubleClick) {
      suppressNextHighlightDoubleClick = false;
      event.preventDefault();
      return;
    }

    if (
      typeof CSS.highlights?.highlightsFromPoint !== 'function' ||
      !findPersistentHighlightAtPoint(event.clientX, event.clientY)
    ) {
      return;
    }

    event.preventDefault();
    hideBookmarkButton();
    clearBrowserSelection();
  }

  function selectPersistentHighlightRange(range, x, y) {
    const startElement = getParentElement(range?.startContainer);
    const endElement = getParentElement(range?.endContainer);

    if (!startElement?.isConnected || !endElement?.isConnected) return null;

    const selection = window.getSelection();
    const selectedRange = range.cloneRange();
    selection?.removeAllRanges();
    selection?.addRange(selectedRange);
    showBookmarkButtonForCurrentSelection(x, y);
    return pendingSelection;
  }

  function startReplyFromBookmarkHighlight(hit) {
    const selectionInfo = selectPersistentHighlightRange(hit.range);

    if (!selectionInfo) {
      showToast('Cannot select this Bookmark');
      return;
    }

    replyToPendingSelection(hit.bookmark.id);
  }

  function runHighlightNavigation(hit) {
    const now = performance.now();

    if (now - lastHighlightNavigationAt < HIGHLIGHT_NAVIGATION_THROTTLE) {
      return;
    }

    lastHighlightNavigationAt = now;
    highlightNavigationInFlight = true;

    const navigation = hit.kind === 'reply'
      ? jumpToBookmark(hit.bookmark)
      : jumpToReply(hit.bookmark);

    void Promise.resolve(navigation)
      .catch(error => {
        console.error('[Text Bookmarks] Highlight navigation failed:', error);
      })
      .finally(() => {
        highlightNavigationInFlight = false;
      });
  }

  function findPersistentHighlightAtPoint(x, y) {
    const hits = CSS.highlights.highlightsFromPoint(x, y);
    const candidates = [];

    for (const hit of hits) {
      if (
        hit.highlight !== persistentBookmarkHighlight &&
        hit.highlight !== persistentReplyHighlight
      ) {
        continue;
      }

      const hitRanges = new Set(hit.ranges);

      for (const entry of persistentHighlightRanges.values()) {
        if (
          entry.highlight !== hit.highlight ||
          !hitRanges.has(entry.range)
        ) {
          continue;
        }

        const bookmark = bookmarks.find(
          item => item.id === entry.bookmarkId
        );

        if (bookmark) {
          candidates.push({
            bookmark,
            kind: entry.kind,
            range: entry.range,
          });
        }
      }
    }

    candidates.sort((left, right) => {
      if (left.kind !== right.kind) {
        return left.kind === 'reply' ? -1 : 1;
      }

      const leftLength = left.range.toString().length;
      const rightLength = right.range.toString().length;

      if (leftLength !== rightLength) {
        return leftLength - rightLength;
      }

      return bookmarks.indexOf(left.bookmark) -
        bookmarks.indexOf(right.bookmark);
    });

    return candidates[0] || null;
  }

  function handleKeyboardSelection(event) {
    if (
      event.key === 'Shift' ||
      event.key.startsWith('Arrow') ||
      event.key === 'Home' ||
      event.key === 'End' ||
      event.key === 'PageUp' ||
      event.key === 'PageDown'
    ) {
      requestAnimationFrame(() => {
        showBookmarkButtonForCurrentSelection();
      });
    }
  }

  function handleSelectionChange() {
    const selection = window.getSelection();

    if (!selection || selection.isCollapsed || !selection.toString().trim()) {
      hideBookmarkButton();
    }
  }

  function handleDocumentMouseDown(event) {
    if (highlightSingleClickTimer) {
      clearTimeout(highlightSingleClickTimer);
      highlightSingleClickTimer = null;
    }

    if (
      bookmarkButton?.contains(event.target) ||
      bookmarkWindow?.contains(event.target)
    ) {
      return;
    }

    hideBookmarkButton();
  }

  function showBookmarkButtonForCurrentSelection(fallbackX, fallbackY) {
    const selectionInfo = getCurrentSelectionInfo();

    if (!selectionInfo) {
      hideBookmarkButton();
      return;
    }

    pendingSelection = selectionInfo;

    const rangeRect = getUsefulRangeRect(selectionInfo.range);

    let x;
    let y;

    if (rangeRect) {
      x = rangeRect.right;
      y = rangeRect.bottom + 8;
    } else if (
      Number.isFinite(fallbackX) &&
      Number.isFinite(fallbackY)
    ) {
      x = fallbackX;
      y = fallbackY + 10;
    } else {
      x = window.innerWidth / 2;
      y = window.innerHeight / 2;
    }

    bookmarkButton.style.display = 'flex';

    requestAnimationFrame(() => {
      const buttonRect = bookmarkButton.getBoundingClientRect();
      const margin = 8;

      const boundedX = Math.min(
        Math.max(margin, x),
        window.innerWidth - buttonRect.width - margin
      );

      const boundedY = Math.min(
        Math.max(margin, y),
        window.innerHeight - buttonRect.height - margin
      );

      bookmarkButton.style.left = `${boundedX}px`;
      bookmarkButton.style.top = `${boundedY}px`;
    });
  }

  function getCurrentSelectionInfo() {
    const selection = window.getSelection();

    if (
      !selection ||
      selection.rangeCount === 0 ||
      selection.isCollapsed
    ) {
      return null;
    }

    const text = selection.toString().trim();

    if (!text) {
      return null;
    }

    const range = selection.getRangeAt(0);
    const scrollRoot = getContainingScrollRoot(range);

    if (!scrollRoot) {
      return null;
    }

    // Prevent selections that span outside the scroll root, which can happen
    if (
      !scrollRoot.contains(range.startContainer) ||
      !scrollRoot.contains(range.endContainer)
    ) {
      return null;
    }

    const selectedFormulas = getIntersectedKatexElements(scrollRoot, range);
    const selectedFormula =
      selectedFormulas.length === 1 &&
      isRangeInsideKatex(range, selectedFormulas[0])
        ? selectedFormulas[0]
        : null;
    const formulaLatex = selectedFormula
      ? getKatexLatex(selectedFormula)
      : '';
    const absoluteOffsets =
      getCanonicalRangeOffsets(scrollRoot, range) ||
      (selectedFormulas.length ? { start: 0, end: 0 } : null);

    if (!absoluteOffsets) {
      return null;
    }

    const fullText = getCanonicalRootText(scrollRoot);
    const start = absoluteOffsets.start;
    const end = absoluteOffsets.end;
    const selectedLatexText = selectedFormulas
      .map(getKatexMarkdown)
      .filter(Boolean)
      .join(' ');
    const canonicalText =
      (formulaLatex ? `$${formulaLatex}$` : '') ||
      fullText.slice(start, end).trim() ||
      selectedLatexText ||
      text;

    if (!canonicalText) {
      return null;
    }
    const message = getParentElement(range.commonAncestorContainer)
      ?.closest(MESSAGE_SELECTOR);
    const turnID = getTurnIndex(
      getParentElement(range.commonAncestorContainer)
    );
    const turnContainer = getParentElement(range.commonAncestorContainer)
      ?.closest(TURN_CONTAINER_SELECTOR);
    const messageOffsets = message
      ? getCanonicalRangeOffsets(message, range)
      : null;

    return {
      range: range.cloneRange(),
      scrollRoot,
      text: canonicalText,
      formulaLatex: formulaLatex || null,
      turnID,
      start,
      end,
      prefix: fullText.slice(
        Math.max(0, start - CONTEXT_LENGTH),
        start
      ),
      suffix: fullText.slice(
        end,
        Math.min(fullText.length, end + CONTEXT_LENGTH)
      ),
      rootIndex: getScrollRootIndex(scrollRoot),
      messageId: getMessageId(message),
      messageRole: getMessageRole(message),
      conversationId: getConversationId(),
      turnContainerId:
        getContainerId(turnContainer),
      messageStart: messageOffsets?.start ?? null,
      messageEnd: messageOffsets?.end ?? null,
      startPath: getNodePath(scrollRoot, range.startContainer),
      startOffset: range.startOffset,
      endPath: getNodePath(scrollRoot, range.endContainer),
      endOffset: range.endOffset,
    };
  }

  function getContainingScrollRoot(range) {
    const startElement = getParentElement(range.startContainer);
    const root = getConversationRoot(startElement);
    if (!root || !root.contains(range.endContainer) ||
        startElement?.closest('#tm-bookmark-window, #prompt-textarea, [contenteditable="true"]')) {
      return null;
    }
    // Do not treat selections in the composer/sidebar as message selections.
    const startMessage = startElement?.closest(MESSAGE_SELECTOR);
    const endMessage = getParentElement(range.endContainer)?.closest(MESSAGE_SELECTOR);
    return startMessage && endMessage ? root : null;
  }

  function getConversationRoot(element = null) {
    if (element) {
      if (!isConversationElement(element)) return null;
      const root = element.closest?.(SCROLL_ROOT_SELECTOR);
      return isConversationElement(root) ? root : null;
    }
    for (const selector of SCROLL_ROOT_SELECTOR.split(',')) {
      const roots = [...document.querySelectorAll(selector)];
      const root = roots.find(node => isConversationElement(node) &&
        node.querySelector(`${MESSAGE_SELECTOR},${TURN_CONTAINER_SELECTOR}`));
      if (root) return root;
    }
    return null;
  }

  function isConversationElement(element) {
    if (!element?.isConnected || element.nodeType !== Node.ELEMENT_NODE ||
        element.closest('[data-app-shell-active-page="false"], [hidden], [aria-hidden="true"], #tm-bookmark-window')) {
      return false;
    }
    // SPA navigation retains previous transcripts in connected but hidden
    // workspaces. Checking only the message's own display misses those trees.
    for (let current = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden' ||
          style.visibility === 'collapse' || style.contentVisibility === 'hidden') return false;
    }
    return true;
  }

  function getMessageId(element) {
    if (!element) return null;
    const selector = '[data-message-id], [data-chatgpt-search-message-ids]';
    const node = element.matches?.(selector) ? element :
      element.querySelector?.(selector) || element.closest?.(selector);
    const ids = node?.getAttribute('data-message-id') ||
      node?.getAttribute('data-chatgpt-search-message-ids');
    if (ids) return ids.trim().split(/[\s,]+/)[0];
    return getContainerId(element.closest?.(TURN_CONTAINER_SELECTOR));
  }

  function getMessageRole(element) {
    const node = element?.closest?.('[data-message-author-role], [data-turn], [data-chatgpt-search-unit-key], [class~="group/user-message"]');
    return node?.getAttribute('data-message-author-role') ||
      node?.getAttribute('data-turn') ||
      node?.getAttribute('data-chatgpt-search-unit-key')?.split(':').at(-1) ||
      (node?.matches('[class~="group/user-message"]') ? 'user' : null);
  }

  function getContainerId(element) {
    return element?.getAttribute('data-turn-id-container') ||
      element?.getAttribute('data-turn-key') ||
      element?.getAttribute('data-content-search-turn-key') ||
      element?.getAttribute('data-message-id') || null;
  }

  function getMessageElements(root = getConversationRoot()) {
    if (!root) return [];
    const nodes = [
      ...(root.matches?.(MESSAGE_SELECTOR) ? [root] : []),
      ...root.querySelectorAll(MESSAGE_SELECTOR),
    ].filter(isConversationElement);
    // Multiple attributes can describe the same message at different depths.
    return nodes.filter(node => !nodes.some(other => other !== node && node.contains(other)));
  }

  function getScrollHost(element) {
    const activeElement = isConversationElement(element) ? element : getConversationRoot();
    return findScrollableAncestor(activeElement) || document.scrollingElement || document.documentElement;
  }

  function getScrollBounds(host) {
    const distance = Math.max(0, host.scrollHeight - host.clientHeight);
    return getComputedStyle(host).flexDirection === 'column-reverse'
      ? { minimum: -distance, maximum: 0 }
      : { minimum: 0, maximum: distance };
  }

  function getIntersectedKatexElements(root, range) {
    return [...root.querySelectorAll('.katex')].filter(element => {
      try {
        return range.intersectsNode(element);
      } catch {
        return false;
      }
    });
  }

  function getKatexMarkdown(element) {
    const rawTex = getKatexLatex(element);

    return rawTex
      ? `$${rawTex}$`
      : '';
  }

  function getKatexLatex(element) {
    return element
      .closest('[data-math-source]')
      ?.getAttribute('data-math-source')
      ?.trim() ?? '';
  }

  function isRangeInsideKatex(range, katexElement) {
    return (
      getParentElement(range.startContainer)?.closest('.katex') ===
        katexElement &&
      getParentElement(range.endContainer)?.closest('.katex') ===
        katexElement
    );
  }

  function getParentElement(node) {
    if (!node) return null;
    return node.nodeType === Node.ELEMENT_NODE
      ? node
      : node.parentElement;
  }

  /**
   * Bookmark creation
   */

  function createBookmarkFromPendingSelection(
    replyContent = '',
    selectionInfo = pendingSelection,
    replyTurnID = null,
    replyQuestion = '',
    upgradeBookmarkId = null
  ) {
    if (!selectionInfo) {
      hideBookmarkButton();
      return false;
    }

    const upgradeIndex = upgradeBookmarkId
      ? bookmarks.findIndex(bookmark => bookmark.id === upgradeBookmarkId)
      : -1;
    const existingIndex = upgradeIndex !== -1
      ? upgradeIndex
      : bookmarks.findIndex(bookmark =>
          isSameBookmarkLocation(bookmark, selectionInfo)
        );

    if (existingIndex !== -1) {
      const [existingBookmark] = bookmarks.splice(existingIndex, 1);
      existingBookmark.createdAt = Date.now();
      if (isValidTurnID(selectionInfo.turnID)) {
        existingBookmark.turnID = selectionInfo.turnID;
      }
      backfillSelectionLocator(existingBookmark, selectionInfo);
      if (replyContent) {
        existingBookmark.replyContent = replyContent.trim();
        applyReplyLocator(existingBookmark, replyTurnID);
        applyReplyQuestion(existingBookmark, replyQuestion);
      }
      bookmarks.unshift(existingBookmark);
      saveBookmarks();
      void enrichBookmarkLocators(existingBookmark);
      renderBookmarks();
      setPersistentHighlightRange(
        existingBookmark.id,
        'target',
        selectionInfo.range.cloneRange()
      );
      schedulePersistentHighlightRefresh();

      hideBookmarkButton();
      clearBrowserSelection();
      setWindowCollapsed(false);
      flashWindow();
      showToast('Bookmark Updated');
      return {
        status: 'updated',
        bookmark: existingBookmark,
      };
    }

    const bookmark = {
      id: crypto.randomUUID?.() ?? createFallbackId(),
      createdAt: Date.now(),
      locatorVersion: 2,

      text: selectionInfo.text,
      formulaLatex: selectionInfo.formulaLatex,
      replyContent: replyContent.trim() || null,
      replyQuestion: String(replyQuestion ?? '').trim() || null,
      turnID: selectionInfo.turnID,
      replyTurnID: isValidTurnID(replyTurnID)
        ? replyTurnID
        : replyTurnID?.turnID ?? null,

      rootIndex: selectionInfo.rootIndex,

      start: selectionInfo.start,
      end: selectionInfo.end,

      prefix: selectionInfo.prefix,
      suffix: selectionInfo.suffix,
      messageId: selectionInfo.messageId,
      messageRole: selectionInfo.messageRole,
      conversationId: selectionInfo.conversationId || getConversationId(),
      turnContainerId: selectionInfo.turnContainerId,
      turnContainerIds: selectionInfo.turnContainerId
        ? [selectionInfo.turnContainerId]
        : [],
      messageStart: selectionInfo.messageStart,
      messageEnd: selectionInfo.messageEnd,

      startPath: selectionInfo.startPath,
      startOffset: selectionInfo.startOffset,
      endPath: selectionInfo.endPath,
      endOffset: selectionInfo.endOffset,
    };

    applyReplyLocator(bookmark, replyTurnID);
    applyReplyQuestion(bookmark, replyQuestion);
    bookmarks.unshift(bookmark);
    saveBookmarks();
    void enrichBookmarkLocators(bookmark);
    renderBookmarks();
    setPersistentHighlightRange(
      bookmark.id,
      'target',
      selectionInfo.range.cloneRange()
    );
    schedulePersistentHighlightRefresh();

    hideBookmarkButton();
    clearBrowserSelection();

    setWindowCollapsed(false);
    flashWindow();
    return {
      status: 'added',
      bookmark,
    };
  }

  function isSameBookmarkLocation(bookmark, selectionInfo) {
    if (
      bookmark.messageId &&
      bookmark.messageId === selectionInfo.messageId &&
      hasNonEmptyOffsets(bookmark.messageStart, bookmark.messageEnd) &&
      hasNonEmptyOffsets(
        selectionInfo.messageStart,
        selectionInfo.messageEnd
      ) &&
      bookmark.messageStart === selectionInfo.messageStart &&
      bookmark.messageEnd === selectionInfo.messageEnd
    ) {
      return true;
    }

    if (
      bookmark.rootIndex === selectionInfo.rootIndex &&
      hasNonEmptyOffsets(bookmark.start, bookmark.end) &&
      hasNonEmptyOffsets(selectionInfo.start, selectionInfo.end) &&
      bookmark.start === selectionInfo.start &&
      bookmark.end === selectionInfo.end
    ) {
      return true;
    }

    return (
      bookmark.rootIndex === selectionInfo.rootIndex &&
      bookmark.startOffset === selectionInfo.startOffset &&
      bookmark.endOffset === selectionInfo.endOffset &&
      areNodePathsEqual(bookmark.startPath, selectionInfo.startPath) &&
      areNodePathsEqual(bookmark.endPath, selectionInfo.endPath)
    );
  }

  function backfillSelectionLocator(bookmark, selectionInfo) {
    bookmark.locatorVersion = 2;
    bookmark.locatorUpdatedAt = Date.now();
    bookmark.conversationId =
      selectionInfo.conversationId ||
      bookmark.conversationId ||
      getConversationId();
    bookmark.messageId = selectionInfo.messageId || bookmark.messageId;
    bookmark.messageRole = selectionInfo.messageRole || bookmark.messageRole;

    if (selectionInfo.turnContainerId) {
      bookmark.turnContainerId = selectionInfo.turnContainerId;
      bookmark.turnContainerIds = mergeUniqueIds(
        bookmark.turnContainerIds,
        [selectionInfo.turnContainerId]
      );
    }
  }

  function applyReplyLocator(bookmark, locator) {
    if (isValidTurnID(locator)) {
      bookmark.replyTurnID = locator;
      return;
    }

    if (!locator || typeof locator !== 'object') {
      return;
    }

    if (isValidTurnID(locator.turnID)) {
      bookmark.replyTurnID = locator.turnID;
    }
    if (locator.messageId) {
      bookmark.replyMessageId = locator.messageId;
    }
    if (locator.messageRole) {
      bookmark.replyMessageRole = locator.messageRole;
    }
    if (locator.turnContainerId) {
      bookmark.replyTurnContainerId = locator.turnContainerId;
      bookmark.replyTurnContainerIds = mergeUniqueIds(
        bookmark.replyTurnContainerIds,
        [locator.turnContainerId]
      );
    }
  }

  function applyReplyQuestion(bookmark, replyQuestion) {
    const question = String(replyQuestion ?? '').trim();

    if (!question) return;

    bookmark.replyQuestion = question;

    if (!bookmark.title || bookmark.autoGeneratedTitle) {
      const quote = truncateUnicode(
        bookmark.text,
        OUTLINE_QUOTE_LENGTH
      );
      bookmark.title = `${quote} → ${normalizeText(question)}`;
      bookmark.autoGeneratedTitle = true;
    }
  }

  function getBookmarkDisplayTitle(bookmark) {
    if (bookmark.autoGeneratedTitle && bookmark.replyQuestion) {
      const quote = truncateUnicode(
        bookmark.text,
        OUTLINE_QUOTE_LENGTH
      );
      return `${quote} → ${normalizeText(bookmark.replyQuestion)}`;
    }

    return bookmark.title || bookmark.text;
  }

  function hasNonEmptyOffsets(start, end) {
    return (
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      end > start
    );
  }

  function areNodePathsEqual(left, right) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => value === right[index])
    );
  }

  /**
   * Jumping and locating
   */

  async function jumpToBookmark(bookmark) {
    const generation = navigationGeneration;
    if (performBookmarkJump(bookmark, false)) {
      void enrichBookmarkLocators(bookmark);
      return;
    }

    showToast('Locating Bookmark…');

    try {
      const mounted = await ensureLocatorMounted(bookmark, 'target');
      if (mounted) await wait(100);
      if (generation !== navigationGeneration) return;
      if (performBookmarkJump(bookmark, false)) {
        return;
      }

      // Legacy numeric indices are only a last-resort hint. The text must
      // still match before any recovered locator is persisted.
      discardInvalidTurnID(bookmark, 'turnID');
      const legacyTurn = findTurnContainer(bookmark.turnID);

      if (legacyTurn) {
        legacyTurn.scrollIntoView({ behavior: 'instant', block: 'center' });
        await wait(500);
        if (performBookmarkJump(bookmark, false)) {
          return;
        }
      }
    } catch (error) {
      console.error('[Text Bookmarks] Bookmark recovery failed:', error);
    }

    showToast('Cannot find this text, the page content may have changed');
  }

  function performBookmarkJump(bookmark, showFailure = true) {
    const scrollRoot = resolveScrollRoot(bookmark);

    if (!scrollRoot) {
      if (showFailure) showToast('Cannot find data-scroll-root');
      return false;
    }

    const range = locateAnchoredBookmarkRange(scrollRoot, bookmark);

    if (!range) {
      if (showFailure) {
        showToast('Cannot find this text, the page content may have changed');
      }
      return false;
    }

    const targetElement = getParentElement(range.startContainer);

    if (!isConversationElement(targetElement) || !scrollRoot.contains(targetElement)) {
      if (showFailure) showToast('Cannot locate the target element in the active conversation');
      return false;
    }

    if (!scrollRangeToCenter(scrollRoot, range)) return false;
    backfillMountedLocator(bookmark, 'target', targetElement);
    highlightRange(range);

    // ChatGPT may virtualize or re-render messages in response to the first
    // scroll. In the next macrotask, resolve both the root and Range again
    // instead of reusing DOM nodes that may already be detached.
    const generation = navigationGeneration;
    setTimeout(() => {
      if (generation !== navigationGeneration) return;
      const freshScrollRoot = resolveScrollRoot(bookmark);

      if (!freshScrollRoot) {
        return;
      }

      const freshRange = locateAnchoredBookmarkRange(
        freshScrollRoot,
        bookmark
      );

      if (!freshRange) {
        return;
      }

      scrollRangeToCenter(freshScrollRoot, freshRange);
      highlightRange(freshRange);
    }, 500);
    return true;
  }

  async function jumpToReply(bookmark) {
    const generation = navigationGeneration;
    const replyContent = normalizeText(bookmark.replyContent);

    if (!replyContent) {
      showToast('Cannot find the Reply content for this Bookmark');
      return;
    }

    if (performReplyJump(bookmark, document, false)) {
      void enrichBookmarkLocators(bookmark);
      return;
    }

    showToast('Locating Reply…');

    try {
      const mounted = await ensureLocatorMounted(bookmark, 'reply');
      if (mounted) await wait(100);
      if (generation !== navigationGeneration) return;
      if (performReplyJump(bookmark, document, false)) return;

      discardInvalidTurnID(bookmark, 'replyTurnID');
      const legacyTurn = findTurnContainer(bookmark.replyTurnID);

      if (legacyTurn) {
        legacyTurn.scrollIntoView({ behavior: 'instant', block: 'center' });
        await wait(500);
        if (performReplyJump(bookmark, legacyTurn, false)) return;
      }
    } catch (error) {
      console.error('[Text Bookmarks] Reply recovery failed:', error);
    }

    showToast('Cannot find the corresponding Reply');
  }

  function performReplyJump(bookmark, searchRoot, showFailure) {
    if (!searchRoot) {
      if (showFailure) {
        showToast('Cannot find the corresponding Reply Turn, content may not be loaded yet');
      }
      return false;
    }

    const match = findAnchoredReplyMatch(searchRoot, bookmark);

    if (!match) {
      if (showFailure) {
        showToast('Cannot find the corresponding Reply, the message may not have been sent yet');
      }
      return false;
    }

    const {
      targetMessage,
      targetRange,
    } = match;

    if (!isConversationElement(targetMessage)) return false;
    const scrollRoot = getConversationRoot(targetMessage);
    if (!scrollRoot || !scrollRangeToCenter(scrollRoot, targetRange)) return false;
    backfillMountedLocator(bookmark, 'reply', targetMessage);
    highlightRange(targetRange);
    return true;
  }

  async function ensureLocatorMounted(bookmark, kind) {
    const fields = getLocatorFields(kind);
    const generation = navigationGeneration;
    const existingMessage = findMessageById(bookmark[fields.messageId]);

    if (existingMessage) {
      backfillMountedLocator(bookmark, kind, existingMessage);
      return true;
    }

    let candidates = getBookmarkContainerIds(bookmark, kind);
    let container = findTurnContainerByIds(candidates);

    if (container) {
      container.scrollIntoView({ behavior: 'instant', block: 'center' });
      const mounted = await waitForLocatorMessage(bookmark, kind);
      if (mounted || !bookmark[fields.messageId]) return true;
    }

    await resolveBookmarkApiLocator(bookmark, kind);
    if (generation !== navigationGeneration) return false;
    const sought = await seekMessage(bookmark[fields.messageId],
      kind === 'reply' ? bookmark.replyContent : bookmark.text,
      kind === 'reply' ? 'user' : bookmark.messageRole);
    if (generation !== navigationGeneration) return false;
    if (sought) {
      backfillMountedLocator(bookmark, kind, sought);
      return true;
    }
    candidates = getBookmarkContainerIds(bookmark, kind);
    container = findTurnContainerByIds(candidates);

    if (!container && candidates.length) {
      container = await loadEarlierDomUntilFound(candidates);
    }

    if (!container) {
      return false;
    }

    bookmark[fields.containerId] =
      getContainerId(container);
    void saveBookmarks();
    container.scrollIntoView({ behavior: 'instant', block: 'center' });

    const mounted = await waitForLocatorMessage(bookmark, kind);
    return Boolean(mounted || !bookmark[fields.messageId]);
  }

  async function enrichBookmarkLocators(bookmark) {
    try {
      await resolveBookmarkApiLocator(bookmark, 'target');
      if (bookmark.replyContent) {
        await resolveBookmarkApiLocator(bookmark, 'reply');
      }
      await saveBookmarks();
    } catch (error) {
      // New bookmarks already contain their currently working DOM anchor.
      // API enrichment is deliberately best-effort and retries on a jump.
      console.debug('[Text Bookmarks] Locator enrichment deferred:', error);
    }
  }

  async function resolveBookmarkApiLocator(bookmark, kind) {
    const conversationId =
      bookmark.conversationId || getConversationId();

    if (!conversationId) return null;

    bookmark.conversationId = conversationId;
    const fields = getLocatorFields(kind);
    const wantedMessageId = bookmark[fields.messageId];
    const wantedText = kind === 'reply'
      ? bookmark.replyContent
      : bookmark.text;
    const wantedRole = kind === 'reply'
      ? 'user'
      : bookmark.messageRole;

    let message = await findConversationMessage(
      conversationId,
      apiMessage => {
        if (wantedMessageId) {
          return apiMessage.id === wantedMessageId;
        }

        return apiMessageMatchesText(
          apiMessage,
          wantedText,
          wantedRole
        );
      }
    );

    // A message id can disappear after branch edits or frontend migrations.
    // Once the available pages have been searched, recover by content and
    // only then replace the stale id.
    if (!message && wantedMessageId && wantedText) {
      const cache = conversationApiCache.get(conversationId);
      message = findBestApiTextMatch(
        cache?.messages || [],
        wantedText,
        wantedRole,
        kind === 'target' ? bookmark.prefix : '',
        kind === 'target' ? bookmark.suffix : ''
      );
      if (message) bookmark.locatorRecovery = 'text';
    }

    if (!message) return null;

    const cache = conversationApiCache.get(conversationId);
    const exchangeId = message.metadata?.turn_exchange_id || null;
    const exchangeMessages = exchangeId
      ? cache.messages.filter(
          item => item.metadata?.turn_exchange_id === exchangeId
        )
      : [message];
    const messageRole = message.author?.role || wantedRole || null;
    const navigationMessages = messageRole === 'user'
      ? exchangeMessages.filter(item => item.author?.role === 'user')
      : exchangeMessages.filter(item => item.author?.role !== 'user');
    const candidateIds = (navigationMessages.length
      ? navigationMessages
      : [message])
      .map(item => item.id)
      .filter(Boolean);

    bookmark[fields.messageId] = message.id;
    bookmark[fields.messageRole] = messageRole;
    bookmark[fields.exchangeId] = exchangeId;
    bookmark[fields.containerIds] = mergeUniqueIds(
      bookmark[fields.containerIds],
      candidateIds
    );
    bookmark.locatorVersion = 2;
    bookmark.locatorUpdatedAt = Date.now();

    return message;
  }

  async function findConversationMessage(conversationId, predicate) {
    const cache = getConversationCache(conversationId);

    for (let page = 0; page < MAX_CONVERSATION_PAGES; page++) {
      const existing = cache.messages.find(predicate);
      if (existing) return existing;
      if (cache.exhausted) return null;

      if (!cache.loading) {
        cache.loading = fetchNextConversationPage(conversationId, cache)
          .finally(() => {
            cache.loading = null;
          });
      }
      await cache.loading;
    }

    return cache.messages.find(predicate) || null;
  }

  function getConversationCache(conversationId) {
    let cache = conversationApiCache.get(conversationId);

    if (!cache) {
      cache = {
        messages: [],
        messageIds: new Set(),
        initialized: false,
        nextBefore: null,
        exhausted: false,
        loading: null,
        pages: [],
        fullLoaded: false,
        fullLoading: null,
      };
      conversationApiCache.set(conversationId, cache);
    }

    return cache;
  }

  function indexConversationMessages(conversationId, messages) {
    const cache = getConversationCache(conversationId);

    for (const message of messages) {
      if (!message?.id) continue;
      if (cache.messageIds.has(message.id)) {
        const index = cache.messages.findIndex(item => item.id === message.id);
        if (index !== -1) cache.messages[index] = message;
      } else {
        cache.messageIds.add(message.id);
        cache.messages.push(message);
      }
    }
  }

  function extractConversationMessages(payload) {
    if (payload?.mapping && typeof payload.mapping === 'object') {
      const chain = [];
      const visited = new Set();
      let id = payload.current_node || payload.currentNode;
      while (id && payload.mapping[id] && !visited.has(id)) {
        visited.add(id);
        const node = payload.mapping[id];
        if (node.message) chain.push(node.message);
        id = node.parent;
      }
      return chain.reverse().filter(message =>
        !message.metadata?.is_visually_hidden_from_conversation &&
        (!message.recipient || message.recipient === 'all'));
    }
    return Array.isArray(payload?.messages) ? payload.messages : [];
  }

  function ingestConversationPayload(conversationId, payload, olderPage = false) {
    if (!conversationId) return [];
    const complete = Boolean(payload?.mapping && (payload.current_node || payload.currentNode));
    if (!complete && !Array.isArray(payload?.messages)) return [];
    const messages = extractConversationMessages(payload);
    const cache = getConversationCache(conversationId);
    if (complete) {
      cache.messages = [];
      cache.messageIds.clear();
      cache.fullLoaded = true;
      cache.exhausted = true;
      cache.nextBefore = null;
      if (conversationId === outlineLoadedConversationId) {
        outlineMessages.clear();
        outlineHasMore = false;
      }
    }
    indexConversationMessages(conversationId, messages);
    if (conversationId === getConversationId()) {
      upsertOutlineMessages(conversationId, messages, olderPage);
    }
    return messages;
  }

  async function fetchFullConversation(conversationId) {
    const cache = getConversationCache(conversationId);
    if (cache.fullLoaded) return cache.messages;
    if (!cache.fullLoading) {
      cache.fullLoading = (async () => {
        const session = await waitForChatGptRequestAuth();
        const response = await fetch(`/backend-api/conversation/${encodeURIComponent(conversationId)}`, {
          credentials: 'include',
          headers: {
            Accept: 'application/json',
            ...(session.token ? { Authorization: `Bearer ${session.token}` } : {}),
            ...(session.accountId ? { 'chatgpt-account-id': session.accountId } : {}),
          },
        });
        if (response.status === 401 || response.status === 403) interceptedChatGptAuth.token = '';
        if (!response.ok) throw new Error(`Conversation API returned ${response.status}`);
        const payload = await response.json();
        if (!payload?.mapping || !(payload.current_node || payload.currentNode)) {
          throw new Error('Full conversation response unavailable');
        }
        return ingestConversationPayload(conversationId, payload);
      })().finally(() => { cache.fullLoading = null; });
    }
    return cache.fullLoading;
  }

  async function fetchNextConversationPage(conversationId, cache) {
    if (!cache.initialized && !cache.fullLoaded) {
      try {
        await fetchFullConversation(conversationId);
        cache.initialized = true;
        return;
      } catch {
        // Some deployments still use the paginated conversations endpoint.
      }
    }
    const base = `/backend-api/conversations/${encodeURIComponent(
      conversationId
    )}`;
    const url = cache.initialized
      ? `${base}/messages?before=${encodeURIComponent(
          cache.nextBefore
        )}&include_has_versions=true&num_turns=${CONVERSATION_PAGE_SIZE}`
      : `${base}?include_has_versions=true&num_turns=${CONVERSATION_PAGE_SIZE}`;
    const session = await waitForChatGptRequestAuth();
    if (!session.token) {
      throw new Error(
        'ChatGPT request token has not been captured; reload the page and try again'
      );
    }
    const response = await fetch(url, {
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        ...(session.token
          ? { Authorization: `Bearer ${session.token}` }
          : {}),
        ...(session.accountId
          ? { 'chatgpt-account-id': session.accountId }
          : {}),
      },
    });

    if (!response.ok) {
      throw new Error(`Conversation API returned ${response.status}`);
    }

    const data = await response.json();
    const pageMessages = Array.isArray(data.messages) ? data.messages : [];

    cache.pages.push(pageMessages);

    indexConversationMessages(conversationId, pageMessages);

    cache.initialized = true;
    cache.nextBefore = data.page_info?.start_cursor || null;
    cache.exhausted =
      !data.page_info?.has_previous_page ||
      !cache.nextBefore ||
      pageMessages.length === 0;
  }

  async function fetchOutlineConversationPage(conversationId, before) {
    if (!before) {
      try {
        const messages = await fetchFullConversation(conversationId);
        return { messages, nextBefore: null, hasPreviousPage: false };
      } catch {
        // Keep the legacy pagination path available.
      }
    }
    const historicalKey = before
      ? `${conversationId}:${before}`
      : '';

    if (historicalKey && outlineHistoricalPageCache.has(historicalKey)) {
      return outlineHistoricalPageCache.get(historicalKey);
    }

    const base = `/backend-api/conversations/${encodeURIComponent(
      conversationId
    )}`;
    const url = before
      ? `${base}/messages?before=${encodeURIComponent(
          before
        )}&include_has_versions=true&num_turns=${CONVERSATION_PAGE_SIZE}`
      : `${base}?include_has_versions=true&num_turns=${CONVERSATION_PAGE_SIZE}`;
    const session = await waitForChatGptRequestAuth();

    if (!session.token) {
      throw new Error(
        'ChatGPT request token has not been captured; reload the page and try again'
      );
    }

    const response = await fetch(url, {
      cache: before ? 'default' : 'no-store',
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${session.token}`,
        ...(session.accountId
          ? { 'chatgpt-account-id': session.accountId }
          : {}),
      },
    });

    if (!response.ok) {
      throw new Error(`Conversation API returned ${response.status}`);
    }

    const data = await response.json();
    if (!Array.isArray(data.messages)) throw new Error('Unsupported Outline API response');
    const messages = data.messages;
    const page = {
      messages,
      nextBefore: data.page_info?.start_cursor || null,
      hasPreviousPage: Boolean(
        data.page_info?.has_previous_page &&
        data.page_info?.start_cursor &&
        messages.length
      ),
    };

    indexConversationMessages(conversationId, messages);

    if (historicalKey) {
      outlineHistoricalPageCache.set(historicalKey, page);
    }

    return page;
  }

  async function waitForChatGptRequestAuth(timeout = 3000) {
    if (interceptedChatGptAuth.token) return interceptedChatGptAuth;
    if (!sessionAuthPromise) {
      sessionAuthPromise = (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        try {
          const response = await fetch('/api/auth/session', {
            credentials: 'include', signal: controller.signal,
          });
          if (response.ok) {
            const session = await response.json();
            if (session.accessToken) interceptedChatGptAuth.token = session.accessToken;
          }
        } catch {
          // DOM features remain available when session access is unavailable.
        } finally {
          clearTimeout(timer);
        }
        return interceptedChatGptAuth;
      })().finally(() => { sessionAuthPromise = null; });
    }
    return sessionAuthPromise;
  }

  function apiMessageMatchesText(message, text, role) {
    if (role && message.author?.role !== role) return false;

    const needle = normalizeText(text);
    if (!needle) return false;

    return normalizeText(getApiMessageText(message)).includes(needle);
  }

  function findBestApiTextMatch(
    messages,
    text,
    role,
    expectedPrefix,
    expectedSuffix
  ) {
    const needle = normalizeText(text);
    if (!needle) return null;

    let best = null;
    let bestScore = -Infinity;
    let ambiguous = false;

    for (const message of messages) {
      if (role && message.author?.role !== role) continue;

      const content = normalizeText(getApiMessageText(message));
      const index = content.indexOf(needle);
      if (index === -1) continue;

      const end = index + needle.length;
      const score =
        needle.length +
        commonSuffixLength(
          content.slice(Math.max(0, index - CONTEXT_LENGTH), index),
          normalizeText(expectedPrefix)
        ) +
        commonPrefixLength(
          content.slice(end, end + CONTEXT_LENGTH),
          normalizeText(expectedSuffix)
        ) +
        (content === needle ? 1000 : 0);

      if (score > bestScore) {
        best = message;
        bestScore = score;
        ambiguous = false;
      } else if (score === bestScore) {
        ambiguous = true;
      }
    }

    return ambiguous ? null : best;
  }

  function getApiMessageText(message) {
    const parts = message?.content?.parts;
    if (!Array.isArray(parts)) return '';

    return parts
      .filter(part => typeof part === 'string')
      .join('\n');
  }

  // Oldest -> newest. Missing timestamps must never become a sort key of 0.
  function mergeOutlineMessageOrder(ids, { complete = false, olderPage = false } = {}) {
    const conversationId = getConversationId();
    if (outlineOrderConversationId !== conversationId) {
      outlineOrderConversationId = conversationId;
      outlineMessageOrder = [];
    }
    outlineMessageOrder = outlineMessageOrder.filter(id => outlineMessages.has(id));
    const incoming = [...new Set(ids)].filter(id => outlineMessages.has(id));
    if (complete) {
      const known = new Set(incoming);
      outlineMessageOrder = incoming.concat(outlineMessageOrder.filter(id => !known.has(id)));
      return;
    }
    for (const [index, id] of incoming.entries()) {
      if (outlineMessageOrder.includes(id)) continue;
      const nextId = incoming.slice(index + 1).find(key => outlineMessageOrder.includes(key));
      const previousId = incoming.slice(0, index).reverse().find(key => outlineMessageOrder.includes(key));
      if (nextId) {
        outlineMessageOrder.splice(outlineMessageOrder.indexOf(nextId), 0, id);
      } else if (previousId) {
        outlineMessageOrder.splice(outlineMessageOrder.indexOf(previousId) + 1, 0, id);
      } else {
        const time = outlineMessages.get(id)?.createTime;
        const laterIndex = time > 0 ? outlineMessageOrder.findIndex(key => {
          const otherTime = outlineMessages.get(key)?.createTime;
          return otherTime > 0 && otherTime > time;
        }) : -1;
        if (laterIndex >= 0) outlineMessageOrder.splice(laterIndex, 0, id);
        else if (olderPage) outlineMessageOrder.unshift(id);
        else outlineMessageOrder.push(id);
      }
    }
  }

  function getOutlineItemsNewestFirst() {
    // Prune removed branches, then include any not-yet-ranked entries.
    mergeOutlineMessageOrder([]);
    const known = new Set(outlineMessageOrder);
    for (const id of outlineMessages.keys()) {
      if (!known.has(id)) outlineMessageOrder.push(id);
    }
    return outlineMessageOrder.slice().reverse().map(id => outlineMessages.get(id));
  }

  function upsertOutlineMessages(conversationId, messages, olderPage = false, snapshotReady = true) {
    if (conversationId !== outlineLoadedConversationId) return;

    const cache = conversationApiCache.get(conversationId);
    if (snapshotReady) {
      outlineApiReady = true;
      clearTimeout(outlineDomTimer);
      outlineDomTimer = null;
      outlineDomRoot = null;
      // A real API snapshot replaces temporary DOM-only records. Outgoing
      // request messages alone are not a snapshot and must not end fallback.
      for (const [id, item] of outlineMessages) {
        if (item.source === 'dom') outlineMessages.delete(id);
      }
    }

    for (const message of messages) {
      if (!message?.id || message.author?.role !== 'user') continue;

      const text = getApiMessageText(message).trim();
      if (!text) continue;

      const exchangeId = message.metadata?.turn_exchange_id || null;
      const exchangeUserIds = exchangeId
        ? (cache?.messages || [])
            .filter(item =>
              item.author?.role === 'user' &&
              item.metadata?.turn_exchange_id === exchangeId
            )
            .map(item => item.id)
        : [];
      const previous = outlineMessages.get(message.id);

      outlineMessages.set(message.id, {
        source: 'api',
        id: message.id,
        conversationId,
        createTime: Number(message.create_time) || previous?.createTime || 0,
        text,
        displayText: getNaturalUserMessageText(text),
        turnExchangeId: exchangeId,
        containerIds: mergeUniqueIds(
          previous?.containerIds,
          [message.id],
          exchangeUserIds
        ),
      });
    }

    if (cache?.fullLoaded) {
      // The mapping/current_node chain is authoritative, even with no times.
      mergeOutlineMessageOrder(cache.messages
        .filter(message => message.author?.role === 'user')
        .map(message => message.id), { complete: true });
    } else {
      const users = messages.filter(message => message.author?.role === 'user');
      const allHaveTimes = users.every(message => Number(message.create_time) > 0);
      if (allHaveTimes) users.sort((left, right) => Number(left.create_time) - Number(right.create_time));
      mergeOutlineMessageOrder(users.map(message => message.id), { olderPage });
    }
    if (outlineMessages.size) outlineStatusMessage = '';
    renderOutline();
  }

  function syncOutlineFromDom() {
    const conversationId = getConversationId();
    if (outlineApiReady || !conversationId || conversationId !== outlineLoadedConversationId ||
        bookmarkWindow?.dataset.tab !== 'outline') return;
    const root = getConversationRoot();
    if (!root) return;
    if (outlineDomRoot && outlineDomRoot !== root) {
      for (const [id, item] of outlineMessages) {
        if (item.source === 'dom') outlineMessages.delete(id);
      }
    }
    outlineDomRoot = root;
    const host = getScrollHost(root);
    const hostTop = host === document.scrollingElement ? 0 : host.getBoundingClientRect().top;
    const textSelector = '[data-user-message-bubble], .user-message-bubble-color, ' +
      '.whitespace-pre-wrap, [data-testid="user-message"], [data-testid="user-message-text"]';
    for (const node of getMessageElements(root)) {
      if (getMessageRole(node) !== 'user') continue;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const texts = [
        ...(node.matches(textSelector) ? [node] : []),
        ...node.querySelectorAll(textSelector),
      ].filter(isConversationElement).map(getCanonicalRootText);
      const text = (texts.sort((left, right) => right.length - left.length)[0] ||
        getCanonicalRootText(node)).trim();
      if (!text) continue;
      let id = getMessageId(node);
      if (!id) {
        if (!outlineDomIds.has(node)) outlineDomIds.set(node, `dom:${conversationId}:${++outlineDomSequence}`);
        id = outlineDomIds.get(node);
      }
      const previous = outlineMessages.get(id);
      outlineMessages.set(id, {
        ...previous, id, conversationId,
        source: previous?.source === 'api' ? 'api' : 'dom',
        text: previous?.source === 'api' ? previous.text : text,
        displayText: previous?.source === 'api' ? previous.displayText : getNaturalUserMessageText(text),
        createTime: previous?.createTime || 0,
        containerIds: mergeUniqueIds(previous?.containerIds, [getContainerId(node.closest(TURN_CONTAINER_SELECTOR))]),
        // Physical content position stays ordered even for column-reverse and
        // negative scrollTop. Retain it when virtualized nodes are unmounted.
        domPosition: host.scrollTop + rect.top - hostTop,
      });
    }
    const positioned = [...outlineMessages.values()]
      .filter(item => Number.isFinite(item.domPosition))
      .sort((left, right) => left.domPosition - right.domPosition);
    mergeOutlineMessageOrder(positioned.map(item => item.id), { complete: true });
    if (outlineMessages.size) outlineStatusMessage = '';
    bindOutlineScrollHost();
    renderOutline();
  }

  function scheduleOutlineDomSync() {
    if (outlineApiReady || outlineDomTimer !== null || bookmarkWindow?.dataset.tab !== 'outline') return;
    outlineDomTimer = setTimeout(() => {
      outlineDomTimer = null;
      syncOutlineFromDom();
    }, 120);
  }

  function bindOutlineScrollHost() {
    const host = getScrollHost(getConversationRoot());
    if (host === outlineScrollHost) return;
    outlineScrollHost?.removeEventListener('scroll', queueOutlineActiveUpdate);
    outlineScrollHost = host;
    host.addEventListener('scroll', queueOutlineActiveUpdate, { passive: true });
  }

  function queueOutlineActiveUpdate() {
    if (outlineActiveFrame !== null || bookmarkWindow?.dataset.tab !== 'outline') return;
    outlineActiveFrame = requestAnimationFrame(() => {
      outlineActiveFrame = null;
      updateOutlineActiveFromViewport();
    });
  }

  function updateOutlineActiveFromViewport() {
    if (performance.now() < outlineManualActiveUntil || !outlineMessages.size) return;
    bindOutlineScrollHost();
    const host = outlineScrollHost;
    const viewport = host === document.scrollingElement
      ? { top: 0, height: window.innerHeight }
      : host.getBoundingClientRect();
    const referenceY = viewport.top + Math.min(140, Math.max(64, viewport.height * 0.22));
    const records = conversationApiCache.get(getConversationId())?.messages || [];
    const items = [...outlineMessages.values()];
    const anchors = [];
    // Assistant messages map back to their preceding prompt, so highlighting
    // still works when virtualization unmounts the prompt above the viewport.
    const promptByMessageId = new Map();
    let promptId = '';
    for (const record of records) {
      if (record.author?.role === 'user') promptId = record.id;
      if (promptId) promptByMessageId.set(record.id, promptId);
    }
    for (const node of getMessageElements()) {
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || getComputedStyle(node).visibility === 'hidden') continue;
      const messageId = getMessageId(node);
      let id = outlineMessages.has(messageId) ? messageId : promptByMessageId.get(messageId);
      if (!id && getMessageRole(node) === 'user') {
        const containerId = getContainerId(node.closest(TURN_CONTAINER_SELECTOR));
        const matches = items.filter(item => containerId && item.containerIds?.includes(containerId));
        if (matches.length === 1) id = matches[0].id;
        else {
          const text = normalizeText(getCanonicalRootText(node));
          const textMatches = items.filter(item => normalizeText(item.text) === text);
          if (textMatches.length === 1) id = textMatches[0].id;
        }
      }
      if (id && outlineMessages.has(id)) anchors.push({ id, top: rect.top });
    }
    anchors.sort((left, right) => left.top - right.top);
    if (!anchors.length) return;
    let active = anchors[0];
    for (const anchor of anchors) {
      if (anchor.top > referenceY) break;
      active = anchor;
    }
    if (outlineActiveId !== active.id) {
      outlineActiveId = active.id;
      renderOutlineActiveState(true);
    }
  }

  function renderOutlineActiveState(reveal = false) {
    if (!outlineList) return;
    let activeButton = null;
    for (const button of outlineList.querySelectorAll('.tm-outline-item')) {
      const active = button.dataset.messageId === outlineActiveId;
      button.classList.toggle('tm-outline-item-active', active);
      if (active) {
        button.setAttribute('aria-current', 'location');
        activeButton = button;
      } else {
        button.removeAttribute('aria-current');
      }
    }
    if (!reveal || !activeButton || bookmarkWindow?.dataset.tab !== 'outline' ||
        bookmarkWindow.dataset.collapsed === 'true') return;
    // Scroll only the script's list, never the underlying conversation.
    const listHost = outlineList.closest('.tm-bookmark-body');
    const viewport = listHost.getBoundingClientRect();
    const rect = activeButton.getBoundingClientRect();
    const delta = rect.top < viewport.top ? rect.top - viewport.top :
      rect.bottom > viewport.bottom ? rect.bottom - viewport.bottom : 0;
    if (delta) listHost.scrollTo({ top: listHost.scrollTop + delta, behavior: 'instant' });
  }

  async function ensureOutlineLoaded() {
    const conversationId = getConversationId();

    if (!conversationId) {
      outlineMessages.clear();
      outlineApiReady = false;
      clearTimeout(outlineDomTimer);
      outlineDomTimer = null;
      outlineDomRoot = null;
      outlineLoadedConversationId = '';
      outlineNextBefore = null;
      outlineLoadedPageCount = 0;
      outlineHasMore = false;
      renderOutline('Outline is available after the conversation starts');
      return;
    }

    if (outlineLoadingPromise) return outlineLoadingPromise;
    if (outlineLoadedConversationId === conversationId && outlineApiReady) {
      bindOutlineScrollHost();
      queueOutlineActiveUpdate();
      return;
    }

    const generation = ++outlineLoadGeneration;
    outlineLoadedConversationId = conversationId;
    outlineApiReady = false;
    outlineDomRoot = null;
    outlineMessages.clear();
    outlineNextBefore = null;
    outlineLoadedPageCount = 0;
    outlineHasMore = true;
    outlinePageLoading = false;
    renderOutline('Loading Outline…');
    syncOutlineFromDom();

    outlineLoadingPromise = loadNextOutlinePage(generation, true)
      .finally(() => {
        if (generation === outlineLoadGeneration) {
          outlineLoadingPromise = null;
        }
      });

    return outlineLoadingPromise;
  }

  async function loadNextOutlinePage(
    generation = outlineLoadGeneration,
    initial = false
  ) {
    const conversationId = outlineLoadedConversationId;

    if (
      outlinePageLoading ||
      !outlineHasMore ||
      !conversationId ||
      generation !== outlineLoadGeneration ||
      conversationId !== getConversationId()
    ) {
      return;
    }

    outlinePageLoading = true;
    renderOutline(initial ? 'Loading Outline…' : undefined);

    try {
      const before = initial ? null : outlineNextBefore;

      if (!initial && !before) {
        outlineHasMore = false;
        return;
      }

      const page = await fetchOutlineConversationPage(
        conversationId,
        before
      );

      if (
        generation !== outlineLoadGeneration ||
        conversationId !== outlineLoadedConversationId
      ) {
        return;
      }

      outlineLoadedPageCount++;
      outlineNextBefore = page.nextBefore;
      upsertOutlineMessages(conversationId, page.messages, Boolean(before));
      outlineHasMore =
        page.hasPreviousPage &&
        outlineLoadedPageCount < MAX_CONVERSATION_PAGES;
      renderOutline('');
    } catch (error) {
      console.error('[Text Bookmarks] Outline page load failed:', error);
      if (generation === outlineLoadGeneration && initial) {
        outlineHasMore = false;
        renderOutline('Cannot load Outline API; using active-page DOM, reopen Outline to retry');
        syncOutlineFromDom();
      } else if (generation === outlineLoadGeneration) {
        outlineHasMore = false;
        showToast('Cannot load more Outline messages');
      }
    } finally {
      if (generation === outlineLoadGeneration) {
        outlinePageLoading = false;
        renderOutline();
        requestAnimationFrame(() => {
          if (
            outlineHasMore &&
            bookmarkWindow.dataset.tab === 'outline'
          ) {
            outlineIntersectionObserver?.unobserve(
              outlineLoadMoreSentinel
            );
            outlineIntersectionObserver?.observe(
              outlineLoadMoreSentinel
            );
          }
        });
      }
    }
  }

  function resolveOutlineUserMessage(item, seed = null) {
    const userSelector = [
      '[data-message-author-role="user"]', '[data-turn="user"]',
      '[data-chatgpt-search-unit-key$=":user"]', '[class~="group/user-message"]',
    ].join(',');
    const textSelector = '.user-message-bubble-color, .whitespace-pre-wrap, ' +
      '[data-testid="user-message"], [data-testid="user-message-text"], button .line-clamp-3';
    const root = getConversationRoot();
    if (!root) return null;
    const direct = seed || findMessageById(item.id);
    const scope = direct?.isConnected
      ? direct.closest(TURN_CONTAINER_SELECTOR) || direct
      : findTurnContainerByIds(item.containerIds);
    const users = [
      ...(root.matches(userSelector) ? [root] : []),
      ...root.querySelectorAll(userSelector),
    ].filter(node => isConversationElement(node) && getMessageRole(node) === 'user');
    const candidates = [];
    for (const node of users) {
      // A turn shell is only a mounting hint; prefer the actual text bubble.
      const texts = [
        ...(node.matches(textSelector) ? [node] : []),
        ...node.querySelectorAll(textSelector),
      ].filter(text => getMessageRole(text) === 'user');
      const target = texts.sort((left, right) =>
        getCanonicalRootText(right).length - getCanonicalRootText(left).length)[0] || node;
      const rect = target.getBoundingClientRect();
      const text = normalizeText(getCanonicalRootText(target));
      if (!text || rect.width <= 0 || rect.height <= 0 ||
          getComputedStyle(target).visibility === 'hidden' ||
          target.querySelector('[data-message-author-role="assistant"], [data-turn="assistant"]')) continue;
      if (candidates.some(candidate => candidate.target === target)) continue;
      candidates.push({ node, target, text });
    }
    const wantedText = normalizeText(item.text);
    const exact = candidates.filter(candidate => candidate.text === wantedText);
    const sameId = candidate => getMessageId(candidate.node) === item.id;
    const inScope = candidate => scope?.contains(candidate.target);
    // Matching text in the identified turn also handles grouped/aliased IDs.
    const matched = exact.find(sameId) || exact.find(inScope) ||
      (!scope && exact.length === 1 ? exact[0] : null) || candidates.find(sameId);
    return matched?.target || null;
  }

  function alignOutlineUserMessage(item) {
    const target = resolveOutlineUserMessage(item);
    if (!target) return false;
    const host = getScrollHost(target);
    const margin = host === document.scrollingElement ? '72px' : '16px';
    const original = target.style.getPropertyValue('scroll-margin-top');
    const priority = target.style.getPropertyPriority('scroll-margin-top');
    target.style.setProperty('scroll-margin-top', margin, 'important');
    try {
      target.scrollIntoView({ behavior: 'instant', block: 'start', inline: 'nearest' });
    } finally {
      if (original) target.style.setProperty('scroll-margin-top', original, priority);
      else target.style.removeProperty('scroll-margin-top');
    }
    return true;
  }

  async function jumpToOutlineMessage(item) {
    const generation = navigationGeneration;
    const sequence = ++outlineJumpSequence;
    const isCurrent = () => generation === navigationGeneration && sequence === outlineJumpSequence;
    outlineActiveId = item.id;
    outlineManualActiveUntil = performance.now() + 15000;
    renderOutlineActiveState();
    clearTimeout(outlineActiveTimer);
    let target = resolveOutlineUserMessage(item);
    if (!target) {
      let shell = findMessageById(item.id) || findTurnContainerByIds(item.containerIds);
      if (!shell) shell = await seekMessage(item.id, item.text, 'user', isCurrent);
      if (!isCurrent()) return;
      if (!shell) shell = await loadEarlierDomUntilFound(item.containerIds, isCurrent);
      if (!isCurrent()) return;
      if (shell) {
        // Scroll the shell's START solely to make its user message mount.
        // Centering a whole turn can land halfway through a long answer.
        shell.scrollIntoView({ behavior: 'instant', block: 'start', inline: 'nearest' });
        target = await waitForCondition(() =>
          !isCurrent() || resolveOutlineUserMessage(item), MESSAGE_MOUNT_TIMEOUT);
      }
    }
    if (!isCurrent()) return;
    if (!target || !alignOutlineUserMessage(item)) {
      outlineManualActiveUntil = 0;
      queueOutlineActiveUpdate();
      showToast('Cannot locate this Outline user message');
      return;
    }
    // Resolve fresh DOM after each pause: scrolling can replace the message
    // node or change the virtualized turn's height in subsequent frames.
    for (const delay of [100, 250, 400]) {
      await wait(delay);
      if (!isCurrent()) return;
      alignOutlineUserMessage(item);
    }
    outlineManualActiveUntil = performance.now() + 900;
    outlineActiveTimer = setTimeout(queueOutlineActiveUpdate, 950);
  }

  async function seekMessage(messageId, text, role, isCurrent = () => true) {
    const cache = getConversationCache(getConversationId());
    let records = cache.messages.filter(message => ['user', 'assistant'].includes(message.author?.role));
    let targetIndex = records.findIndex(message => message.id === messageId);
    if (targetIndex === -1 && text) {
      const matches = records.filter(message => apiMessageMatchesText(message, text, role));
      if (matches.length === 1) targetIndex = records.indexOf(matches[0]);
    }
    if (targetIndex === -1) return null;
    const targetId = records[targetIndex].id;
    const generation = navigationGeneration;
    const host = getScrollHost(getConversationRoot());
    let lower = null;
    let upper = null;
    for (let attempt = 0; attempt < 24; attempt++) {
      if (generation !== navigationGeneration || !isCurrent()) return null;
      const found = findMessageById(targetId) || findMessageById(messageId);
      if (found) return found;
      const bounds = getScrollBounds(host);
      lower = Math.max(bounds.minimum, lower ?? bounds.minimum);
      upper = Math.min(bounds.maximum, upper ?? bounds.maximum);
      const viewport = host === document.scrollingElement
        ? { top: 0, bottom: window.innerHeight } : host.getBoundingClientRect();
      const mounted = getMessageElements().filter(node => {
        const rect = node.getBoundingClientRect();
        return rect.height > 0 && rect.bottom >= viewport.top && rect.top <= viewport.bottom;
      }).map(node => records.findIndex(record => record.id === getMessageId(node))).filter(index => index >= 0);
      if (mounted.length) {
        if (targetIndex < Math.min(...mounted)) upper = Math.min(upper, host.scrollTop);
        else if (targetIndex > Math.max(...mounted)) lower = Math.max(lower, host.scrollTop);
      }
      const ratio = records.length > 1 ? targetIndex / (records.length - 1) : 0;
      const top = attempt === 0
        ? bounds.minimum + (bounds.maximum - bounds.minimum) * ratio
        : (lower + upper) / 2;
      host.scrollTo({ top, behavior: 'instant' });
      await wait(260);
    }
    return generation === navigationGeneration && isCurrent() ? findMessageById(targetId) : null;
  }

  async function loadEarlierDomUntilFound(candidateIds, isCurrent = () => true) {
    const generation = navigationGeneration;
    for (let page = 0; page < MAX_CONVERSATION_PAGES; page++) {
      if (generation !== navigationGeneration || !isCurrent()) return null;
      const existing = findTurnContainerByIds(candidateIds);
      if (existing) return existing;

      const loaded = await triggerPreviousDomPage();
      if (generation !== navigationGeneration || !isCurrent()) return null;
      const found = findTurnContainerByIds(candidateIds);
      if (found) return found;
      if (!loaded) break;
    }

    return null;
  }

  async function triggerPreviousDomPage() {
    const before = getTurnContainers().map(element => getContainerId(element) || element.id);
    const firstTurn = getTurnContainers()[0];

    if (!firstTurn) return false;

    const oldFirstId = before[0];
    const scrollHost = getScrollHost(firstTurn);

    firstTurn.scrollIntoView({ behavior: 'instant', block: 'start' });

    const changed = waitForCondition(() => {
      const now = getTurnContainers().map(element => getContainerId(element) || element.id);
      return now[0] !== oldFirstId || now.length > before.length;
    }, DOM_PAGE_LOAD_TIMEOUT);

    await nextAnimationFrames(2);
    const bounds = getScrollBounds(scrollHost);
    scrollHost.scrollTo({ top: bounds.minimum, behavior: 'instant' });
    await nextAnimationFrames(1);
    scrollHost.dispatchEvent(new Event('scroll', { bubbles: true }));
    window.dispatchEvent(new Event('scroll', { bubbles: true }));

    return changed;
  }

  function findScrollableAncestor(element) {
    if (!isConversationElement(element)) return null;
    let current = element;

    while (current) {
      const style = getComputedStyle(current);
      if (
        /^(auto|scroll|overlay|hidden)$/.test(style.overflowY) &&
        current.clientHeight > 0 && current.clientWidth > 0 &&
        current.scrollHeight > current.clientHeight
      ) {
        return current;
      }
      current = current.parentElement;
    }

    return null;
  }

  async function waitForLocatorMessage(bookmark, kind) {
    const fields = getLocatorFields(kind);
    const messageId = bookmark[fields.messageId];

    if (!messageId) return null;

    const message = await waitForCondition(
      () => findMessageById(messageId),
      MESSAGE_MOUNT_TIMEOUT
    );

    if (message) backfillMountedLocator(bookmark, kind, message);
    return message;
  }

  function waitForCondition(predicate, timeout) {
    const immediate = predicate();
    if (immediate) return Promise.resolve(immediate);

    return new Promise(resolve => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        clearTimeout(timer);
        resolve(value);
      };
      const observer = new MutationObserver(() => {
        const value = predicate();
        if (value) finish(value);
      });
      const timer = setTimeout(() => finish(predicate() || false), timeout);

      observer.observe(document.body, { childList: true, subtree: true });
    });
  }

  function nextAnimationFrames(count) {
    return new Promise(resolve => {
      const next = () => {
        if (--count <= 0) {
          resolve();
        } else {
          requestAnimationFrame(next);
        }
      };
      requestAnimationFrame(next);
    });
  }

  function wait(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
  }

  function findReplyMatch(searchRoot, replyContent) {
    const normalizedReplyContent = normalizeText(replyContent);

    if (!searchRoot || !normalizedReplyContent) {
      return null;
    }

    const messages = getMessageElements(searchRoot);
    const userMessages = messages.filter(message => getMessageRole(message) === 'user');
    const candidates = userMessages.length ? userMessages : messages;

    for (let index = candidates.length - 1; index >= 0; index--) {
      const message = candidates[index];
      const range = locateByNormalizedText(message, {
        text: normalizedReplyContent,
      });

      if (range) {
        return {
          targetMessage: message,
          targetRange: range,
        };
      }
    }

    return null;
  }

  function findAnchoredReplyMatch(searchRoot, bookmark) {
    const messageId = bookmark.replyMessageId;

    if (messageId) {
      const message = findMessageById(messageId);

      if (!message || !searchRoot.contains(message)) return null;

      const range = locateByNormalizedText(message, {
        text: bookmark.replyContent,
      });

      return range
        ? { targetMessage: message, targetRange: range }
        : null;
    }

    const containerIds = getBookmarkContainerIds(bookmark, 'reply');

    if (containerIds.length) {
      const container = findTurnContainerByIds(containerIds);

      if (!container || !searchRoot.contains(container)) return null;
      return findReplyMatch(container, bookmark.replyContent);
    }

    return findReplyMatch(searchRoot, bookmark.replyContent);
  }

  function findTurnContainer(turnID) {
    if (!isValidTurnID(turnID)) {
      return null;
    }

    return getTurnContainers()[turnID] ?? null;
  }

  function findTurnContainerByIds(ids) {
    const wanted = new Set((ids || []).filter(Boolean));
    if (!wanted.size) return null;

    return getTurnContainers().find(container =>
      wanted.has(getContainerId(container)) || wanted.has(getMessageId(container))
    ) || null;
  }

  function findMessageById(messageId) {
    if (!messageId) return null;

    const messages = getMessageElements();
    const direct = messages.find(message => {
      if (getMessageId(message) === messageId) return true;
      const node = message.closest('[data-chatgpt-search-message-ids]');
      return node?.getAttribute('data-chatgpt-search-message-ids')?.split(/[\s,]+/).includes(messageId);
    });
    if (direct) return direct;
    const record = conversationApiCache.get(getConversationId())?.messages.find(item => item.id === messageId);
    const text = normalizeText(getApiMessageText(record));
    if (!text) return null;
    const matches = messages.filter(message => getMessageRole(message) === record.author?.role &&
      normalizeText(getCanonicalRootText(message)) === text);
    return matches.length === 1 ? matches[0] : null;
  }

  function getLocatorFields(kind) {
    return kind === 'reply'
      ? {
          messageId: 'replyMessageId',
          messageRole: 'replyMessageRole',
          exchangeId: 'replyTurnExchangeId',
          containerId: 'replyTurnContainerId',
          containerIds: 'replyTurnContainerIds',
          legacyTurnId: 'replyTurnID',
        }
      : {
          messageId: 'messageId',
          messageRole: 'messageRole',
          exchangeId: 'turnExchangeId',
          containerId: 'turnContainerId',
          containerIds: 'turnContainerIds',
          legacyTurnId: 'turnID',
        };
  }

  function getBookmarkContainerIds(bookmark, kind) {
    const fields = getLocatorFields(kind);
    return mergeUniqueIds(
      bookmark[fields.containerId]
        ? [bookmark[fields.containerId]]
        : [],
      bookmark[fields.containerIds]
    );
  }

  function backfillMountedLocator(bookmark, kind, targetElement) {
    if (!isConversationElement(targetElement)) return;
    const fields = getLocatorFields(kind);
    const message = targetElement.matches?.(MESSAGE_SELECTOR)
      ? targetElement
      : targetElement.closest?.(MESSAGE_SELECTOR);
    const container = targetElement.closest?.(TURN_CONTAINER_SELECTOR);
    const containerId = getContainerId(container);
    const turnID = getTurnIndex(targetElement);

    if (getMessageId(message)) {
      bookmark[fields.messageId] = getMessageId(message);
      bookmark[fields.messageRole] =
        getMessageRole(message) ||
        bookmark[fields.messageRole] ||
        null;
    }
    if (containerId) {
      bookmark[fields.containerId] = containerId;
      bookmark[fields.containerIds] = mergeUniqueIds(
        bookmark[fields.containerIds],
        [containerId]
      );
    }
    if (isValidTurnID(turnID)) {
      bookmark[fields.legacyTurnId] = turnID;
    }
    bookmark.conversationId = bookmark.conversationId || getConversationId();
    bookmark.locatorVersion = 2;
    bookmark.locatorUpdatedAt = Date.now();
    void saveBookmarks();
  }

  function mergeUniqueIds(...groups) {
    return [...new Set(
      groups
        .flatMap(group => Array.isArray(group) ? group : [])
        .filter(value => typeof value === 'string' && value)
    )];
  }

  function isValidTurnID(turnID) {
    return Number.isInteger(turnID) && turnID >= 0;
  }

  function discardInvalidTurnID(bookmark, field) {
    if (bookmark[field] != null && !isValidTurnID(bookmark[field])) {
      delete bookmark[field];
      saveBookmarks();
    }
  }

  function getTurnContainers() {
    const root = getConversationRoot();
    if (!root) return [];
    const nodes = [...root.querySelectorAll(TURN_CONTAINER_SELECTOR)].filter(isConversationElement);
    return nodes.filter(node => !nodes.some(other => other !== node && other.contains(node)));
  }

  function getTurnIndex(targetElement) {
    const turnContainers = getTurnContainers();
    let current = targetElement;

    while (current) {
      const index = turnContainers.indexOf(current);

      if (index !== -1) {
        return index;
      }

      current = current.parentElement;
    }

    return null;
  }

  function monitorPendingReply(selectionInfo, replyContent, upgradeBookmarkId = null) {
    const initialMessages = new Set(getMessageElements());
    const initialIds = new Set([
      ...[...initialMessages].map(getMessageId),
      ...getConversationCache(getConversationId()).messages.map(message => message.id),
    ].filter(Boolean));
    const deadline = Date.now() + 120000;
    const generation = navigationGeneration;
    const timer = setInterval(() => {
      if (Date.now() > deadline || generation !== navigationGeneration) {
        clearInterval(timer);
        replyTurnMonitorTimers.delete(timer);
        return;
      }
      const messages = getMessageElements().filter(message =>
        getMessageRole(message) === 'user' && !initialMessages.has(message) &&
        (!getMessageId(message) || !initialIds.has(getMessageId(message))));
      for (const message of messages.reverse()) {
        const match = findReplyMatch(message, replyContent);
        if (!match) continue;
        const replyContainer = message.closest(TURN_CONTAINER_SELECTOR);
        const replyLocator = {
          turnID: getTurnIndex(message),
          messageId: getMessageId(message),
          messageRole: 'user',
          turnContainerId: getContainerId(replyContainer),
        };
        if (!replyLocator.messageId && !isValidTurnID(replyLocator.turnID)) continue;
        clearInterval(timer);
        replyTurnMonitorTimers.delete(timer);
        const result = createBookmarkFromPendingSelection(
          replyContent, selectionInfo, replyLocator,
          extractReplyQuestion(message.innerText || message.textContent, replyContent),
          upgradeBookmarkId
        );
        showToast(result?.status === 'updated'
          ? 'Reply has been sent and Bookmark updated'
          : 'Reply has been sent and Bookmark added');
        return;
      }
    }, 250);
    replyTurnMonitorTimers.add(timer);
  }

  function extractReplyQuestion(messageText, replyContent) {
    const wantedQuote = String(replyContent ?? '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .find(line => /^\s*>/.test(line));
    const normalizedWantedQuote = normalizeText(
      wantedQuote?.replace(/^\s*>\s*/, '')
    );

    if (!normalizedWantedQuote) return '';

    const parsed = parseQuotedUserMessage(messageText);
    return parsed.sections.find(
      section => normalizeText(section.quote) === normalizedWantedQuote
    )?.body || '';
  }

  function parseQuotedUserMessage(messageText) {
    const text = String(messageText ?? '').replace(/\r\n?/g, '\n');
    const quotes = [...text.matchAll(/^[\t ]*>[\t ]*(.*)$/gm)];

    if (!quotes.length) {
      return { preamble: text.trim(), sections: [] };
    }

    return {
      preamble: text.slice(0, quotes[0].index).trim(),
      sections: quotes.map((match, index) => {
        const start = match.index + match[0].length;
        const end = quotes[index + 1]?.index ?? text.length;
        return {
          quote: match[1].trim(),
          body: text.slice(start, end).trim(),
        };
      }),
    };
  }

  function getNaturalUserMessageText(messageText) {
    const parsed = parseQuotedUserMessage(messageText);
    const replyParts = parsed.sections.map(section => {
      const quote = truncateUnicode(
        getSelectedReplyQuote(section.quote),
        OUTLINE_QUOTE_LENGTH
      );
      const body = normalizeText(section.body);

      if (quote && body) return `${quote} → ${body}`;
      return quote || body;
    }).filter(Boolean);
    const authoredParts = [parsed.preamble, ...replyParts].filter(Boolean);

    return normalizeText(
      authoredParts.length ? authoredParts.join(' · ') : messageText
    );
  }

  function getSelectedReplyQuote(quoteText) {
    const quote = normalizeText(quoteText);
    const selected = /→\s*([\s\S]*?)\s*←/.exec(quote)?.[1];

    return normalizeText(selected || quote);
  }

  function clearReplyTurnMonitors() {
    for (const timer of replyTurnMonitorTimers) {
      clearInterval(timer);
    }
    replyTurnMonitorTimers.clear();
  }

  function locateBookmarkRange(scrollRoot, bookmark) {
    return (
      locateInMessage(bookmark) ||
      locateByDomPath(scrollRoot, bookmark) ||
      locateByAbsoluteOffsets(scrollRoot, bookmark) ||
      locateKatexFormula(scrollRoot, bookmark) ||
      locateByTextContext(scrollRoot, bookmark)
    );
  }

  function locateAnchoredBookmarkRange(scrollRoot, bookmark) {
    // A saved message id is authoritative. If that message is not mounted,
    // returning null forces jumpToBookmark() to mount its Turn instead of
    // accepting identical text from the current viewport (notably the quote
    // inside a reply header).
    if (bookmark.messageId) {
      return locateInMessage(bookmark);
    }

    const containerIds = getBookmarkContainerIds(bookmark, 'target');

    if (containerIds.length) {
      const container = findTurnContainerByIds(containerIds);

      if (!container || !scrollRoot.contains(container)) return null;

      return (
        locateKatexFormula(container, bookmark) ||
        locateByTextContext(container, bookmark)
      );
    }

    // Only records without a stable message/Turn locator may use the legacy
    // conversation-wide recovery path.
    return locateBookmarkRange(scrollRoot, bookmark);
  }

  function locateKatexFormula(root, bookmark) {
    const formulaLatex =
      bookmark.formulaLatex ||
      (/^\$([\s\S]+)\$$/.exec(bookmark.text)?.[1] ?? '');

    if (!formulaLatex) {
      return null;
    }

    const formula = [...root.querySelectorAll('.katex')].find(
      element => getKatexLatex(element) === formulaLatex
    );
    const visibleFormula = formula?.querySelector('.katex-html') || formula;

    if (!visibleFormula) {
      return null;
    }

    const range = document.createRange();
    range.selectNodeContents(visibleFormula);
    return range;
  }

  function locateInMessage(bookmark) {
    if (!bookmark.messageId) {
      return null;
    }

    const message = findMessageById(bookmark.messageId);

    if (!message) {
      return null;
    }

    if (
      Number.isInteger(bookmark.messageStart) &&
      Number.isInteger(bookmark.messageEnd)
    ) {
      const range = createRangeFromTextOffsets(
        message,
        bookmark.messageStart,
        bookmark.messageEnd
      );

      if (
        range &&
        normalizeText(getCanonicalRangeText(message, range)) ===
          normalizeText(bookmark.text)
      ) {
        return range;
      }
    }

    // Message ids are stable across re-renders; contextual text search inside
    // one message is much safer than searching the entire conversation.
    return (
      locateKatexFormula(message, bookmark) ||
      locateByTextContext(message, bookmark)
    );
  }

  function resolveScrollRoot(bookmark) {
    const message = findMessageById(bookmark.messageId);
    return getConversationRoot(message) || getConversationRoot();
  }

  function locateByDomPath(scrollRoot, bookmark) {
    if (
      !Array.isArray(bookmark.startPath) ||
      !Array.isArray(bookmark.endPath)
    ) {
      return null;
    }

    const startNode = resolveNodePath(scrollRoot, bookmark.startPath);
    const endNode = resolveNodePath(scrollRoot, bookmark.endPath);

    if (!startNode || !endNode) {
      return null;
    }

    try {
      const range = document.createRange();

      range.setStart(
        startNode,
        clampOffset(startNode, bookmark.startOffset)
      );

      range.setEnd(
        endNode,
        clampOffset(endNode, bookmark.endOffset)
      );

      const currentText = getCanonicalRangeText(scrollRoot, range).trim();

      if (normalizeText(currentText) !== normalizeText(bookmark.text)) {
        return null;
      }

      return range;
    } catch {
      return null;
    }
  }

  function locateByAbsoluteOffsets(scrollRoot, bookmark) {
    if (
      !Number.isInteger(bookmark.start) ||
      !Number.isInteger(bookmark.end)
    ) {
      return null;
    }

    const range = createRangeFromTextOffsets(
      scrollRoot,
      bookmark.start,
      bookmark.end
    );

    if (!range) {
      return null;
    }

    if (
      normalizeText(getCanonicalRangeText(scrollRoot, range).trim()) !==
      normalizeText(bookmark.text)
    ) {
      return null;
    }

    return range;
  }

  function locateByTextContext(scrollRoot, bookmark) {
    const textNodes = collectTextNodes(scrollRoot);
    const fullText = textNodes.map(({ text }) => text).join('');

    if (!fullText || !bookmark.text) {
      return null;
    }

    const candidates = findAllOccurrences(fullText, bookmark.text);

    if (!candidates.length) {
      // If no exact matches are found, try a fuzzy search that ignores consecutive whitespace differences.
      return locateByNormalizedText(scrollRoot, bookmark);
    }

    let bestCandidate = null;
    let bestScore = -Infinity;
    const expectedStart = getExpectedBookmarkStart(scrollRoot, bookmark);

    for (const start of candidates) {
      const end = start + bookmark.text.length;

      const actualPrefix = fullText.slice(
        Math.max(0, start - CONTEXT_LENGTH),
        start
      );

      const actualSuffix = fullText.slice(
        end,
        Math.min(fullText.length, end + CONTEXT_LENGTH)
      );

      const score =
        commonSuffixLength(actualPrefix, bookmark.prefix ?? '') +
        commonPrefixLength(actualSuffix, bookmark.suffix ?? '') -
        Math.abs(start - (expectedStart ?? start)) * 0.001;

      if (score > bestScore) {
        bestScore = score;
        bestCandidate = { start, end };
      }
    }

    if (!bestCandidate) {
      return null;
    }

    return createRangeFromTextOffsets(
      scrollRoot,
      bestCandidate.start,
      bestCandidate.end
    );
  }

  function locateByNormalizedText(scrollRoot, bookmark) {
    const mapping = buildNormalizedTextMapping(scrollRoot);
    const normalizedNeedle = normalizeText(bookmark.text);

    if (!normalizedNeedle) {
      return null;
    }

    const candidates = findAllOccurrences(mapping.text, normalizedNeedle);

    if (!candidates.length) {
      return null;
    }

    const normalizedPrefix = normalizeText(bookmark.prefix);
    const normalizedSuffix = normalizeText(bookmark.suffix);
    const expectedStart = getExpectedBookmarkStart(scrollRoot, bookmark);
    let normalizedIndex = candidates[0];
    let bestScore = -Infinity;

    for (const candidate of candidates) {
      const candidateEnd = candidate + normalizedNeedle.length;
      const originalStart = mapping.originalOffsets[candidate];
      const score =
        commonSuffixLength(
          normalizeText(
            mapping.text.slice(
              Math.max(0, candidate - CONTEXT_LENGTH),
              candidate
            )
          ),
          normalizedPrefix
        ) +
        commonPrefixLength(
          normalizeText(
            mapping.text.slice(
              candidateEnd,
              candidateEnd + CONTEXT_LENGTH
            )
          ),
          normalizedSuffix
        ) -
        Math.abs(originalStart - (expectedStart ?? originalStart)) * 0.001;

      if (score > bestScore) {
        bestScore = score;
        normalizedIndex = candidate;
      }
    }

    const normalizedEnd =
      normalizedIndex + normalizedNeedle.length - 1;

    const originalStart = mapping.originalOffsets[normalizedIndex];
    const originalEnd =
      mapping.originalOffsets[normalizedEnd] + 1;

    return createRangeFromTextOffsets(
      scrollRoot,
      originalStart,
      originalEnd
    );
  }

  function getExpectedBookmarkStart(root, bookmark) {
    const rootMessageId = root.matches?.(MESSAGE_SELECTOR)
      ? getMessageId(root)
      : null;

    if (
      rootMessageId &&
      rootMessageId === bookmark.messageId &&
      Number.isInteger(bookmark.messageStart)
    ) {
      return bookmark.messageStart;
    }

    return Number.isInteger(bookmark.start) ? bookmark.start : null;
  }

  function scrollRangeToCenter(scrollRoot, range) {
    const targetElement = getParentElement(range.startContainer);
    const endElement = getParentElement(range.endContainer);
    if (!isConversationElement(scrollRoot) || !isConversationElement(targetElement) ||
        !isConversationElement(endElement) || !scrollRoot.contains(targetElement) ||
        !scrollRoot.contains(endElement)) return false;
    const rect = getUsefulRangeRect(range);

    if (!rect) {
      const targetRect = targetElement.getBoundingClientRect();
      if (targetRect.width <= 0 || targetRect.height <= 0) return false;
      targetElement.scrollIntoView({ behavior: 'instant', block: 'center' });
      return true;
    }

    const host = getScrollHost(targetElement);
    const isDocument = host === document.scrollingElement;
    const top = isDocument ? 0 : host.getBoundingClientRect().top;
    const height = isDocument ? window.innerHeight : host.clientHeight;
    if (height <= 0 || !isConversationElement(host)) return false;
    const bounds = getScrollBounds(host);
    const target = host.scrollTop + rect.top - top + rect.height / 2 - height / 2;
    host.scrollTo({
      top: Math.min(bounds.maximum, Math.max(bounds.minimum, target)),
      behavior: 'instant',
    });
    return true;
  }

  /**
   * Highlighting
   */

  function initializePersistentHighlights() {
    const pageObserver = new MutationObserver(mutations => {
      ensureUiMounted();
      if (mutations.some(mutation => !mutation.target.closest?.('#tm-bookmark-window, #tm-bookmark-selection-button'))) {
        scheduleOutlineDomSync();
        queueOutlineActiveUpdate();
      }
    });
    pageObserver.observe(document.documentElement, {
      childList: true, characterData: true, subtree: true,
      attributes: true,
      attributeFilter: ['data-turn', 'data-message-id', 'data-message-author-role',
        'data-turn-key', 'data-chatgpt-search-message-ids', 'data-testid',
        'data-app-shell-active-page', 'hidden', 'aria-hidden', 'style'],
    });
    if (!CSS.highlights || typeof Highlight === 'undefined') return;

    persistentBookmarkHighlight = new Highlight();
    persistentReplyHighlight = new Highlight();
    CSS.highlights.set(
      'tm-bookmark-persistent',
      persistentBookmarkHighlight
    );
    CSS.highlights.set('tm-reply-persistent', persistentReplyHighlight);

    persistentHighlightObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          intersectingTurnContainers.add(entry.target);
        } else {
          intersectingTurnContainers.delete(entry.target);
        }
      }
      schedulePersistentHighlightRefresh();
    }, {
      root: null,
      rootMargin: '800px 0px',
    });

    persistentHighlightMutationObserver = new MutationObserver(mutations => {
      let needsRefresh = false;

      for (const mutation of mutations) {
        if (mutation.target.closest?.('#tm-bookmark-window, #tm-bookmark-selection-button')) continue;
        if (mutation.type === 'attributes') {
          observeTurnContainers(mutation.target);
          needsRefresh = true;
        }
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            observeTurnContainers(node);
          }
          needsRefresh = true;
        }
        if (mutation.type === 'characterData') needsRefresh = true;
        if (mutation.removedNodes.length) needsRefresh = true;
      }

      if (needsRefresh) schedulePersistentHighlightRefresh();
    });

    persistentHighlightMutationObserver.observe(document.documentElement, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-message-id', 'data-message-author-role', 'data-turn',
        'data-turn-key', 'data-content-search-turn-key', 'data-testid',
        'data-chatgpt-search-message-ids', 'data-chatgpt-search-unit-key',
        'data-app-shell-active-page', 'hidden', 'aria-hidden', 'style'],
    });
    observeTurnContainers(document);
  }

  function observeTurnContainers(root) {
    if (!persistentHighlightObserver) return;

    const containers = [
      ...(root.matches?.(TURN_CONTAINER_SELECTOR) ? [root] : []),
      ...root.querySelectorAll(TURN_CONTAINER_SELECTOR),
    ];

    for (const container of containers) {
      if (!isConversationElement(container) || observedTurnContainers.has(container)) continue;
      observedTurnContainers.add(container);
      persistentHighlightObserver.observe(container);
    }
  }

  function schedulePersistentHighlightRefresh() {
    if (!persistentHighlightObserver || persistentHighlightRefreshTimer) {
      return;
    }
    persistentHighlightRefreshTimer = setTimeout(
      refreshPersistentHighlights,
      120
    );
  }

  function refreshPersistentHighlights() {
    persistentHighlightRefreshTimer = null;
    prunePersistentHighlightRanges();

    for (const container of [...intersectingTurnContainers]) {
      if (!isConversationElement(container)) {
        intersectingTurnContainers.delete(container);
        continue;
      }
      highlightBookmarksInContainer(container);
    }
  }

  function highlightBookmarksInContainer(container) {
    if (!getMessageElements(container).length) return;

    for (const bookmark of bookmarks) {
      const targetRange = locatePersistentBookmarkRange(container, bookmark);
      if (targetRange) {
        setPersistentHighlightRange(bookmark.id, 'target', targetRange);
      }

      if (bookmark.replyContent) {
        const replyRange = locatePersistentReplyRange(container, bookmark);
        if (replyRange) {
          setPersistentHighlightRange(
            bookmark.id,
            'reply',
            replyRange
          );
        }
      }
    }
  }

  function locatePersistentBookmarkRange(container, bookmark) {
    if (!bookmark?.text) return null;

    // Resolve once against the whole conversation root and only paint the
    // turn that owns the winning range. Searching every visible turn
    // independently makes identical text look like multiple bookmarks.
    const scrollRoot = getConversationRoot(container);
    const range = scrollRoot
      ? locateAnchoredBookmarkRange(scrollRoot, bookmark)
      : null;

    return isRangeInsideContainer(range, container) ? range : null;
  }

  function locatePersistentReplyRange(container, bookmark) {
    const replyContent = normalizeText(bookmark.replyContent);

    if (!replyContent) return null;

    // Newer bookmarks have a stable reply message id. Do not let another
    // message containing the same text take its place while that message is
    // mounted elsewhere in the document.
    const replyMessage = findMessageById(bookmark.replyMessageId);

    if (replyMessage) {
      if (!container.contains(replyMessage)) return null;
      return locateByNormalizedText(replyMessage, {
        text: replyContent,
      });
    }

    // If the message id is stale or belongs to an older bookmark, constrain
    // text recovery to the recorded turn before considering legacy hints.
    const containerIds = getBookmarkContainerIds(bookmark, 'reply');
    const containerId = getContainerId(container);

    if (containerIds.length) {
      if (!containerIds.includes(containerId)) return null;
      return findReplyMatch(container, replyContent)?.targetRange || null;
    }

    if (isValidTurnID(bookmark.replyTurnID)) {
      if (getTurnIndex(container) !== bookmark.replyTurnID) return null;
      return findReplyMatch(container, replyContent)?.targetRange || null;
    }

    // Very old records may contain only reply text. Pick one conversation-wide
    // match, then highlight it only when its owning turn is visited.
    const scrollRoot = getConversationRoot(container);
    const match = findReplyMatch(scrollRoot, replyContent);
    return isRangeInsideContainer(match?.targetRange, container)
      ? match.targetRange
      : null;
  }

  function isRangeInsideContainer(range, container) {
    return Boolean(
      range &&
      container.contains(range.startContainer) &&
      container.contains(range.endContainer)
    );
  }

  function setPersistentHighlightRange(bookmarkId, kind, range) {
    const key = `${bookmarkId}:${kind}`;
    const bookmark = bookmarks.find(item => item.id === bookmarkId);
    const highlight =
      kind === 'reply' || (kind === 'target' && bookmark?.replyContent)
      ? persistentReplyHighlight
      : persistentBookmarkHighlight;
    const previous = persistentHighlightRanges.get(key);

    if (
      !highlight ||
      (previous?.range === range && previous.highlight === highlight)
    ) {
      return;
    }
    if (previous) previous.highlight.delete(previous.range);

    highlight.add(range);
    persistentHighlightRanges.set(key, {
      bookmarkId,
      kind,
      highlight,
      range,
    });
  }

  function prunePersistentHighlightRanges() {
    for (const [key, entry] of persistentHighlightRanges) {
      const startElement = getParentElement(entry.range.startContainer);
      const endElement = getParentElement(entry.range.endContainer);

      if (!isConversationElement(startElement) || !isConversationElement(endElement)) {
        entry.highlight.delete(entry.range);
        persistentHighlightRanges.delete(key);
      }
    }
  }

  function removePersistentBookmarkRanges(bookmarkId) {
    for (const kind of ['target', 'reply']) {
      const key = `${bookmarkId}:${kind}`;
      const entry = persistentHighlightRanges.get(key);
      if (!entry) continue;
      entry.highlight.delete(entry.range);
      persistentHighlightRanges.delete(key);
    }
  }

  function resetPersistentHighlights() {
    for (const entry of persistentHighlightRanges.values()) {
      entry.highlight.delete(entry.range);
    }
    persistentHighlightRanges.clear();
  }

  function highlightRange(range) {
    clearCurrentHighlight();

    if (CSS.highlights && typeof Highlight !== 'undefined') {
      const highlight = new Highlight(range);
      CSS.highlights.set('tm-bookmark-highlight', highlight);

      highlightCleanupTimer = window.setTimeout(() => {
        CSS.highlights.delete('tm-bookmark-highlight');
      }, 2500);

      return;
    }

    // Use the Selection API as a fallback for browsers that don't support CSS.highlights.
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    highlightCleanupTimer = window.setTimeout(() => {
      selection?.removeAllRanges();
    }, 2500);
  }

  function clearCurrentHighlight() {
    if (highlightCleanupTimer) {
      clearTimeout(highlightCleanupTimer);
      highlightCleanupTimer = null;
    }

    CSS.highlights?.delete('tm-bookmark-highlight');
  }

  /**
   * DOM/text position utilities
   */

  function getCanonicalRangeOffsets(root, selectedRange) {
    const nodes = collectTextNodes(root);
    let start = null;
    let end = null;

    for (const item of nodes) {
      // This works for ordinary text as well as deeply nested KaTeX and
      // CodeMirror spans. It also avoids compareBoundaryPoints direction
      // mistakes that can reject every node in a valid selection.
      try {
        if (!selectedRange.intersectsNode(item.node)) {
          continue;
        }
      } catch {
        continue;
      }

      let localStart = 0;
      let localEnd = item.text.length;

      if (selectedRange.startContainer === item.node) {
        localStart = clampOffset(item.node, selectedRange.startOffset);
      }
      if (selectedRange.endContainer === item.node) {
        localEnd = clampOffset(item.node, selectedRange.endOffset);
      }

      if (start === null) start = item.start + localStart;
      end = item.start + localEnd;
    }

    return start === null || end === null ? null : { start, end };
  }

  function getCanonicalRangeText(root, range) {
    const offsets = getCanonicalRangeOffsets(root, range);
    return offsets
      ? getCanonicalRootText(root).slice(offsets.start, offsets.end)
      : '';
  }

  function createRangeFromTextOffsets(root, start, end) {
    if (start < 0 || end < start) {
      return null;
    }

    const textNodes = collectTextNodes(root);

    let startPoint = null;
    let endPoint = null;

    for (const item of textNodes) {
      const nodeStart = item.start;
      const nodeEnd = item.end;

      if (
        !startPoint &&
        start >= nodeStart &&
        start <= nodeEnd
      ) {
        startPoint = {
          node: item.node,
          offset: start - nodeStart,
        };
      }

      if (
        !endPoint &&
        end >= nodeStart &&
        end <= nodeEnd
      ) {
        endPoint = {
          node: item.node,
          offset: end - nodeStart,
        };
      }

      if (startPoint && endPoint) {
        break;
      }
    }

    if (!startPoint || !endPoint) {
      return null;
    }

    try {
      const range = document.createRange();
      range.setStart(
        startPoint.node,
        clampOffset(startPoint.node, startPoint.offset)
      );
      range.setEnd(
        endPoint.node,
        clampOffset(endPoint.node, endPoint.offset)
      );
      return range;
    } catch {
      return null;
    }
  }

  function collectTextNodes(root) {
    const walker = document.createTreeWalker(
      root,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (!node.nodeValue) {
            return NodeFilter.FILTER_REJECT;
          }

          const parent = node.parentElement;

          if (
            !parent ||
            parent.closest(IGNORED_TEXT_SELECTOR)
          ) {
            return NodeFilter.FILTER_REJECT;
          }

          return NodeFilter.FILTER_ACCEPT;
        },
      }
    );

    const result = [];
    let offset = 0;
    let node;

    while ((node = walker.nextNode())) {
      const text = node.nodeValue;

      result.push({
        node,
        text,
        start: offset,
        end: offset + text.length,
      });

      offset += text.length;
    }

    return result;
  }

  function getCanonicalRootText(root) {
    return collectTextNodes(root)
      .map(({ text }) => text)
      .join('');
  }

  function getNodePath(root, node) {
    const path = [];
    let current = node;

    while (current && current !== root) {
      const parent = current.parentNode;

      if (!parent) {
        return null;
      }

      path.unshift([...parent.childNodes].indexOf(current));
      current = parent;
    }

    return current === root ? path : null;
  }

  function resolveNodePath(root, path) {
    let current = root;

    for (const index of path) {
      current = current?.childNodes?.[index];

      if (!current) {
        return null;
      }
    }

    return current;
  }

  function clampOffset(node, offset) {
    const max =
      node.nodeType === Node.TEXT_NODE
        ? node.nodeValue.length
        : node.childNodes.length;

    return Math.min(Math.max(0, Number(offset) || 0), max);
  }

  function getScrollRootIndex(root) {
    return [...document.querySelectorAll(SCROLL_ROOT_SELECTOR)]
      .indexOf(root);
  }

  function getUsefulRangeRect(range) {
    const boundingRect = range.getBoundingClientRect();

    if (boundingRect.width || boundingRect.height) {
      return boundingRect;
    }

    const rects = [...range.getClientRects()];
    return rects.find(rect => rect.width || rect.height) ?? null;
  }

  function findAllOccurrences(haystack, needle) {
    const results = [];
    let index = 0;

    while (index <= haystack.length - needle.length) {
      const found = haystack.indexOf(needle, index);

      if (found === -1) {
        break;
      }

      results.push(found);
      index = found + Math.max(1, needle.length);
    }

    return results;
  }

  function commonPrefixLength(a, b) {
    const max = Math.min(a.length, b.length);
    let count = 0;

    while (count < max && a[count] === b[count]) {
      count++;
    }

    return count;
  }

  function commonSuffixLength(a, b) {
    const max = Math.min(a.length, b.length);
    let count = 0;

    while (
      count < max &&
      a[a.length - 1 - count] === b[b.length - 1 - count]
    ) {
      count++;
    }

    return count;
  }

  function normalizeText(text) {
    return String(text ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function buildNormalizedTextMapping(root) {
    const originalText = getCanonicalRootText(root);

    let normalized = '';
    const originalOffsets = [];
    let previousWasWhitespace = false;

    for (let i = 0; i < originalText.length; i++) {
      const char = originalText[i];
      const isWhitespace = /\s/.test(char);

      if (isWhitespace) {
        if (!previousWasWhitespace && normalized.length > 0) {
          normalized += ' ';
          originalOffsets.push(i);
        }

        previousWasWhitespace = true;
      } else {
        normalized += char;
        originalOffsets.push(i);
        previousWasWhitespace = false;
      }
    }

    return {
      text: normalized.trim(),
      originalOffsets,
    };
  }

  /**
   * Bookmark window
   */

  function createBookmarkButton() {
    bookmarkButton = document.createElement('div');
    bookmarkButton.id = 'tm-bookmark-selection-button';

    const addButton = document.createElement('button');
    addButton.type = 'button';
    addButton.textContent = 'Bookmark';
    addButton.addEventListener('click', () => {
      createBookmarkFromPendingSelection();
    });

    const markdownButton = document.createElement('button');
    markdownButton.type = 'button';
    markdownButton.textContent = 'Copy Markdown';
    markdownButton.addEventListener('click', copyPendingSelectionAsMarkdown);

    const replyButton = document.createElement('button');
    replyButton.type = 'button';
    replyButton.textContent = 'Reply';
    replyButton.addEventListener('click', () => {
      replyToPendingSelection();
    });

    bookmarkButton.append(addButton, markdownButton, replyButton);
    bookmarkButton.addEventListener(
      'mousedown',
      event => event.preventDefault()
    );

    document.documentElement.appendChild(bookmarkButton);
  }

  async function copyPendingSelectionAsMarkdown() {
    const range = pendingSelection?.range;

    if (!range) {
      hideBookmarkButton();
      return;
    }

    const container = document.createElement('div');
    container.appendChild(range.cloneContents());
    const markdown = domSelectionToMarkdown(container, range);

    if (!markdown) {
      showToast('No content to copy as Markdown');
      return;
    }

    try {
      await navigator.clipboard.writeText(markdown);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = markdown;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.documentElement.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      textarea.remove();

      if (!copied) {
        showToast('Copy failed, please check clipboard permissions');
        return;
      }
    }

    hideBookmarkButton();
    clearBrowserSelection();
    showToast('Markdown Copied');
  }

  function replyToPendingSelection(upgradeBookmarkId = null) {
    const selectionInfo = pendingSelection;

    if (!selectionInfo?.messageId) {
      showToast('Reply failed: no message ID found for the selection');
      return;
    }

    const message = findMessageById(selectionInfo.messageId);

    if (!message) {
      showToast('Cannot find the message for the selection');
      return;
    }

    const replySelection = getReplySelectionData(
      message,
      selectionInfo.range
    );

    if (!replySelection) {
      showToast('Cannot determine the selected text for reply');
      return;
    }

    const {
      messageText,
      selectionStart,
      selectionEnd,
    } = replySelection;
    const selectedText = normalizeReplyText(
      messageText.slice(selectionStart, selectionEnd)
    );
    const beforeText = normalizeReplyText(
      messageText.slice(0, selectionStart)
    );
    const afterText = normalizeReplyText(
      messageText.slice(selectionEnd)
    );

    if (!selectedText) {
      showToast('No text selected for reply');
      return;
    }

    const before = takeReplyContext(beforeText, 15, 'before');
    const after = takeReplyContext(afterText, 15, 'after');
    const quote = [
      '> ',
      before,
      before ? ' ' : '',
      '→ ',
      selectedText,
      ' ←',
      after ? ` ${after}` : '',
      '\n\n',
    ].join('');

    if (!insertPlainTextIntoPrompt(quote)) {
      showToast('Cannot find the ChatGPT input field');
      return;
    }

    hideBookmarkButton();
    clearBrowserSelection();
    monitorPendingReply(selectionInfo, quote, upgradeBookmarkId);
    showToast('Bookmark will be added after sending');
  }

  function getReplySelectionData(message, range) {
    const entries = collectReplyTextEntries(message);
    let messageText = '';
    let selectionStart = null;
    let selectionEnd = null;

    for (const entry of entries) {
      const entryStart = messageText.length;
      messageText += entry.text;

      try {
        if (!range.intersectsNode(entry.node)) {
          continue;
        }
      } catch {
        continue;
      }

      let localStart = 0;
      let localEnd = entry.text.length;

      // KaTeX is deliberately atomic: selecting any rendered part captures
      // the complete annotation rather than fragmented visual spans.
      if (entry.type === 'text') {
        if (range.startContainer === entry.node) {
          localStart = clampOffset(entry.node, range.startOffset);
        }
        if (range.endContainer === entry.node) {
          localEnd = clampOffset(entry.node, range.endOffset);
        }

        // A zero-width boundary at an adjacent text node is not content.
        if (localStart === localEnd) {
          continue;
        }
      }

      if (selectionStart === null) {
        selectionStart = entryStart + localStart;
      }
      selectionEnd = entryStart + localEnd;
    }

    if (selectionStart === null || selectionEnd === null) {
      return null;
    }

    return {
      messageText,
      selectionStart,
      selectionEnd,
    };
  }

  function collectReplyTextEntries(root) {
    const entries = [];

    function visit(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (node.nodeValue) {
          entries.push({
            type: 'text',
            node,
            text: node.nodeValue,
          });
        }
        return;
      }

      if (node.nodeType !== Node.ELEMENT_NODE) {
        return;
      }

      const element = node;

      if (element.matches('.katex')) {
        const latex = getKatexMarkdown(element);

        if (latex) {
          entries.push({
            type: 'latex',
            node: element,
            text: latex,
          });
        }
        return;
      }

      if (
        element !== root &&
        element.matches(IGNORED_TEXT_SELECTOR)
      ) {
        return;
      }

      for (const child of element.childNodes) {
        visit(child);
      }
    }

    visit(root);
    return entries;
  }

  function normalizeReplyText(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
  }

  function takeReplyContext(text, length, direction) {
    const characters = Array.from(text);

    if (!characters.length) {
      return '';
    }

    if (direction === 'before') {
      const excerpt = characters.slice(-length).join('');
      return characters.length > length ? `…${excerpt}` : excerpt;
    }

    const excerpt = characters.slice(0, length).join('');
    return characters.length > length ? `${excerpt}…` : excerpt;
  }

  function insertPlainTextIntoPrompt(text) {
    const editor = [...document.querySelectorAll(
      '#prompt-textarea[contenteditable="true"], ' +
      '.ProseMirror[contenteditable="true"][role="textbox"], ' +
      'form [contenteditable="true"][role="textbox"], textarea#prompt-textarea'
    )].find(node => isConversationElement(node) &&
      !node.closest('#tm-bookmark-window'));

    if (!editor) {
      return false;
    }

    editor.focus();
    if (editor instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      const value = `${editor.value}${editor.value.trim() ? '\n\n' : ''}${text}`;
      if (setter) setter.call(editor, value);
      else editor.value = value;
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      return true;
    }

    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);

    const prefix = editor.textContent.trim() ? '\n\n' : '';
    const value = `${prefix}${text}`;

    try {
      if (document.execCommand('insertText', false, value)) {
        return true;
      }
    } catch {
      // Continue with the plain-text DOM fallback below.
    }

    // Fallback for browsers that disable execCommand. This still inserts a
    // text node (never HTML) and notifies ProseMirror through a bubbling input.
    const textNode = document.createTextNode(value);
    range.insertNode(textNode);
    range.setStartAfter(textNode);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    editor.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      inputType: 'insertText',
      data: value,
    }));
    return true;
  }

  function domSelectionToMarkdown(container, sourceRange) {
    const startElement = getParentElement(sourceRange.startContainer);
    const endElement = getParentElement(sourceRange.endContainer);
    const startFormula = startElement?.closest('.katex');
    const endFormula = endElement?.closest('.katex');
    const startPre = startElement?.closest('pre');
    const endPre = endElement?.closest('pre');
    const startCode = startElement?.closest('code');
    const endCode = endElement?.closest('code');

    // cloneContents() intentionally omits unselected ancestors. Restore the
    // semantic wrapper when a selection lives wholly inside a formula or code
    // block, otherwise a partial code/formula selection would become plain text.
    if (startFormula && startFormula === endFormula) {
      const tex = startFormula
        .closest('[data-math-source]')
        ?.getAttribute('data-math-source')
        ?.trim() ?? '';
      if (tex) return `$${tex.replace(/\$/g, '\\$')}$`;
    }

    if (startPre && startPre === endPre) {
      const selectedCode = sourceRange.toString().replace(/^\n|\n$/g, '');
      const fence = selectedCode.includes('```') ? '````' : '```';
      return `${fence}\n${selectedCode}\n${fence}`;
    }

    if (startCode && startCode === endCode) {
      const selectedCode = sourceRange.toString();
      const fence = selectedCode.includes('`') ? '``' : '`';
      return `${fence}${selectedCode}${fence}`;
    }

    const renderChildren = node =>
      [...node.childNodes].map(renderNode).join('');

    function renderNode(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        return escapeMarkdownText(node.nodeValue);
      }

      if (node.nodeType !== Node.ELEMENT_NODE) {
        return '';
      }

      const element = node;

      if (element.matches('script, style, noscript, button, svg, textarea')) {
        return '';
      }

      if (element.matches('.katex-display, .katex')) {
        const tex = element
          .closest('[data-math-source]')
          ?.getAttribute('data-math-source')
          ?.trim() ?? '';

        if (tex) {
          const formula = `$${tex.replace(/\$/g, '\\$')}$`;
          return element.matches('.katex-display')
            ? `\n\n${formula}\n\n`
            : formula;
        }
      }

      if (
        element.matches(
          '.katex-mathml, .katex-html, [aria-hidden="true"], .select-none'
        )
      ) {
        return '';
      }

      const tag = element.tagName.toLowerCase();

      if (tag === 'pre') {
        const codeElement = element.querySelector(
          '.cm-content code, code'
        );
        const code = (codeElement?.textContent ?? element.textContent)
          .replace(/^\n|\n$/g, '');
        const language =
          [...element.querySelectorAll('[class*="language-"]')]
            .map(item =>
              [...item.classList]
                .find(name => name.startsWith('language-'))
                ?.slice(9)
            )
            .find(Boolean) ?? '';
        const fence = code.includes('```') ? '````' : '```';
        return `\n\n${fence}${language}\n${code}\n${fence}\n\n`;
      }

      if (tag === 'code') {
        const code = element.textContent;
        const fence = code.includes('`') ? '``' : '`';
        return `${fence}${code}${fence}`;
      }

      if (/^h[1-6]$/.test(tag)) {
        return `\n\n${'#'.repeat(Number(tag[1]))} ${renderChildren(element).trim()}\n\n`;
      }

      if (tag === 'p') {
        return `\n\n${renderChildren(element).trim()}\n\n`;
      }

      if (tag === 'br') {
        return '\n';
      }

      if (tag === 'strong' || tag === 'b') {
        return `**${renderChildren(element)}**`;
      }

      if (tag === 'em' || tag === 'i') {
        return `*${renderChildren(element)}*`;
      }

      if (tag === 'del' || tag === 's') {
        return `~~${renderChildren(element)}~~`;
      }

      if (tag === 'a') {
        const label = renderChildren(element).trim();
        const href = element.getAttribute('href');
        return href ? `[${label}](${href})` : label;
      }

      if (tag === 'blockquote') {
        return `\n\n${renderChildren(element)
          .trim()
          .split('\n')
          .map(line => `> ${line}`)
          .join('\n')}\n\n`;
      }

      if (tag === 'ul' || tag === 'ol') {
        const ordered = tag === 'ol';
        const items = [...element.children].filter(
          child => child.tagName === 'LI'
        );
        return `\n\n${items
          .map((item, index) => {
            const marker = ordered ? `${index + 1}.` : '-';
            return `${marker} ${renderChildren(item).trim()}`;
          })
          .join('\n')}\n\n`;
      }

      if (tag === 'li') {
        return renderChildren(element);
      }

      if (tag === 'hr') {
        return '\n\n---\n\n';
      }

      return renderChildren(element);
    }

    const markdown = renderChildren(container)
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    return restoreSharedMarkdownContext(
      markdown,
      startElement,
      endElement
    );
  }

  function restoreSharedMarkdownContext(markdown, startElement, endElement) {
    if (!markdown) return '';

    const shared = selector => {
      const start = startElement?.closest(selector);
      return start && start === endElement?.closest(selector) ? start : null;
    };

    let result = markdown;
    const strong = shared('strong, b');
    const emphasis = shared('em, i');
    const deleted = shared('del, s');
    const link = shared('a[href]');
    const heading = shared('h1, h2, h3, h4, h5, h6');
    const quote = shared('blockquote');

    if (strong) result = `**${result}**`;
    if (emphasis) result = `*${result}*`;
    if (deleted) result = `~~${result}~~`;
    if (link) result = `[${result}](${link.getAttribute('href')})`;
    if (heading) {
      result = `${'#'.repeat(Number(heading.tagName[1]))} ${result}`;
    }
    if (quote) {
      result = result.split('\n').map(line => `> ${line}`).join('\n');
    }

    return result;
  }

  function escapeMarkdownText(text) {
    return String(text ?? '').replace(/([\\`*_[\]<>])/g, '\\$1');
  }

  function createBookmarkWindow() {
    bookmarkWindow = document.createElement('aside');
    bookmarkWindow.id = 'tm-bookmark-window';

    const header = document.createElement('div');
    header.className = 'tm-bookmark-header';

    const tabs = document.createElement('div');
    tabs.className = 'tm-bookmark-tabs';

    bookmarkTabButton = document.createElement('button');
    bookmarkTabButton.type = 'button';
    bookmarkTabButton.className = 'tm-bookmark-tab';
    bookmarkTabButton.textContent = 'Bookmarks';
    bookmarkTabButton.title = 'Right-click: cloud sync / export / import';
    bookmarkTabButton.addEventListener('click', () => {
      setBookmarkWindowTab('bookmarks', true);
    });
    bookmarkTabButton.addEventListener('contextmenu', event => {
      event.preventDefault();
      showCloudMenu(event.clientX, event.clientY);
    });

    outlineTabButton = document.createElement('button');
    outlineTabButton.type = 'button';
    outlineTabButton.className = 'tm-bookmark-tab';
    outlineTabButton.textContent = 'Outline';
    outlineTabButton.addEventListener('click', () => {
      setBookmarkWindowTab('outline', true);
    });

    tabs.append(bookmarkTabButton, outlineTabButton);

    const controls = document.createElement('div');
    controls.className = 'tm-bookmark-controls';

    const importInput = document.createElement('input');
    importInput.type = 'file';
    importInput.accept = 'application/json,.json';
    importInput.style.position = 'fixed';
    importInput.style.width = '1px';
    importInput.style.height = '1px';
    importInput.style.overflow = 'hidden';
    importInput.style.clip = 'rect(0 0 0 0)';
    importInput.style.clipPath = 'inset(50%)';
    importInput.style.whiteSpace = 'nowrap';
    bookmarkImportInput = importInput;
    importInput.addEventListener('change', async () => {
      const file = importInput.files?.[0];

      if (file) {
        await importBookmarkBackup(file);
      }

      importInput.value = '';
    });
    document.documentElement.appendChild(importInput);

    const collapseButton = document.createElement('button');
    collapseButton.type = 'button';
    collapseButton.className = 'tm-bookmark-icon-button';
    collapseButton.title = 'Collapse';
    collapseButton.textContent = '−';

    collapseButton.addEventListener('click', () => {
      const collapsed =
        bookmarkWindow.dataset.collapsed === 'true';

      setWindowCollapsed(!collapsed);
    });

    controls.append(collapseButton);
    header.append(tabs, controls);

    const body = document.createElement('div');
    body.className = 'tm-bookmark-body';

    bookmarkPanel = document.createElement('div');
    bookmarkPanel.className = 'tm-bookmark-panel';

    bookmarkList = document.createElement('div');
    bookmarkList.className = 'tm-bookmark-list';

    emptyMessage = document.createElement('div');
    emptyMessage.className = 'tm-bookmark-empty';
    emptyMessage.textContent = 'No Bookmark';

    bookmarkPanel.append(emptyMessage, bookmarkList);

    outlinePanel = document.createElement('div');
    outlinePanel.className = 'tm-bookmark-panel';

    outlineList = document.createElement('div');
    outlineList.className = 'tm-outline-list';

    outlineEmptyMessage = document.createElement('div');
    outlineEmptyMessage.className = 'tm-bookmark-empty';
    outlineEmptyMessage.textContent = 'Open Outline to load messages';

    outlineLoadMoreSentinel = document.createElement('div');
    outlineLoadMoreSentinel.className = 'tm-outline-load-more-sentinel';
    outlineLoadMoreSentinel.setAttribute('aria-hidden', 'true');

    outlinePanel.append(
      outlineEmptyMessage,
      outlineList,
      outlineLoadMoreSentinel
    );

    body.append(bookmarkPanel, outlinePanel);
    bookmarkWindow.append(header, body);

    enableWindowDragging(bookmarkWindow, header);

    document.documentElement.appendChild(bookmarkWindow);
    initializeOutlineIntersectionObserver(body);
    setBookmarkWindowTab('bookmarks');
  }

  function setBookmarkWindowTab(tab, expand = false) {
    const nextTab = tab === 'outline' ? 'outline' : 'bookmarks';

    bookmarkWindow.dataset.tab = nextTab;
    bookmarkPanel.hidden = nextTab !== 'bookmarks';
    outlinePanel.hidden = nextTab !== 'outline';
    bookmarkTabButton.classList.toggle(
      'tm-bookmark-tab-active',
      nextTab === 'bookmarks'
    );
    outlineTabButton.classList.toggle(
      'tm-bookmark-tab-active',
      nextTab === 'outline'
    );

    if (expand) setWindowCollapsed(false);

    if (nextTab === 'outline') {
      void ensureOutlineLoaded();
    }
  }

  function initializeOutlineIntersectionObserver(scrollRoot) {
    outlineIntersectionObserver?.disconnect();
    outlineIntersectionObserver = new IntersectionObserver(entries => {
      if (
        entries.some(entry => entry.isIntersecting) &&
        bookmarkWindow.dataset.tab === 'outline'
      ) {
        void loadNextOutlinePage();
      }
    }, {
      root: scrollRoot,
      rootMargin: '0px 0px 120px',
    });
    outlineIntersectionObserver.observe(outlineLoadMoreSentinel);
  }

  function renderBookmarks() {
    bookmarkList.replaceChildren();

    emptyMessage.style.display =
      bookmarks.length === 0 ? 'block' : 'none';

    for (const bookmark of bookmarks) {
      const item = document.createElement('div');
      item.className = 'tm-bookmark-item';
      let jumpClickTimer = null;

      const jumpButton = document.createElement('button');
      jumpButton.type = 'button';
      jumpButton.className = 'tm-bookmark-jump';
      const displayTitle = getBookmarkDisplayTitle(bookmark);
      jumpButton.title = displayTitle;

      const text = document.createElement('div');
      text.className = 'tm-bookmark-item-text';
      text.textContent = truncateUnicode(
        displayTitle,
        MAX_TITLE_LENGTH
      );

      const meta = document.createElement('div');
      meta.className = 'tm-bookmark-item-meta';
      meta.textContent = formatDate(bookmark.createdAt);

      jumpButton.append(text, meta);
      jumpButton.addEventListener('click', event => {
        if (event.detail > 1) return;
        jumpClickTimer = setTimeout(() => {
          jumpClickTimer = null;
          jumpToBookmark(bookmark);
        }, 220);
      });

      const replyJumpButton = document.createElement('button');
      replyJumpButton.type = 'button';
      replyJumpButton.className = 'tm-bookmark-reply-jump';
      replyJumpButton.title = ' Jump to Reply';
      replyJumpButton.setAttribute('aria-label', ' Jump to Reply');
      replyJumpButton.textContent = '↪';
      replyJumpButton.addEventListener('click', event => {
        event.stopPropagation();
        jumpToReply(bookmark);
      });
      replyJumpButton.addEventListener('contextmenu', event => {
        event.preventDefault();
        event.stopPropagation();
        void copyBookmarkLink(bookmark, 'reply');
      });

      const deleteButton = document.createElement('button');
      deleteButton.type = 'button';
      deleteButton.className = 'tm-bookmark-delete';
      deleteButton.title = ' Delete';
      deleteButton.setAttribute('aria-label', 'Delete Bookmark');
      deleteButton.textContent = '×';

      deleteButton.addEventListener('click', event => {
        event.stopPropagation();
        deleteBookmark(bookmark.id);
      });

      item.append(jumpButton);
      if (bookmark.replyContent) {
        item.append(replyJumpButton);
      }
      item.append(deleteButton);
      item.addEventListener('dblclick', event => {
        if (event.target.closest(
          '.tm-bookmark-reply-jump, .tm-bookmark-delete'
        )) {
          return;
        }
        event.preventDefault();
        clearTimeout(jumpClickTimer);
        jumpClickTimer = null;
        renameBookmark(bookmark);
      });
      item.addEventListener('contextmenu', event => {
        event.preventDefault();
        void copyBookmarkLink(bookmark, 'mark');
      });
      bookmarkList.appendChild(item);
    }
  }

  function renderOutline(statusMessage) {
    if (
      !outlineList ||
      !outlineEmptyMessage ||
      !outlineLoadMoreSentinel
    ) {
      return;
    }
    if (statusMessage !== undefined) {
      outlineStatusMessage = statusMessage;
    }

    outlineList.replaceChildren();
    const items = getOutlineItemsNewestFirst();

    outlineEmptyMessage.style.display = items.length ? 'none' : 'block';
    outlineEmptyMessage.textContent =
      outlineStatusMessage || 'No user messages';
    outlineLoadMoreSentinel.hidden =
      !outlineHasMore || !outlineLoadedConversationId;

    for (const item of items) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'tm-outline-item';
      button.dataset.messageId = item.id;
      button.title = item.displayText || item.text;

      const text = document.createElement('div');
      text.className = 'tm-outline-item-text';
      text.textContent = truncateUnicode(
        item.displayText || item.text,
        OUTLINE_PREVIEW_LENGTH
      );

      const meta = document.createElement('div');
      meta.className = 'tm-outline-item-meta';
      meta.textContent = item.createTime ? formatDate(item.createTime * 1000) : 'Time unavailable';

      button.append(text, meta);
      button.addEventListener('click', () => {
        void jumpToOutlineMessage(item);
      });
      outlineList.appendChild(button);
    }

    if (outlineTabButton && outlineLoadedConversationId) {
      outlineTabButton.textContent = `Outline ${items.length}`;
    }
    renderOutlineActiveState();
    queueOutlineActiveUpdate();
  }

  function getCurrentPageUrl() {
    try {
      return new URL(location.href);
    } catch {
      return null;
    }
  }

  function createBookmarkLink(bookmark, target) {
    const url = getCurrentPageUrl();
    if (!url) return '';
    url.searchParams.set('bookmark', bookmark.id);
    url.searchParams.set('target', target === 'reply' ? 'reply' : 'mark');
    return url.href;
  }

  async function copyBookmarkLink(bookmark, target) {
    const copied = await copyTextToClipboard(
      createBookmarkLink(bookmark, target)
    );
    showToast(copied
      ? `${target === 'reply' ? 'Reply' : 'Bookmark'} link copied`
      : 'Copy failed, please check clipboard permissions');
  }

  async function copyTextToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.documentElement.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      textarea.remove();
      return copied;
    }
  }

  async function maybeJumpToLinkedBookmark() {
    const url = getCurrentPageUrl();
    if (!url) return;
    const bookmarkId = url.searchParams.get('bookmark') || '';
    const target = url.searchParams.get('target');

    if (!bookmarkId || !['mark', 'reply'].includes(target)) return;

    const linkedUrlKey = getUrlKey();
    const signature = `${linkedUrlKey}:${bookmarkId}:${target}`;
    if (
      consumedBookmarkDeepLink === signature ||
      activeBookmarkDeepLink === signature
    ) {
      return;
    }
    activeBookmarkDeepLink = signature;

    let bookmark = null;

    try {
      // Route transitions, cloud authentication and IndexedDB initialization
      // can finish in different orders. Keep retrying the storage read instead
      // of treating the first empty list as a definitive missing bookmark.
      const deadline = Date.now() + 20000;

      while (Date.now() < deadline) {
        const currentUrl = new URL(location.href);
        const linkIsStillCurrent =
          getUrlKey() === linkedUrlKey &&
          currentUrl.searchParams.get('bookmark') === bookmarkId &&
          currentUrl.searchParams.get('target') === target;

        if (!linkIsStillCurrent) return;

        bookmark = bookmarks.find(item => item.id === bookmarkId) || null;
        if (bookmark) break;

        try {
          const reloadedBookmarks = await loadBookmarks(linkedUrlKey);
          bookmark = reloadedBookmarks.find(
            item => item.id === bookmarkId
          ) || null;

          if (bookmark && getUrlKey() === linkedUrlKey) {
            bookmarks = reloadedBookmarks;
            renderBookmarks();
            syncWindowCollapsedAfterUrlSettles();
            resetPersistentHighlights();
            schedulePersistentHighlightRefresh();
            break;
          }
        } catch (error) {
          console.debug(
            '[Text Bookmarks] Deep link bookmark reload deferred:',
            error
          );
        }

        await wait(750);
      }

      if (!bookmark) {
        showToast('Cannot find the Bookmark from this link');
        return;
      }
      if (target === 'reply' && !bookmark.replyContent) {
        showToast('This Bookmark has no Reply target');
        return;
      }

      if (document.readyState === 'loading') {
        await new Promise(resolve => {
          window.addEventListener('DOMContentLoaded', resolve, { once: true });
        });
      }
      const conversationReady = await waitForConversationAjaxReady(30000);
      if (!conversationReady) {
        // Do not consume the link while ChatGPT is still showing only its
        // shell. A later retry can continue after its AJAX request finishes.
        setTimeout(() => void maybeJumpToLinkedBookmark(), 1000);
        return;
      }

      consumedBookmarkDeepLink = signature;

      if (target === 'reply') {
        await jumpToReply(bookmark);
      } else {
        await jumpToBookmark(bookmark);
      }
    } finally {
      if (activeBookmarkDeepLink === signature) {
        activeBookmarkDeepLink = '';
      }
    }
  }

  async function waitForConversationAjaxReady(timeout) {
    const deadline = Date.now() + timeout;

    while (Date.now() < deadline) {
      const remaining = Math.max(0, deadline - Date.now());
      const readyContainer = await waitForCondition(() => {
        const containers = getTurnContainers();
        return containers.find(container => {
          const message = container.querySelector(MESSAGE_SELECTOR);
          const scrollRoot = getConversationRoot(container);
          return message && scrollRoot;
        }) || false;
      }, Math.min(remaining, 5000));

      if (!readyContainer) continue;

      // The first successful mutation may be an intermediate React tree.
      // Require the mounted conversation subtree to survive a short quiet
      // period before starting pagination and range recovery.
      await nextAnimationFrames(2);
      await wait(300);

      if (
        readyContainer.isConnected &&
        getConversationRoot(readyContainer) &&
        readyContainer.querySelector(MESSAGE_SELECTOR)
      ) {
        return true;
      }
    }

    return false;
  }

  function renameBookmark(bookmark) {
    const value = prompt(
      'Please enter the Bookmark title; leave empty to restore the selected text:',
      bookmark.title || bookmark.text
    );

    if (value === null) {
      return;
    }

    const title = value.trim();

    if (title && title !== bookmark.text) {
      bookmark.title = title;
      bookmark.autoGeneratedTitle = false;
    } else {
      delete bookmark.title;
      delete bookmark.autoGeneratedTitle;
    }

    saveBookmarks();
    renderBookmarks();
  }

  function deleteBookmark(id) {
    bookmarks = bookmarks.filter(bookmark => bookmark.id !== id);
    saveBookmarks();
    renderBookmarks();
    removePersistentBookmarkRanges(id);
    schedulePersistentHighlightRefresh();
  }

  function setWindowCollapsed(collapsed) {
    bookmarkWindow.dataset.collapsed = String(collapsed);

    const collapseButton = bookmarkWindow.querySelector(
      '.tm-bookmark-icon-button'
    );

    if (collapseButton) {
      collapseButton.textContent = collapsed ? '+' : '−';
      collapseButton.title = collapsed ? 'Expand' : 'Collapse';
    }
  }

  function syncWindowCollapsedAfterUrlSettles(time = 5000) {
    clearTimeout(autoExpandTimer);
    autoExpandTimer = null;

    autoExpandTimer = setTimeout(() => {
      autoExpandTimer = null;
      setWindowCollapsed(false);
    }, time);
  }

  function flashWindow() {
    bookmarkWindow.classList.remove('tm-bookmark-window-flash');

    requestAnimationFrame(() => {
      bookmarkWindow.classList.add('tm-bookmark-window-flash');

      setTimeout(() => {
        bookmarkWindow.classList.remove(
          'tm-bookmark-window-flash'
        );
      }, 500);
    });
  }

  function enableWindowDragging(windowElement, handle) {
    let dragging = false;
    let offsetX = 0;
    let offsetY = 0;

    handle.addEventListener('mousedown', event => {
      if (event.button !== 0) {
        return;
      }

      if (event.target.closest('button, label, input')) {
        return;
      }

      const rect = windowElement.getBoundingClientRect();

      dragging = true;
      offsetX = event.clientX - rect.left;
      offsetY = event.clientY - rect.top;

      windowElement.style.right = 'auto';
      windowElement.style.bottom = 'auto';
      windowElement.style.left = `${rect.left}px`;
      windowElement.style.top = `${rect.top}px`;

      event.preventDefault();
    });

    document.addEventListener('mousemove', event => {
      if (!dragging) {
        return;
      }

      const rect = windowElement.getBoundingClientRect();
      const margin = 8;

      const left = Math.min(
        Math.max(margin, event.clientX - offsetX),
        window.innerWidth - rect.width - margin
      );

      const top = Math.min(
        Math.max(margin, event.clientY - offsetY),
        window.innerHeight - rect.height - margin
      );

      windowElement.style.left = `${left}px`;
      windowElement.style.top = `${top}px`;
    });

    document.addEventListener('mouseup', () => {
      dragging = false;
    });
  }

  /**
   * Persistence
   */

  function getUrlKey() {
    return getLastPathPart(location.pathname);
  }

  function getConversationId() {
    const parts = location.pathname.split('/').filter(Boolean);
    const conversationMarker = parts.lastIndexOf('c');
    return conversationMarker !== -1
      ? parts[conversationMarker + 1] || ''
      : '';
  }

  function getLastPathPart(pathOrUrl) {
    try {
      const pathname = new URL(pathOrUrl, location.origin).pathname;
      return pathname.split('/').filter(Boolean).at(-1) ?? '';
    } catch {
      return String(pathOrUrl ?? '')
        .split(/[?#]/, 1)[0]
        .split('/')
        .filter(Boolean)
        .at(-1) ?? '';
    }
  }

  function migrateBookmarkData() {
    const storedVersion =
      Number.parseInt(localStorage.getItem(DATA_VERSION_KEY), 10) || 0;

    if (storedVersion >= DATA_VERSION) {
      return;
    }

    try {
      const sourceKeys = [];
      const mergedByUrlKey = new Map();

      for (let index = 0; index < localStorage.length; index++) {
        const storageKey = localStorage.key(index);

        if (
          !storageKey?.startsWith(STORAGE_PREFIX) ||
          storageKey === DATA_VERSION_KEY
        ) {
          continue;
        }

        const oldUrlKey = storageKey.slice(STORAGE_PREFIX.length);
        const newUrlKey = getLastPathPart(oldUrlKey);

        if (!newUrlKey) {
          continue;
        }

        let storedBookmarks;

        try {
          storedBookmarks = JSON.parse(localStorage.getItem(storageKey));
        } catch {
          continue;
        }

        if (!Array.isArray(storedBookmarks)) {
          continue;
        }

        sourceKeys.push(storageKey);

        const mergedBookmarks = mergedByUrlKey.get(newUrlKey) ?? [];
        mergedBookmarks.push(...storedBookmarks);
        mergedByUrlKey.set(newUrlKey, mergedBookmarks);
      }

      const destinationKeys = new Set();

      for (const [urlKey, mergedBookmarks] of mergedByUrlKey) {
        const destinationKey = `${STORAGE_PREFIX}${urlKey}`;
        destinationKeys.add(destinationKey);
        localStorage.setItem(
          destinationKey,
          JSON.stringify(mergedBookmarks)
        );
      }

      for (const sourceKey of sourceKeys) {
        if (!destinationKeys.has(sourceKey)) {
          localStorage.removeItem(sourceKey);
        }
      }

      localStorage.setItem(DATA_VERSION_KEY, String(DATA_VERSION));
    } catch (error) {
      console.error('[Text Bookmarks] Migration failed:', error);
    }
  }

  function exportBookmarkBackup() {
    try {
      const bookmarkData = {};

      for (let index = 0; index < localStorage.length; index++) {
        const storageKey = localStorage.key(index);

        if (
          !storageKey?.startsWith(STORAGE_PREFIX) ||
          storageKey === DATA_VERSION_KEY
        ) {
          continue;
        }

        const urlKey = storageKey.slice(STORAGE_PREFIX.length);
        const storedBookmarks = JSON.parse(
          localStorage.getItem(storageKey)
        );

        if (urlKey && Array.isArray(storedBookmarks)) {
          bookmarkData[urlKey] = storedBookmarks;
        }
      }

      const backup = {
        format: 'gptweb-enhanced-bookmarks',
        dataVersion: DATA_VERSION,
        exportedAt: new Date().toISOString(),
        bookmarks: bookmarkData,
      };
      const blob = new Blob(
        [JSON.stringify(backup, null, 2)],
        { type: 'application/json' }
      );
      const downloadUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      const date = new Date().toISOString().slice(0, 10);

      link.href = downloadUrl;
      link.download = `gptweb-bookmarks-backup-${date}.json`;
      document.documentElement.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(downloadUrl), 0);
      showToast('Bookmark backup exported');
    } catch (error) {
      console.error('[Text Bookmarks] Export failed:', error);
      showToast('Bookmark backup export failed');
    }
  }

  async function importBookmarkBackup(file) {
    try {
      const backup = JSON.parse(await file.text());

      if (
        backup?.format !== 'gptweb-enhanced-bookmarks' ||
        !backup.bookmarks ||
        typeof backup.bookmarks !== 'object' ||
        Array.isArray(backup.bookmarks)
      ) {
        throw new Error('Invalid backup format');
      }

      const entries = Object.entries(backup.bookmarks);

      if (
        entries.some(
          ([urlKey, value]) =>
            !urlKey ||
            !Array.isArray(value)
        )
      ) {
        throw new Error('Invalid bookmark data');
      }

      for (const [urlKey, storedBookmarks] of entries) {
        if (isCloudLoggedIn()) {
          await cloudSave(urlKey, storedBookmarks);
        } else {
          localStorage.setItem(
            `${STORAGE_PREFIX}${urlKey}`,
            JSON.stringify(storedBookmarks)
          );
        }
      }

      localStorage.setItem(DATA_VERSION_KEY, String(DATA_VERSION));
      await refreshBookmarks(currentUrlKey);
      showToast(`Imported ${entries.length} bookmark lists`);
    } catch (error) {
      console.error('[Text Bookmarks] Import failed:', error);
      showToast('Bookmark backup import failed');
    }
  }

  function getStorageKey(urlKey = currentUrlKey) {
    return `${STORAGE_PREFIX}${urlKey}`;
  }

  function installUrlChangeListener() {
    const notify = () => window.dispatchEvent(new Event('tm:urlchange'));
    const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    for (const method of ['pushState', 'replaceState']) {
      const original = pageWindow.history[method];
      try {
        pageWindow.history[method] = function (...args) {
          const result = original.apply(this, args);
          notify();
          return result;
        };
      } catch {
        // URL polling below also handles isolated userscript worlds.
      }
    }
    setInterval(() => {
      ensureUiMounted();
      if (location.href !== navigationUrl) notify();
    }, 1000);

    window.addEventListener('popstate', notify);
    window.addEventListener('hashchange', notify);
    window.addEventListener('tm:urlchange', handleUrlChange);
  }

  function ensureUiMounted() {
    if (!document.body) return;
    for (const element of [bookmarkWindow, bookmarkButton, bookmarkImportInput]) {
      if (element && !element.isConnected) document.body.appendChild(element);
    }
    if (!document.getElementById('tm-bookmark-styles')) injectStyles();
  }

  function handleUrlChange() {
    navigationUrl = location.href;
    const conversationId = getConversationId();
    const conversationChanged = conversationId !== navigationConversationId;
    const firstConversationStarted = !navigationConversationId && Boolean(conversationId);
    if (conversationChanged) {
      if (!firstConversationStarted) navigationGeneration++;
      navigationConversationId = conversationId;
    }
    clearTimeout(autoExpandTimer);
    autoExpandTimer = null;
    clearTimeout(highlightSingleClickTimer);
    highlightSingleClickTimer = null;
    if (conversationChanged && !firstConversationStarted) clearReplyTurnMonitors();

    // history events may fire before location has settled in some frameworks.
    queueMicrotask(() => {
      const nextUrlKey = getUrlKey();

      if (nextUrlKey === currentUrlKey) {
        syncWindowCollapsedAfterUrlSettles();
        void maybeJumpToLinkedBookmark();
        return;
      }

      hideBookmarkButton();
      clearCurrentHighlight();
      resetPersistentHighlights();
      outlineLoadGeneration++;
      outlineLoadingPromise = null;
      outlineLoadedConversationId = '';
      outlineStatusMessage = '';
      outlineMessages.clear();
      outlineApiReady = false;
      clearTimeout(outlineDomTimer);
      outlineDomTimer = null;
      outlineDomRoot = null;
      outlineMessageOrder = [];
      outlineOrderConversationId = '';
      outlineActiveId = '';
      outlineManualActiveUntil = 0;
      clearTimeout(outlineActiveTimer);
      outlineActiveTimer = null;
      if (outlineActiveFrame !== null) cancelAnimationFrame(outlineActiveFrame);
      outlineActiveFrame = null;
      outlineScrollHost?.removeEventListener('scroll', queueOutlineActiveUpdate);
      outlineScrollHost = null;
      outlineNextBefore = null;
      outlineLoadedPageCount = 0;
      outlineHasMore = false;
      outlinePageLoading = false;
      if (outlineTabButton) outlineTabButton.textContent = 'Outline';
      setBookmarkWindowTab('bookmarks');
      currentUrlKey = nextUrlKey;
      void refreshBookmarks(currentUrlKey);
    });
  }

  /**
   * Misc
   */

  function hideBookmarkButton() {
    pendingSelection = null;

    if (bookmarkButton) {
      bookmarkButton.style.display = 'none';
    }
  }

  function clearBrowserSelection() {
    window.getSelection()?.removeAllRanges();
  }

  function truncateUnicode(text, maxLength) {
    const characters = Array.from(normalizeText(text));

    return characters.length <= maxLength
      ? characters.join('')
      : `${characters.slice(0, Math.max(0, maxLength - 1)).join('')}…`;
  }

  function formatDate(timestamp) {
    if (!timestamp) {
      return '';
    }

    return new Intl.DateTimeFormat(undefined, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(timestamp);
  }

  function createFallbackId() {
    return [
      Date.now().toString(36),
      Math.random().toString(36).slice(2),
    ].join('-');
  }

  function showToast(message) {
    const oldToast = document.querySelector('#tm-bookmark-toast');
    oldToast?.remove();

    const toast = document.createElement('div');
    toast.id = 'tm-bookmark-toast';
    toast.textContent = message;

    document.documentElement.appendChild(toast);

    requestAnimationFrame(() => {
      toast.classList.add('tm-bookmark-toast-visible');
    });

    setTimeout(() => {
      toast.classList.remove('tm-bookmark-toast-visible');

      setTimeout(() => {
        toast.remove();
      }, 200);
    }, 1800);
  }

  /**
   * Styles
   */

  function injectStyles() {
    const style = document.createElement('style');
    style.id = 'tm-bookmark-styles';

    style.textContent = `
      #tm-bookmark-selection-button {
        all: initial;
        position: fixed;
        z-index: 2147483647;
        display: none;
        box-sizing: border-box;
        align-items: stretch;
        overflow: hidden;
        border: 1px solid rgba(255, 255, 255, 0.16);
        border-radius: 8px;
        background: rgba(25, 25, 28, 0.96);
        box-shadow:
          0 8px 28px rgba(0, 0, 0, 0.28),
          0 2px 8px rgba(0, 0, 0, 0.2);
        user-select: none;
        backdrop-filter: blur(12px);
      }

      #tm-bookmark-selection-button > button {
        all: initial;
        box-sizing: border-box;
        padding: 8px 11px;
        color: #fff;
        font: 500 13px/1.2
          system-ui,
          -apple-system,
          BlinkMacSystemFont,
          "Segoe UI",
          sans-serif;
        cursor: pointer;
        user-select: none;
      }

      #tm-bookmark-selection-button > button + button {
        border-left: 1px solid rgba(255, 255, 255, 0.16);
      }

      #tm-bookmark-selection-button > button:hover {
        background: rgba(62, 62, 68, 0.98);
      }

      #tm-bookmark-selection-button > button:active {
        transform: translateY(1px);
      }

      #tm-bookmark-window {
        all: initial;
        position: fixed;
        z-index: 2147483646;
        top: 12px;
        left: calc(var(--sidebar-width, 340px) * 0.2);
        display: flex;
        width: min(var(--sidebar-width, 340px), calc(100vw - 36px));
        max-height: min(580px, calc(100vh - 120px));
        flex-direction: column;
        overflow: hidden;
        border: 1px solid rgba(127, 127, 127, 0.25);
        border-radius: 12px;
        background: rgba(248, 248, 250, 0.96);
        color: #1d1d1f;
        box-shadow:
          0 18px 55px rgba(0, 0, 0, 0.18),
          0 4px 14px rgba(0, 0, 0, 0.1);
        font-family:
          system-ui,
          -apple-system,
          BlinkMacSystemFont,
          "Segoe UI",
          sans-serif;
        backdrop-filter: blur(18px);
      }

      #tm-bookmark-window[data-collapsed="true"] {
        width: auto;
      }

      #tm-bookmark-window[data-collapsed="true"]
      .tm-bookmark-body {
        display: none;
      }

      .tm-bookmark-header {
        display: flex;
        min-height: 42px;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        box-sizing: border-box;
        padding: 8px 9px 8px 13px;
        border-bottom: 1px solid rgba(127, 127, 127, 0.18);
        cursor: move;
        user-select: none;
      }

      #tm-bookmark-window[data-collapsed="true"]
      .tm-bookmark-header {
        border-bottom: 0;
      }

      .tm-bookmark-tabs {
        display: flex;
        min-width: 0;
        align-items: center;
        gap: 3px;
      }

      .tm-bookmark-tab {
        all: unset;
        overflow: hidden;
        padding: 5px 8px;
        border-radius: 7px;
        color: rgba(60, 60, 67, 0.62);
        font-size: 13px;
        font-weight: 600;
        line-height: 1.2;
        text-overflow: ellipsis;
        white-space: nowrap;
        cursor: pointer;
      }

      .tm-bookmark-tab:hover {
        background: rgba(127, 127, 127, 0.1);
      }

      .tm-bookmark-tab.tm-bookmark-tab-active {
        background: rgba(37, 99, 235, 0.12);
        color: rgb(37, 99, 235);
      }

      .tm-bookmark-controls {
        display: flex;
        align-items: center;
        gap: 4px;
      }

      .tm-bookmark-icon-button {
        all: unset;
        display: grid;
        width: 27px;
        height: 27px;
        place-items: center;
        border-radius: 7px;
        color: inherit;
        font-size: 18px;
        line-height: 1;
        cursor: pointer;
      }

      .tm-bookmark-icon-button:hover {
        background: rgba(127, 127, 127, 0.14);
      }

      .tm-bookmark-body {
        min-height: 0;
        overflow: auto;
        overscroll-behavior: contain;
      }

      .tm-bookmark-panel[hidden] {
        display: none;
      }

      .tm-bookmark-list,
      .tm-outline-list {
        display: flex;
        flex-direction: column;
        padding: 6px;
      }

      .tm-bookmark-empty {
        padding: 28px 18px;
        color: rgba(60, 60, 67, 0.6);
        font-size: 13px;
        text-align: center;
      }

      .tm-bookmark-item {
        display: flex;
        align-items: stretch;
        gap: 4px;
        border-radius: 8px;
      }

      .tm-bookmark-item:hover {
        background: rgba(127, 127, 127, 0.1);
      }

      .tm-outline-item {
        all: unset;
        display: block;
        box-sizing: border-box;
        padding: 9px;
        border-radius: 8px;
        cursor: pointer;
      }

      .tm-outline-item:hover {
        background: rgba(127, 127, 127, 0.1);
      }

      .tm-outline-item.tm-outline-item-active {
        background: rgba(37, 99, 235, 0.13);
        box-shadow: inset 3px 0 0 rgb(37, 99, 235);
        color: rgb(29, 78, 216);
      }

      .tm-outline-item:focus-visible {
        outline: 2px solid rgb(37, 99, 235);
        outline-offset: -2px;
      }

      .tm-outline-item-text {
        display: -webkit-box;
        overflow: hidden;
        color: inherit;
        font-size: 13px;
        font-weight: 500;
        line-height: 1.42;
        overflow-wrap: anywhere;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 3;
      }

      .tm-outline-item-meta {
        margin-top: 4px;
        color: rgba(60, 60, 67, 0.55);
        font-size: 10px;
        line-height: 1.2;
      }

      .tm-outline-load-more-sentinel {
        height: 1px;
        pointer-events: none;
      }

      .tm-outline-load-more-sentinel[hidden] {
        display: none;
      }

      .tm-bookmark-jump {
        all: unset;
        display: block;
        min-width: 0;
        flex: 1;
        box-sizing: border-box;
        padding: 9px 8px 9px 9px;
        cursor: pointer;
      }

      .tm-bookmark-item-text {
        display: -webkit-box;
        overflow: hidden;
        color: inherit;
        font-size: 13px;
        font-weight: 500;
        line-height: 1.42;
        overflow-wrap: anywhere;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 3;
      }

      .tm-bookmark-item-meta {
        margin-top: 4px;
        color: rgba(60, 60, 67, 0.55);
        font-size: 10px;
        line-height: 1.2;
      }

      .tm-bookmark-reply-jump,
      .tm-bookmark-delete {
        all: unset;
        align-self: center;
        display: grid;
        width: 28px;
        height: 28px;
        flex: 0 0 auto;
        place-items: center;
        margin-right: 4px;
        border-radius: 7px;
        color: rgba(60, 60, 67, 0.55);
        font-size: 18px;
        line-height: 1;
        cursor: pointer;
      }

      .tm-bookmark-reply-jump {
        margin-right: 0;
        color: rgba(37, 99, 235, 0.72);
        font-size: 17px;
      }

      .tm-bookmark-reply-jump:hover {
        background: rgba(37, 99, 235, 0.12);
        color: rgb(37, 99, 235);
      }

      .tm-bookmark-delete:hover {
        background: rgba(220, 38, 38, 0.12);
        color: rgb(190, 25, 25);
      }

      #tm-bookmark-toast {
        all: initial;
        position: fixed;
        z-index: 2147483647;
        left: 50%;
        top: 26px;
        box-sizing: border-box;
        max-width: min(420px, calc(100vw - 32px));
        padding: 9px 14px;
        transform: translate(-50%, 12px);
        border-radius: 9px;
        background: rgba(25, 25, 28, 0.94);
        color: #fff;
        opacity: 0;
        box-shadow: 0 10px 35px rgba(0, 0, 0, 0.25);
        font: 500 13px/1.4
          system-ui,
          -apple-system,
          BlinkMacSystemFont,
          "Segoe UI",
          sans-serif;
        pointer-events: none;
        transition:
          opacity 160ms ease,
          transform 160ms ease;
        backdrop-filter: blur(12px);
      }

      #tm-bookmark-toast.tm-bookmark-toast-visible {
        opacity: 1;
        transform: translate(-50%, 0);
      }

      #tm-bookmark-window.tm-bookmark-window-flash {
        animation: tm-bookmark-window-flash 500ms ease;
      }

      ::highlight(tm-bookmark-highlight) {
        background: rgba(255, 210, 40, 0.65);
        color: inherit;
      }

      ::highlight(tm-bookmark-persistent) {
        background: rgba(250, 204, 21, 0.25);
        color: inherit;
        text-decoration: underline rgba(234, 179, 8, 0.7) 1px;
        text-underline-offset: 2px;
      }

      ::highlight(tm-reply-persistent) {
        background: rgba(96, 165, 250, 0.22);
        color: inherit;
        text-decoration: underline rgba(59, 130, 246, 0.7) 1px;
        text-underline-offset: 2px;
      }

      @keyframes tm-bookmark-window-flash {
        0% {
          box-shadow:
            0 0 0 0 rgba(65, 120, 255, 0.45),
            0 18px 55px rgba(0, 0, 0, 0.18);
        }

        100% {
          box-shadow:
            0 0 0 12px rgba(65, 120, 255, 0),
            0 18px 55px rgba(0, 0, 0, 0.18);
        }
      }

      #tm-cloud-menu {
        all: initial;
        position: fixed;
        z-index: 2147483647;
        display: flex;
        min-width: 168px;
        flex-direction: column;
        box-sizing: border-box;
        padding: 5px;
        border: 1px solid rgba(127, 127, 127, 0.3);
        border-radius: 10px;
        background: rgba(248, 248, 250, 0.97);
        box-shadow: 0 12px 38px rgba(0, 0, 0, 0.24);
        font-family:
          system-ui,
          -apple-system,
          BlinkMacSystemFont,
          "Segoe UI",
          sans-serif;
        backdrop-filter: blur(14px);
      }

      #tm-cloud-menu > button {
        all: unset;
        box-sizing: border-box;
        padding: 7px 10px;
        border-radius: 7px;
        color: #1d1d1f;
        font-size: 12px;
        font-weight: 500;
        line-height: 1.3;
        text-align: left;
        cursor: pointer;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      #tm-cloud-menu > button:hover {
        background: rgba(37, 99, 235, 0.12);
        color: rgb(37, 99, 235);
      }

      @media (prefers-color-scheme: dark) {
        #tm-bookmark-window {
          border-color: rgba(255, 255, 255, 0.14);
          background: rgba(31, 31, 34, 0.94);
          color: rgba(255, 255, 255, 0.92);
        }

        .tm-bookmark-header {
          border-bottom-color: rgba(255, 255, 255, 0.1);
        }

        .tm-bookmark-empty,
        .tm-bookmark-item-meta,
        .tm-outline-item-meta,
        .tm-bookmark-delete {
          color: rgba(235, 235, 245, 0.55);
        }

        .tm-bookmark-item:hover,
        .tm-outline-item:hover,
        .tm-bookmark-tab:hover,
        .tm-bookmark-icon-button:hover {
          background: rgba(255, 255, 255, 0.08);
        }

        .tm-outline-item.tm-outline-item-active {
          background: rgba(96, 165, 250, 0.2);
          box-shadow: inset 3px 0 0 rgb(96, 165, 250);
          color: rgb(147, 197, 253);
        }

        .tm-bookmark-tab {
          color: rgba(235, 235, 245, 0.6);
        }

        .tm-bookmark-tab.tm-bookmark-tab-active {
          background: rgba(96, 165, 250, 0.16);
          color: rgb(147, 197, 253);
        }

        .tm-bookmark-delete:hover {
          background: rgba(255, 70, 70, 0.15);
          color: rgb(255, 115, 115);
        }

        #tm-cloud-menu {
          border-color: rgba(255, 255, 255, 0.16);
          background: rgba(31, 31, 34, 0.97);
        }

        #tm-cloud-menu > button {
          color: rgba(255, 255, 255, 0.92);
        }

        #tm-cloud-menu > button:hover {
          background: rgba(79, 140, 255, 0.22);
          color: rgb(140, 175, 255);
        }
      }
    `;

    document.documentElement.appendChild(style);
  }
})();
