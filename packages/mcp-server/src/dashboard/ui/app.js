// Shared page behavior for the Hades dashboard: sidebar resize and Hiro show/hide.
// Both choices are remembered in this browser profile only.
(function () {
  "use strict";
  var store = {
    get: function (k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* storage unavailable */ } }
  };
  var root = document.documentElement;
  var MIN = 200, MAX = 440;
  var saved = parseInt(store.get("hades.sideW") || "", 10);
  if (saved >= MIN && saved <= MAX) root.style.setProperty("--side-w", saved + "px");

  var edge = document.querySelector('[role="separator"][aria-label="Resize sidebar"]');
  var side = document.querySelector("nav.side");
  if (edge && side) {
    var applyW = function (w) {
      w = Math.min(MAX, Math.max(MIN, Math.round(w)));
      root.style.setProperty("--side-w", w + "px");
      edge.setAttribute("aria-valuemin", String(MIN));
      edge.setAttribute("aria-valuemax", String(MAX));
      edge.setAttribute("aria-valuenow", String(w));
      return w;
    };
    edge.setAttribute("tabindex", "0");
    applyW(side.getBoundingClientRect().width || saved || 260);
    var drag = null;
    edge.addEventListener("pointerdown", function (e) {
      e.preventDefault();
      edge.setPointerCapture(e.pointerId);
      drag = { x: e.clientX, w: side.getBoundingClientRect().width };
    });
    edge.addEventListener("pointermove", function (e) {
      if (!drag) return;
      applyW(drag.w + e.clientX - drag.x);
    });
    var end = function () {
      if (!drag) return;
      drag = null;
      store.set("hades.sideW", String(Math.round(side.getBoundingClientRect().width)));
    };
    edge.addEventListener("pointerup", end);
    edge.addEventListener("pointercancel", end);
    edge.addEventListener("keydown", function (e) {
      var w = side.getBoundingClientRect().width;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        w = applyW(w - 10);
        store.set("hades.sideW", String(w));
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        w = applyW(w + 10);
        store.set("hades.sideW", String(w));
      }
    });
  }

  // Prefetch the next page on hover/focus so tab switches feel instant.
  // Same-origin .html pages only; each URL is prefetched once per session.
  var prefetched = {};
  function prefetch(href) {
    if (!href || prefetched[href]) return;
    if (!/^[a-z]+\.html(\?repo=[0-9a-f]{16})?$/.test(href)) return;
    prefetched[href] = 1;
    var link = document.createElement("link");
    link.rel = "prefetch";
    link.href = href;
    document.head.appendChild(link);
  }
  function prefetchFromEvent(e) {
    var t = e.target;
    var a = t && t.closest ? t.closest("nav.side a[href]") : null;
    if (a) prefetch(a.getAttribute("href"));
  }
  document.addEventListener("mouseover", prefetchFromEvent);
  document.addEventListener("focusin", prefetchFromEvent);

  var pet = document.getElementById("pet-toggle");  if (pet) {
    pet.checked = store.get("hades.hiroHidden") === "1";
    pet.addEventListener("change", function () { store.set("hades.hiroHidden", pet.checked ? "1" : "0"); });
  }
})();
