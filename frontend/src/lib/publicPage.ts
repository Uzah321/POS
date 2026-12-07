/**
 * Pages for the shop's customers, opened on their own phones — the "Scan to
 * rate us" page (/rate). Not a till: no offline copy of the app (the service
 * worker would download all of Core onto their phone), no fullscreen or
 * screen-rotation lock, and no offer to install Core. index.html keeps their
 * phone's own page width for them too.
 */
export const PUBLIC_PAGE = typeof window !== 'undefined' && /^\/rate(\/|$)/.test(window.location.pathname);
