(() => {
  "use strict";

  const API_URL = "https://production.rhythia.com/api/getBeatmaps";
  const BUTTON_SELECTOR = "[data-brd-download-button]";
  const SHOW_EXPLICIT_SETTING = "maps_show_explicit";
  const RETRY_DELAYS_MS = [1000, 5000, 15000];
  const MAP_CARD_SELECTOR = [
    'a[href^="/maps/"]',
    'a[href^="https://www.rhythia.com/maps/"]',
    'a[href^="https://rhythia.com/maps/"]'
  ].join(",");

  const state = {
    abortController: null,
    cache: new Map(),
    failedLoads: 0,
    mapsById: new Map(),
    mapsKey: null,
    requestedKey: null,
    retryTimer: null
  };

  // Cleanup removes only buttons this script created, never page-owned elements.
  const ownedButtons = new WeakSet();

  const downloadIcon = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
      aria-hidden="true">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
      <polyline points="7 10 12 15 17 10"></polyline>
      <line x1="12" x2="12" y1="15" y2="3"></line>
    </svg>
  `;

  function isMapsListing() {
    return window.location.pathname === "/maps";
  }

  function showsExplicit() {
    try {
      return localStorage.getItem(SHOW_EXPLICIT_SETTING) !== "false";
    } catch {
      return true; // Chrome throws here when the user blocks the site's storage.
    }
  }

  function listingKey() {
    return `${window.location.pathname}${window.location.search} ${showsExplicit()}`;
  }

  function numberParam(params, name, fallback) {
    const value = params.get(name);
    if (value === null || value.trim() === "") return fallback;

    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  function stringParam(params, name, fallback) {
    const value = params.get(name);
    return value === null ? fallback : value;
  }

  function buildPayload() {
    const params = new URLSearchParams(window.location.search);
    const payload = {
      session: "",
      page: numberParam(params, "page", 1),
      textFilter: stringParam(params, "filter", ""),
      authorFilter: stringParam(params, "author", ""),
      tagsFilter: stringParam(params, "tags", ""),
      minStars: numberParam(params, "minStars", 0),
      maxStars: numberParam(params, "maxStars", 20),
      status: stringParam(params, "status", "RANKED"),
      sort: stringParam(params, "sort", "newest"),
      sortDirection: stringParam(params, "sortDirection", "desc"),
      showExplicit: showsExplicit()
    };

    for (const name of ["minLength", "maxLength", "creator"]) {
      if (params.has(name)) {
        payload[name] = numberParam(params, name, undefined);
      }
    }

    return payload;
  }

  function getMapIdFromHref(href) {
    try {
      const url = new URL(href, window.location.origin);
      const match = url.pathname.match(/^\/maps\/(\d+)$/);
      return match ? Number(match[1]) : null;
    } catch {
      return null;
    }
  }

  function createDownloadButton(map) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "brd-download-button";
    button.dataset.brdDownloadButton = "true";
    ownedButtons.add(button);
    button.innerHTML = downloadIcon;
    updateButton(button, map);

    button.addEventListener(
      "click",
      (event) => {
        // The whole card is already a link, so the button must stop that card navigation.
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();

        const downloadUrl = button.dataset.brdDownloadUrl;
        if (!downloadUrl) return;

        window.open(downloadUrl, "_blank", "noopener,noreferrer");
      },
      true
    );

    return button;
  }

  function updateButton(button, map) {
    button.setAttribute("aria-label", "Download");
    button.dataset.brdDownloadUrl = map.beatmapFile || "";
    button.toggleAttribute("data-brd-unavailable", !map.beatmapFile);
  }

  function ownedButtonIn(card) {
    for (const button of card.querySelectorAll(BUTTON_SELECTOR)) {
      if (ownedButtons.has(button)) return button;
    }
    return null;
  }

  function removeOwnedButtons(keep) {
    for (const button of document.querySelectorAll(BUTTON_SELECTOR)) {
      if (ownedButtons.has(button) && !keep?.has(button)) button.remove();
    }
  }

  function decorateCards() {
    if (!isMapsListing() || state.mapsKey !== listingKey()) return;

    const keptButtons = new WeakSet();
    for (const card of document.querySelectorAll(MAP_CARD_SELECTOR)) {
      const mapId = getMapIdFromHref(card.getAttribute("href"));
      const map = mapId === null ? null : state.mapsById.get(mapId);
      if (!map) continue;

      const existing = ownedButtonIn(card);
      if (existing) {
        updateButton(existing, map);
        keptButtons.add(existing);
        continue;
      }

      const button = createDownloadButton(map);
      card.append(button);
      keptButtons.add(button);
    }

    removeOwnedButtons(keptButtons);
  }

  async function loadMapsForCurrentRoute() {
    const key = listingKey();
    if (state.requestedKey !== key) state.failedLoads = 0;
    state.requestedKey = key;
    window.clearTimeout(state.retryTimer);

    if (state.abortController) {
      state.abortController.abort();
      state.abortController = null;
    }

    if (!isMapsListing()) {
      state.mapsById = new Map();
      state.mapsKey = null;
      removeOwnedButtons();
      return;
    }

    if (state.cache.has(key)) {
      state.mapsById = state.cache.get(key);
      state.mapsKey = key;
      decorateCards();
      return;
    }

    const controller = new AbortController();
    state.abortController = controller;
    state.mapsById = new Map();
    state.mapsKey = null;
    removeOwnedButtons();

    try {
      const response = await fetch(API_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: JSON.stringify(buildPayload()),
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(`Rhythia API returned ${response.status}`);
      }

      const data = await response.json();
      if (data.error) {
        throw new Error(data.error);
      }

      if (
        controller.signal.aborted ||
        state.abortController !== controller ||
        listingKey() !== key
      ) {
        return;
      }

      const mapsById = new Map();
      for (const map of data.beatmaps || []) {
        if (typeof map.id === "number") mapsById.set(map.id, map);
      }

      state.cache.set(key, mapsById);
      state.mapsById = mapsById;
      state.mapsKey = key;
      decorateCards();
    } catch (error) {
      if (error.name !== "AbortError") {
        console.warn("[Better Rhythia Downloader] Could not load map downloads.", error);
        if (state.abortController === controller) retryLater();
      }
    } finally {
      if (state.abortController === controller) {
        state.abortController = null;
      }
    }
  }

  function retryLater() {
    if (state.failedLoads === RETRY_DELAYS_MS.length) return;

    state.retryTimer = window.setTimeout(
      loadMapsForCurrentRoute,
      RETRY_DELAYS_MS[state.failedLoads]
    );
    state.failedLoads += 1;
  }

  // The site changes pages and filters without loading a new document, and its own history calls
  // cannot be hooked from here: a content script has its own copy of the page's JavaScript objects.
  // https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts#isolated_world
  function handlePageChange() {
    if (state.requestedKey === listingKey()) {
      decorateCards();
    } else {
      loadMapsForCurrentRoute();
    }
  }

  function start() {
    const observer = new MutationObserver(handlePageChange);
    // Route changes can reuse card elements and rewrite their href without replacing nodes.
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["href"],
      childList: true,
      subtree: true
    });
    window.addEventListener("popstate", handlePageChange);

    loadMapsForCurrentRoute();
  }

  start();
})();
