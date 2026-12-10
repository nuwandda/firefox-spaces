"use strict";

// Injected on demand into the current page to show the switcher as a centred,
// Spotlight-style panel. The panel itself is an extension page in an iframe,
// kept inside a closed shadow root so the page's styles and scripts cannot
// reach it.
(() => {
  if (window.__spacesOverlay) return;
  window.__spacesOverlay = true;

  let host = null;
  const close = () => {
    host?.remove();
    host = null;
  };

  browser.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "spaces-overlay-close") {
      close();
      return;
    }
    if (msg?.type !== "spaces-overlay-toggle") return;
    if (host) {
      close();
      return Promise.resolve({ open: false });
    }
    host = document.createElement("div");
    host.dataset.spacesOverlay = "";
    host.style.cssText = "all: initial; position: fixed; inset: 0; z-index: 2147483647;";
    const frame = document.createElement("iframe");
    frame.src = msg.url;
    frame.style.cssText =
      "position: fixed; inset: 0; width: 100%; height: 100%; border: 0; background: transparent; color-scheme: light dark;";
    frame.addEventListener("load", () => frame.focus());
    host.attachShadow({ mode: "closed" }).append(frame);
    document.documentElement.append(host);
    return Promise.resolve({ open: true });
  });

  // Never leave a stale panel behind in a tab that went out of view.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) close();
  });
})();
