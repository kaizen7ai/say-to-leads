// Which browser this runs in, by feature – the same extension folder loads in Chrome and Firefox.
// Firefox (MV3) supports chrome.* with promises, so the code uses chrome.* everywhere; only the
// APIs one browser lacks are checked here.

// runtime.getBrowserInfo exists only in Firefox (Chrome 148+ also has a `browser` namespace).
export const IS_FIREFOX = typeof globalThis.browser?.runtime?.getBrowserInfo === 'function';

// chrome.debugger (CDP: trusted input, pierced DOM, screenshots of any tab) is Chrome-only.
export const HAS_DEBUGGER = !!globalThis.chrome?.debugger;

// Firefox-only: captures a given tab (not just the focused window's visible one).
export const captureTabApi = typeof globalThis.browser?.tabs?.captureTab === 'function' ? globalThis.browser.tabs : null;

// Host access to every site: needed to inject the content script, capture the tab, and reach the
// bridge/relay. Chrome grants it at install; Firefox MV3 may leave it for the user to grant.
export const ALL_SITES = { origins: ['<all_urls>'] };
export const hasSiteAccess = () => chrome.permissions.contains(ALL_SITES).catch(() => true);
