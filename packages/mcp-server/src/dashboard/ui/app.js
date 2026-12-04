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
    var drag = null;
    edge.addEventListener("pointerdown", function (e) {
      e.preventDefault();
      edge.setPointerCapture(e.pointerId);
      drag = { x: e.clientX, w: side.getBoundingClientRect().width };
    });
    edge.addEventListener("pointermove", function (e) {
      if (!drag) return;
      var w = Math.min(MAX, Math.max(MIN, Math.round(drag.w + e.clientX - drag.x)));
      root.style.setProperty("--side-w", w + "px");
    });
    var end = function () {
      if (!drag) return;
      drag = null;
      store.set("hades.sideW", String(Math.round(side.getBoundingClientRect().width)));
    };
    edge.addEventListener("pointerup", end);
    edge.addEventListener("pointercancel", end);
  }

  var pet = document.getElementById("pet-toggle");
  if (pet) {
    pet.checked = store.get("hades.hiroHidden") === "1";
    pet.addEventListener("change", function () { store.set("hades.hiroHidden", pet.checked ? "1" : "0"); });
  }
})();
