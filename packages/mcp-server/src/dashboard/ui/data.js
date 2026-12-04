// Page wiring for the Hades dashboard: loads data, fills data-h hooks with
// textContent, clones <template> cards, shows or hides state cards and
// listens to the live stream. Plain ES5-style IIFE like app.js: no modules,
// no eval, no innerHTML. Every value reaches the page through textContent or
// a checked setAttribute call.
(function () {
  "use strict";

  var SHOW_FIRST = 5;

  function $(root, sel) {
    return root.querySelector(sel);
  }

  function $all(root, sel) {
    return Array.prototype.slice.call(root.querySelectorAll(sel));
  }

  function esc(s) {
    return String(s);
  }

  // Set an element's text but keep an icon <img> inside it (pills).
  function setText(el, value) {
    var text = value === undefined || value === null ? "" : String(value);
    if (el.querySelector && el.querySelector("img")) {
      Array.prototype.slice.call(el.childNodes).forEach(function (n) {
        if (n.nodeType === 3) el.removeChild(n);
      });
      el.appendChild(document.createTextNode(text));
    } else {
      el.textContent = text;
    }
  }

  // Icons come only from this fixed folder, by a fixed name.
  function setIcon(el, name) {
    if (el && /^[a-z-]+$/.test(name)) el.setAttribute("src", "/assets/icons/dashboard/" + name + ".png");
  }

  function toolIcon(tool) {
    var map = {
      judge: "judgment", judgment_report: "judgment", submit_omens: "omen",
      ward: "warding", ward_report: "warding",
      resurrect: "summon", summon: "summon", resurrection_report: "underworld",
      rank_haunted: "haunted-file", ask_history: "history",
      archive_preview: "archive", archive_write: "archive", archive_remove: "archive",
      cerberus_preview: "cerberus", cerberus_post: "cerberus",
      hades_guide: "info", hades_dashboard: "dashboard",
    };
    return map[tool] || "session";
  }

  // Colour a row of decorative cells by counts: groups = [[count, colour], ...].
  function paintCells(container, groups, empty) {
    if (!container) return;
    var cells = Array.prototype.slice.call(container.children);
    var n = cells.length;
    var sum = groups.reduce(function (a, g) { return a + (g[0] || 0); }, 0);
    var i = 0;
    groups.forEach(function (g) {
      var c = g[0] || 0;
      var k = sum > n ? Math.max(c > 0 ? 1 : 0, Math.round((c * n) / sum)) : c;
      for (var j = 0; j < k && i < n; j++, i++) cells[i].style.background = g[1];
    });
    for (; i < n; i++) cells[i].style.background = empty || "#2E3036";
  }

  function paintRing(svg, done, total) {
    if (!svg) return;
    var lines = svg.querySelectorAll("line");
    var k = total > 0 ? Math.round((done / total) * lines.length) : 0;
    for (var i = 0; i < lines.length; i++) lines[i].setAttribute("stroke", i < k ? "#FF5C8A" : "#3A3C43");
  }

  function sectionOf(name) {
    return document.querySelector('[data-section="' + name + '"]');
  }

  // GET JSON with the session cookie. Throws on any non-2xx status.
  function get(path) {
    return fetch(path, { credentials: "same-origin" }).then(function (res) {
      if (!res.ok) throw new Error("request failed: " + res.status);
      return res.json();
    });
  }

  function isSafeHref(value) {
    if (typeof value !== "string" || value === "") return false;
    if (value.charAt(0) === "/") return true;
    if (value.indexOf("https://") === 0) return true;
    return /^[a-z]+\.html(\?repo=[0-9a-f]{16})?$/.test(value);
  }

  // Fill [data-h] texts and [data-link] hrefs inside root.
  function fill(root, values) {
    $all(root, "[data-h]").forEach(function (el) {
      var name = el.getAttribute("data-h");
      if (Object.prototype.hasOwnProperty.call(values, name)) {
        var value = values[name];
        setText(el, value === undefined || value === null ? "" : esc(value));
      }
    });
    $all(root, "[data-link]").forEach(function (el) {
      var name = el.getAttribute("data-link");
      if (Object.prototype.hasOwnProperty.call(values, name)) {
        var href = values[name];
        if (isSafeHref(href)) el.setAttribute("href", href);
      }
    });
  }

  function hide(el) {
    if (el) el.hidden = true;
  }

  function show(el) {
    if (el) el.hidden = false;
  }

  // Response cache: the last JSON body per page and repo, rendered at once on
  // load and then refreshed from the server. Bodies hold only data the Screens
  // already show (counts, titles, repo names); never the session token, which
  // travels only in the cookie, and no paths beyond what is displayed.
  function cacheKeyFor(page, repo) {
    var r = repo;
    if (r === undefined) {
      try { r = new URLSearchParams(window.location.search).get("repo") || ""; } catch (e) { r = ""; }
    }
    return "hades.cache.v1." + page + "." + (r || "none");
  }

  function cacheKey(repo) {
    return cacheKeyFor(state.page, repo);
  }

  function readCache(repo) {
    try {
      var raw = window.sessionStorage.getItem(cacheKey(repo));
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function writeCacheFor(page, data, repo) {
    try {
      var text = JSON.stringify(data);
      if (text.length > 200000) return;
      window.sessionStorage.setItem(cacheKeyFor(page, repo), text);
    } catch (e) {
      // Quota or private mode: caching is best-effort only.
    }
  }

  function writeCache(data, repo) {
    writeCacheFor(state.page, data, repo);
  }

  // Warm the destination tab's data on hover/focus. The HTML prefetch in
  // app.js makes the document cheap; this makes the first data paint cheap
  // too, so a first visit does not flash the loading card.
  var prefetchedPages = {};
  function prefetchPage(href) {
    if (!href || prefetchedPages[href]) return;
    var match = /^([a-z]+)\.html(?:\?repo=([0-9a-f]{16}))?$/.exec(href);
    if (!match) return;
    var page = match[1];
    var repo = match[2] || "";
    if (page === state.page && (!repo || repo === state.repoId)) return;
    if (page === "judgment" || page === "underworld" || page === "archive") {
      var id = repo || state.repoId;
      if (!id) {
        var sidebar = readSidebarCache();
        id = sidebar && sidebar.repoId ? sidebar.repoId : "";
      }
      if (!id) return;
      prefetchedPages[href] = 1;
      get("/api/repos/" + id + "/" + page).then(function (body) {
        writeCacheFor(page, body, id);
      }, function () { /* best effort */ });
      return;
    }
    prefetchedPages[href] = 1;
    if (page === "home") {
      Promise.all([get("/api/live"), get("/api/repos")]).then(function (parts) {
        writeCacheFor("home", { live: parts[0], home: parts[1] }, "");
      }, function () { /* best effort */ });
    } else if (page === "live") {
      get("/api/live").then(function (live) {
        writeCacheFor("live", live, "");
      }, function () { /* best effort */ });
    } else if (page === "cerberus") {
      Promise.all([get("/api/live"), get("/api/cerberus")]).then(function (parts) {
        writeCacheFor("cerberus", { live: parts[0], cerberus: parts[1] }, "");
      }, function () { /* best effort */ });
    }
  }

  function prefetchFromEvent(event) {
    var target = event.target;
    var link = target && target.closest ? target.closest("nav.side a[href]") : null;
    if (link) prefetchPage(link.getAttribute("href"));
  }
  document.addEventListener("mouseover", prefetchFromEvent);
  document.addEventListener("focusin", prefetchFromEvent);

  // Sidebar cache: the repo list and selected repo are shared by every screen,
  // so a new page can paint the same sidebar before its first frame instead of
  // filling it in after the navigation and shifting the nav icons.
  function readSidebarCache() {
    try {
      var raw = window.sessionStorage.getItem("hades.cache.v1.sidebar");
      var parsed = raw ? JSON.parse(raw) : null;
      return parsed && Array.isArray(parsed.repos) ? parsed : null;
    } catch (e) {
      return null;
    }
  }

  function writeSidebarCache() {
    try {
      var previous = readSidebarCache();
      var repoId = state.repoId || (previous && previous.repoId) || null;
      window.sessionStorage.setItem("hades.cache.v1.sidebar", JSON.stringify({ repos: state.repos, repoId: repoId }));
    } catch (e) {
      // Quota or private mode: caching is best-effort only.
    }
  }

  function restoreSidebar() {
    var cached = readSidebarCache();
    if (!cached) return false;
    state.repos = cached.repos;
    if (state.page !== "home" && state.page !== "phantom") {
      var wanted = null;
      try { wanted = new URLSearchParams(window.location.search).get("repo"); } catch (e) { wanted = null; }
      if (wanted) state.repoId = wanted;
      else if (cached.repoId && state.repos.some(function (r) { return r.id === cached.repoId; })) state.repoId = cached.repoId;
    }
    paintSidebar();
    return true;
  }

  // Skeleton first, then the data in place. No per-section fade: the page
  // transition already crossfades the main area, and fading every refresh
  // makes tab switches and live updates flash.
  function skelOn(section) {
    if (!section) return;
    show(section);
    section.classList.add("hades-skel");
  }

  function skelReady(section) {
    if (!section) return;
    section.classList.remove("hades-skel");
    section.classList.remove("hades-fadein");
  }

  function showData(section) {
    if (!section) return;
    show(section);
    skelReady(section);
  }

  // The napping card fades out instead of vanishing when a tool starts.
  function fadeOutNapping() {
    var nap = document.querySelector('[data-state="napping"]');
    if (!nap || nap.hidden || nap.classList.contains("nap-fading")) return;
    nap.classList.add("nap-fading");
    setTimeout(function () { hide(nap); nap.classList.remove("nap-fading"); }, 210);
  }

  // Real data only: the newest finished call from /api/live, hidden when idle
  // with no history yet. Refreshed on every render plus a 30 s ticker.
  function paintNapLast(live) {
    var el = document.querySelector('[data-h="nap-last"]');
    if (!el) return;
    var last = live && live.calls && live.calls[0];
    if (!last) { hide(el); return; }
    el.textContent = "Last: " + (last.tool || "tool") + " · " + ageOf(last.endedAt || last.startedAt);
    show(el);
  }

  // Clone a <template data-t> per item; show the first few, then a control
  // for the rest.
  function list(container, name, items, fillFn, moreControl) {
    if (!container) return;
    var template = container.querySelector('template[data-t="' + name + '"]');
    if (!template) return;
    $all(container, ":scope > :not(template)").forEach(function (child) {
      if (child !== moreControl) container.removeChild(child);
    });
    var shown = items.slice(0, SHOW_FIRST);
    var rest = items.slice(SHOW_FIRST);
    shown.forEach(function (item) {
      var node = template.content.cloneNode(true);
      fillFn(node, item);
      container.insertBefore(node, moreControl && moreControl.parentNode === container ? moreControl : null);
    });
    if (moreControl) {
      if (rest.length > 0) {
        moreControl.hidden = false;
        var label = moreControl.querySelector("[data-h]");
        if (label) label.textContent = "Show " + rest.length + " more";
        else moreControl.textContent = "Show " + rest.length + " more";
        moreControl.onclick = function () {
          rest.forEach(function (item) {
            var node = template.content.cloneNode(true);
            fillFn(node, item);
            container.insertBefore(node, moreControl.parentNode === container ? moreControl : null);
          });
          moreControl.hidden = true;
        };
      } else {
        moreControl.hidden = true;
      }
    }
  }

  // Long text: 3 clamped lines with a Read more toggle. Exactly one toggle
  // per element: any toggle from a previous render is removed first, so
  // re-renders (SSE updates, repo switches) never stack a second button.
  // Short text that needs no clamping leaves no button behind.
  function clamp(el) {
    if (!el) return;
    if (el._clampToggle && el._clampToggle.parentNode) el._clampToggle.parentNode.removeChild(el._clampToggle);
    el._clampToggle = undefined;
    el.style.display = "-webkit-box";
    el.style.setProperty("-webkit-line-clamp", "3");
    el.style.setProperty("-webkit-box-orient", "vertical");
    el.style.overflow = "hidden";
    el._clampToken = (el._clampToken || 0) + 1;
    var token = el._clampToken;
    requestAnimationFrame(function () {
      if (el._clampToken !== token) return;
      if (!el.parentNode || el._clampToggle) return;
      if (el.scrollHeight > el.clientHeight + 4) {
        var button = document.createElement("button");
        button.type = "button";
        button.textContent = "Read more";
        button.style.cssText = "padding:0;border:0;background:none;color:#38BDF8;cursor:pointer;font-size:13px";
        button.onclick = function () {
          var open = el.style.getPropertyValue("-webkit-line-clamp") === "none";
          el.style.setProperty("-webkit-line-clamp", open ? "3" : "none");
          button.textContent = open ? "Read more" : "Show less";
        };
        el._clampToggle = button;
        if (el.parentNode) el.parentNode.appendChild(button);
      }
    });
  }

  function ageOf(iso) {
    var then = Date.parse(iso);
    if (!isFinite(then)) return "…";
    var mins = Math.max(0, Math.floor((Date.now() - then) / 60000));
    if (mins < 1) return "just now";
    if (mins < 60) return mins + "m ago";
    var hours = Math.floor(mins / 60);
    if (hours < 24) return hours + "h ago";
    var days = Math.floor(hours / 24);
    if (days < 7) {
      var names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      return names[new Date(then).getDay()];
    }
    return new Date(then).toLocaleDateString();
  }

  function timeOf(iso) {
    var then = Date.parse(iso);
    if (!isFinite(then)) return "…";
    var d = new Date(then);
    function pad(n) {
      return (n < 10 ? "0" : "") + n;
    }
    return pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  function durOf(ms) {
    if (ms === undefined || ms === null) return "…";
    if (ms < 10000) return (Math.round(ms / 100) / 10).toFixed(1) + "s";
    var s = Math.round(ms / 1000);
    if (s < 60) return s + "s";
    return Math.floor(s / 60) + "m " + (s % 60) + "s";
  }

  // Labels for the running tool's steps, from the phase fields.
  function stepLabel(tool, step, fields) {
    fields = fields || {};
    if (tool === "judge") {
      if (step === "read-diff") return "Read the diff";
      if (step === "sort") return "Sorted " + (fields.files || 0) + " files";
      if (step === "context") return "Read haunted scores and Escaped souls";
      if (step === "history") return "Digging up history · " + (fields.index || 0) + " of " + (fields.total || 0) + " · " + (fields.file || "");
      if (step === "brief") return "Read page " + (fields.pageCount || 0) + " of the brief";
      if (step === "done") return fields.later ? "Hand the brief to Kiro" : "Hand the brief to Kiro";
      return step;
    }
    if (tool === "ward") {
      if (step === "snapshot") return "Copy the files to scan (" + (fields.files || 0) + " files)";
      if (step === "scanner") {
        var name = fields.scanner || "scanner";
        if (fields.bytes !== undefined) return name + " downloading";
        if (fields.status !== undefined) return name + " " + fields.status + (fields.findings !== undefined ? " · " + fields.findings + " findings" : "");
        return name + " running";
      }
      if (step === "store") return "Store the findings";
      return step;
    }
    if (tool === "resurrect") {
      if (step === "scan") return "Scan history (" + (fields.commitsScanned || 0) + " commits, " + (fields.candidates || 0) + " candidates)";
      if (step === "baseline") return "Run the tests as they are";
      if (step === "choose") return "Choose the fixes (" + (fields.confirmation || "rules") + ")";
      if (step === "summon") return "Summoning " + ((fields.index || 0) + 1) + "/" + (fields.total || 0) + ": " + (fields.sha || "") + (fields.label ? " · " + fields.label : "");
      if (step === "done") return "Done";
      return step;
    }
    if (step === "done") return "Done";
    return "Working";
  }

  function toolTitle(tool) {
    if (tool === "judge") return "Judgment";
    if (tool === "ward") return "Warding";
    if (tool === "resurrect") return "Summoning";
    if (tool === "submit_omens") return "Submit Omens";
    if (tool === "cerberus_preview") return "Cerberus preview";
    if (tool === "cerberus_post") return "Cerberus post";
    if (tool === "ask_history") return "Ask history";
    if (tool === "rank_haunted") return "Rank haunted";
    if (tool === "summon") return "Summon";
    if (tool === "resurrection_report") return "Resurrection report";
    if (tool === "judgment_report") return "Judgment report";
    if (tool === "ward_report") return "Ward report";
    if (tool === "archive_preview") return "Archive preview";
    if (tool === "archive_write") return "Archive write";
    if (tool === "archive_remove") return "Archive remove";
    if (tool === "hades_guide") return "Guide";
    if (tool === "hades_dashboard") return "Dashboard";
    return tool;
  }

  function countsText(counts) {
    var parts = [];
    Object.keys(counts || {}).forEach(function (key) {
      parts.push(key + " " + counts[key]);
    });
    return parts.join(" · ") || "…";
  }

  var RESULT_TOOLS = { judge: 1, submit_omens: 1, ward: 1, resurrect: 1, archive_write: 1, archive_remove: 1, cerberus_post: 1 };

  var state = {
    page: document.body.getAttribute("data-page") || "",
    repos: [],
    repoId: null,
    streamOk: true,
    reload: null,
  };

  function showOnly(names) {
    $all(document, "[data-state]").forEach(function (el) {
      hide(el);
    });
    names.forEach(function (name) {
      show(document.querySelector('[data-state="' + name + '"]'));
    });
  }

  function fail(error) {
    var errorCard = document.querySelector('[data-state="error"]');
    if (errorCard) {
      fill(errorCard, { "error-title": "Something went wrong.", "error-text": String((error && error.message) || error || "unknown error").slice(0, 300) });
      showOnly(["error", "lost"]);
      var lost = document.querySelector('[data-state="lost"]');
      if (lost) hide(lost);
      var onlyError = document.querySelector('[data-state="error"]');
      if (onlyError) show(onlyError);
    }
    if (!state.streamOk) show(document.querySelector('[data-state="lost"]'));
  }

  function pickRepo(live) {
    var params = new URLSearchParams(window.location.search);
    var wanted = params.get("repo");
    if (wanted && state.repos.some(function (r) { return r.id === wanted; })) return wanted;
    var running = live && live.running;
    if (running && running.repo && running.repo.id) return running.repo.id;
    var calls = (live && live.calls) || [];
    for (var i = 0; i < calls.length; i++) {
      if (calls[i].repo && calls[i].repo.id) return calls[i].repo.id;
    }
    if (state.repos.length > 0) return state.repos[0].id;
    return null;
  }

  var SELECTED = "#34D399";

  // The section label names the selected repo: "● dayjs · this repo".
  function paintRepoLabel() {
    var label = document.querySelector("[data-repo-label]");
    if (!label) return;
    var repo = null;
    for (var i = 0; i < state.repos.length; i++) if (state.repos[i].id === state.repoId) repo = state.repos[i];
    while (label.firstChild) label.removeChild(label.firstChild);
    if (!repo) {
      label.textContent = "This repo";
      label.style.display = "";
      return;
    }
    label.style.display = "flex";
    label.style.alignItems = "center";
    label.style.gap = "6px";
    var dot = document.createElement("span");
    dot.style.cssText = "width:7px;height:7px;border-radius:50%;background:" + SELECTED + ";flex:none";
    var name = document.createElement("span");
    name.textContent = repo.name;
    name.style.cssText = "font-family:'JetBrains Mono',monospace;font-size:12.5px;font-weight:600;color:#EDEDEF;text-transform:none;letter-spacing:0";
    var rest = document.createElement("span");
    rest.textContent = "· this repo";
    label.appendChild(dot);
    label.appendChild(name);
    label.appendChild(rest);
  }

  // Clicking a repo keeps you on the same kind of page.
  function repoPageFor() {
    return /^(live|judgment|underworld|archive)$/.test(state.page) ? state.page : "live";
  }

  function paintSidebar() {
    $all(document, '[data-section="sidebar-repos"]').forEach(function (section) {
      var template = section.querySelector('template[data-t="sidebar-repo"]');
      if (!template) return;
      $all(section, ':scope > a[data-link="sb-link"]').forEach(function (link) {
        section.removeChild(link);
      });
      var shown = state.repos.slice(0, 5);
      shown.forEach(function (repo) {
        var node = template.content.cloneNode(true);
        fill(node, {
          "sb-name": repo.name,
          "sb-state": repo.live ? "live" : repo.lastSeen ? ageOf(repo.lastSeen) : "…",
          "sb-link": repoPageFor() + ".html?repo=" + repo.id,
        });
        var link = node.querySelector("a");
        var dot = link ? link.querySelector("span") : null;
        var nameEl = node.querySelector('[data-h="sb-name"]');
        if (repo.id === state.repoId) {
          if (link) {
            link.style.background = SELECTED + "10";
            link.setAttribute("aria-current", "true");
          }
          if (dot) dot.style.boxShadow = "0 0 0 3px " + SELECTED + "33";
          if (nameEl) { nameEl.style.color = "#EDEDEF"; nameEl.style.fontWeight = "600"; }
        } else if (nameEl) {
          nameEl.style.color = "#9C9EA6";
        }
        section.appendChild(node);
      });
    });
    paintRepoLabel();
    // Keep the repo on the "This repo" links.
    if (state.repoId) {
      $all(document, 'nav a[href$=".html"], nav a[href*=".html?repo="]').forEach(function (link) {
        if (link.getAttribute("data-link") === "sb-link") return;
        var href = (link.getAttribute("href") || "").split("?")[0];
        if (/^(live|judgment|underworld|archive|cerberus|phantom)\.html$/.test(href)) {
          link.setAttribute("href", href + "?repo=" + state.repoId);
        }
      });
    }
    writeSidebarCache();
  }

  function renderLive(live) {
    fill(document, { "session-pill": "Session " + live.session.number + " · since " + timeOf(live.session.startedAt) });
    var awake = sectionOf("awake");
    var napping = document.querySelector('[data-state="napping"]');
    var running = sectionOf("running");
    var peeks = sectionOf("peeks");
    var current = live.running || (live.calls.length > 0 ? live.calls[0] : null);
    if (live.running) {
      show(awake);
      fadeOutNapping();
      fill(document, {
        "live-tool": live.running.tool,
        "live-repo": (live.running.repo && live.running.repo.name) || "…",
        "live-target": describeTarget(live.running),
        "live-elapsed": durOf(Date.now() - Date.parse(live.running.startedAt)) + " elapsed",
      });
    } else {
      hide(awake);
      show(napping);
      paintNapLast(live);
    }
    if (current) {
      showData(running);
      showData(peeks);
      var isRunning = !!live.running;
      var done = current.steps.filter(function (st) { return st.state === "done"; }).length;
      var total = isRunning ? current.steps.length + 1 : Math.max(1, current.steps.length);
      if (!isRunning) done = total;
      setIcon(document.querySelector('[data-icon="run-icon"]'), toolIcon(current.tool));
      var simple = current.steps.length === 0;
      fill(document, {
        "ring-label": simple ? (isRunning ? "working" : current.outcome === "ok" ? "done" : current.outcome || "done") : "steps",
        "run-title": toolTitle(current.tool) + (isRunning ? " in progress" : current.outcome === "ok" ? " finished" : current.outcome === "cancelled" ? " cancelled" : " failed"),
        "run-sub": describeRun(current),
        "run-progress": isRunning ? "step " + (done + 1) : current.outcome || "done",
        "ring-count": simple ? (isRunning ? "…" : current.outcome === "ok" ? "✓" : "✕") : done + "/" + total,
      });
      paintRing(document.querySelector("[data-ring]"), done, total);
      var stepsBox = document.querySelector('[data-list="steps"]');
      if (stepsBox) {
        var template = stepsBox.querySelector('template[data-t="step"]');
        $all(stepsBox, ":scope > :not(template)").forEach(function (child) { stepsBox.removeChild(child); });
        if (template) {
          var steps = current.steps.length > 0 ? current.steps : [{ step: "summary", state: isRunning ? "current" : "done", fields: {} }];
          steps.forEach(function (st) {
            var node = template.content.cloneNode(true);
            var stepDone = st.state === "done" || !isRunning;
            setIcon(node.querySelector('[data-icon="step-icon"]'), stepDone ? (current.outcome === "error" && st === steps[steps.length - 1] ? "error" : "success") : "loading");
            fill(node, {
              "step-name": st.step === "summary"
                ? (isRunning ? toolTitle(current.tool) + " running" : toolTitle(current.tool) + (countsText(current.counts) !== "…" ? " · " + countsText(current.counts) : " finished"))
                : stepLabel(current.tool, st.step, st.fields),
              "step-time": st.durationMs !== undefined ? durOf(st.durationMs) : stepDone ? "" : "…",
            });
            stepsBox.appendChild(node);
          });
        }
      }
      var peeksBox = document.querySelector('[data-list="peeks"]');
      if (peeksBox) {
        var peekTemplate = peeksBox.querySelector('template[data-t="peek"]');
        $all(peeksBox, ":scope > :not(template):not(p)").forEach(function (child) { peeksBox.removeChild(child); });
        if (peekTemplate) {
          var note = peeksBox.querySelector(":scope > p");
          current.peeks.slice(-5).reverse().forEach(function (p) {
            var node = peekTemplate.content.cloneNode(true);
            fill(node, { "peek-what": p.what, "peek-kind": p.kind, "peek-tag": p.tag || "" });
            if (!p.tag) hide(node.querySelector('[data-h="peek-tag"]'));
            peeksBox.insertBefore(node, note);
          });
        }
      }
    } else {
      hide(running);
      hide(peeks);
    }
    var finishedCalls = live.calls;
    var errors = finishedCalls.filter(function (c) { return c.outcome === "error"; }).length;
    fill(document, {
      "calls-sub": finishedCalls.length + " call" + (finishedCalls.length === 1 ? "" : "s") + (errors > 0 ? " · " + errors + " failed" : " · none failed"),
      "whispers-sub": live.whispers.length + " warning" + (live.whispers.length === 1 ? "" : "s") + " this session",
    });
    var callsBox = document.querySelector('[data-list="calls"]');
    if (callsBox) {
      var callTemplate = callsBox.querySelector('template[data-t="call"]');
      $all(callsBox, ":scope > :not(template)").forEach(function (child) { callsBox.removeChild(child); });
      if (callTemplate) {
        finishedCalls.forEach(function (call) {
          var node = callTemplate.content.cloneNode(true);
          setIcon(node.querySelector('[data-icon="call-icon"]'), call.outcome === "error" ? "error" : toolIcon(call.tool));
          fill(node, {
            "call-tool": toolTitle(call.tool) + (call.repo ? " · " + call.repo.name : ""),
            "call-meta": timeOf(call.startedAt) + " · " + (call.outcome === "ok" ? countsText(call.counts) : call.error || call.outcome || ""),
            "call-duration": durOf(call.durationMs),
          });
          callsBox.appendChild(node);
        });
      }
    }
    var whispersBox = document.querySelector('[data-list="whispers"]');
    if (whispersBox) {
      var whisperTemplate = whispersBox.querySelector('template[data-t="whisper"]');
      $all(whispersBox, ":scope > :not(template)").forEach(function (child) { whispersBox.removeChild(child); });
      if (whisperTemplate) {
        live.whispers.forEach(function (w) {
          var node = whisperTemplate.content.cloneNode(true);
          fill(node, {
            "whisper-text": w.text,
            "whisper-fix": "from " + w.tool + " · " + timeOf(w.at),
            "whisper-link": w.link || "live.html",
            "whisper-link-text": w.link ? "Open the related screen" : "",
          });
          if (!w.link) hide(node.querySelector('[data-link="whisper-link"]'));
          whispersBox.appendChild(node);
        });
      }
    }
  }

  function describeTarget(call) {
    var inputs = call.inputs || {};
    var sha = inputs.rev || inputs.to || inputs.from;
    if (!sha) {
      for (var i = 0; i < (call.peeks || []).length; i++) {
        if (call.peeks[i].kind === "commit") { sha = call.peeks[i].what; break; }
      }
    }
    if (inputs.pr !== undefined) return "PR #" + inputs.pr;
    if (inputs.target) return String(inputs.target).slice(0, 32) + (sha ? " " + String(sha).slice(0, 12) : "");
    if (sha) return String(sha).slice(0, 12);
    return "whole repo";
  }

  function describeRun(call) {
    var bits = [call.tool];
    if (call.repo) bits.push(call.repo.name);
    var counts = countsText(call.counts);
    if (counts !== "…") bits.push(counts);
    if (call.durationMs !== undefined) bits.push(durOf(call.durationMs));
    return bits.join(" · ");
  }

  function renderStatus(live) {
    if (live.running) {
      fill(document, {
        "status-title": "Hades is awake.",
        "status-text": "Kiro called " + live.running.tool + (live.running.repo ? " on " + live.running.repo.name : "") + ".",
      });
    } else {
      fill(document, {
        "status-title": "Hades is napping.",
        "status-text": "No tool is running. Ask Kiro to run a Judgment and we’ll rise.",
      });
    }
  }

  function renderHome(home) {
    fill(document, {
      "home-repos": home.totals.repos + " haunted repo" + (home.totals.repos === 1 ? "" : "s"),
      "home-judged": home.totals.lastJudgedAt ? "Last Judgment " + ageOf(home.totals.lastJudgedAt) : "No Judgments yet",
      "home-critical": home.totals.criticalOmens + " critical Omen" + (home.totals.criticalOmens === 1 ? " open" : "s open"),
    });
    var grid = document.querySelector('[data-list="repos"]');
    if (grid) {
      var template = grid.querySelector('template[data-t="repo-card"]');
      $all(grid, ":scope > :not(template)").forEach(function (child) { grid.removeChild(child); });
      if (template) {
        home.repos.forEach(function (repo) {
          var node = template.content.cloneNode(true);
          var mid = repo.escaped !== null && repo.escaped !== undefined ? ["Escaped souls", String(repo.escaped)]
            : repo.buried !== null && repo.buried !== undefined ? ["Buried", String(repo.buried)]
            : ["Summoning", "not yet"];
          fill(node, {
            "repo-name": repo.name,
            "repo-root": repo.root,
            "repo-state": repo.live ? "live now" : repo.lastSeen ? ageOf(repo.lastSeen) : "…",
            "repo-link": "live.html?repo=" + repo.id,
            "repo-critical": repo.criticalOmens === null || repo.criticalOmens === undefined ? "not yet" : String(repo.criticalOmens),
            "repo-crit-label": "Critical Omens",
            "repo-mid-label": mid[0],
            "repo-mid": mid[1],
            "repo-last-label": repo.findings === null || repo.findings === undefined ? "Warding" : "Warding findings",
            "repo-last": repo.findings === null || repo.findings === undefined ? "not yet" : String(repo.findings),
          });
          grid.appendChild(node);
        });
      }
    }
    var gallery = sectionOf("state-gallery");
    if (home.repos.length === 0) {
      showOnly(["empty-repos"]);
      if (gallery) {
        show(gallery);
        Array.prototype.slice.call(gallery.children).forEach(function (child) {
          var keep = child.getAttribute("data-state") === "empty-repos" || child.querySelector('[data-state="empty-repos"]');
          if (!keep) hide(child);
        });
      }
    } else if (gallery) {
      hide(gallery);
    }
  }

  var severityOrder = { critical: 0, warning: 1, nitpick: 2 };

  function renderJudgment(data) {
    if (!data.found) {
      showOnly(["empty-judgment"]);
      hide(sectionOf("judge-filters"));
      hide(sectionOf("judge-body"));
      fill(document, { "judge-meta": "", "judge-title": "Judgment & Omens", "judge-sub": "No verdict for this repo yet." });
      return;
    }
    showOnly([]);
    show(sectionOf("judge-filters"));
    showData(sectionOf("judge-body"));
    var prNumber = data.target.pr !== undefined ? data.target.pr : data.pr;
    var target = data.target.kind === "pr" && prNumber !== undefined ? "pull request #" + prNumber
      : data.target.kind + (data.target.sha ? " " + data.target.sha : "");
    fill(document, {
      "judge-meta": data.repo.name + " · " + target + " · judged " + timeOf(data.judgedAt),
      "judge-title": "Judgment has been passed",
      "judge-sub": data.omens.length + (data.omens.length === 1 ? " Omen" : " Omens") + " · critical " + data.counts.critical + " · warning " + data.counts.warning + " · nitpick " + data.counts.nitpick,
      "judge-summary": data.summary || "",
      "omen-total": String(data.omens.length),
      "filter-all": "All " + data.omens.length,
      "filter-critical": "Critical " + data.counts.critical,
      "filter-warning": "Warning " + data.counts.warning,
      "filter-nitpick": "Nitpick " + data.counts.nitpick,
      "tally-critical": String(data.counts.critical),
      "tally-warning": String(data.counts.warning),
      "tally-nitpick": String(data.counts.nitpick),
    });
    var summaryEl = document.querySelector('[data-h="judge-summary"]');
    if (summaryEl) summaryEl.hidden = !data.summary;
    if (data.summary) clamp(summaryEl);
    paintCells(document.querySelector('[data-section="summary"] [data-cells]'), [[data.counts.critical, "#F43F5E"], [data.counts.warning, "#FB923C"], [data.counts.nitpick, "#38BDF8"]]);
    var stale = document.querySelector('[data-state="stale"]');
    if (stale) stale.hidden = data.headMatches;
    var box = document.querySelector('[data-list="omens"]');
    var moreControl = document.querySelector('[data-action="more-omens"]');
    var active = "all";
    function visible() {
      return data.omens.filter(function (o) { return active === "all" || o.severity === active; });
    }
    function paint() {
      if (!box) return;
      var template = box.querySelector('template[data-t="omen"]');
      $all(box, ":scope > :not(template)").forEach(function (child) { if (child !== moreControl) box.removeChild(child); });
      if (!template) return;
      var items = visible().slice().sort(function (a, b) { return severityOrder[a.severity] - severityOrder[b.severity]; });
      var first = items.slice(0, SHOW_FIRST);
      var rest = items.slice(SHOW_FIRST);
      first.forEach(function (omen) {
        var node = template.content.cloneNode(true);
        var lines = omen.lines[0] === omen.lines[1] ? "L" + omen.lines[0] : "L" + omen.lines[0] + "–" + omen.lines[1];
        fill(node, {
          "omen-title": omen.title,
          "omen-path": omen.path + " · " + lines,
          "omen-severity": omen.severity,
          "omen-body": omen.body,
          "omen-echo": echoText(omen.echo),
          "omen-prompt": omen.agentPrompt,
          "omen-finding": omen.finding ? omen.finding.id + " " + omen.finding.scanner : "",
        });
        setIcon(node.querySelector("img"), omen.severity === "critical" ? "critical" : omen.severity === "warning" ? "warning" : "nitpick");
        paintSeverity(node, omen.severity);
        toggleFlag(node, "escaped", omen.escapedSoul);
        toggleFlag(node, "finding", !!omen.finding);
        toggleFlag(node, "prompt", true);
        clamp(node.querySelector('[data-h="omen-body"]'));
        if (moreControl && moreControl.parentNode === box) box.insertBefore(node, moreControl);
        else box.appendChild(node);
      });
      if (moreControl) {
        if (rest.length > 0) {
          moreControl.hidden = false;
          fill(moreControl, { "more-omens": "Show " + rest.length + " more" });
          moreControl.onclick = function (event) {
            if (event) event.preventDefault();
            rest.forEach(function (omen) {
              var node = template.content.cloneNode(true);
              var lines = omen.lines[0] === omen.lines[1] ? "L" + omen.lines[0] : "L" + omen.lines[0] + "–" + omen.lines[1];
              fill(node, {
                "omen-title": omen.title,
                "omen-path": omen.path + " · " + lines,
                "omen-severity": omen.severity,
                "omen-body": omen.body,
                "omen-echo": echoText(omen.echo),
                "omen-prompt": omen.agentPrompt,
                "omen-finding": omen.finding ? omen.finding.id + " " + omen.finding.scanner : "",
              });
              setIcon(node.querySelector("img"), omen.severity === "critical" ? "critical" : omen.severity === "warning" ? "warning" : "nitpick");
        paintSeverity(node, omen.severity);
        toggleFlag(node, "escaped", omen.escapedSoul);
              toggleFlag(node, "finding", !!omen.finding);
              toggleFlag(node, "prompt", true);
              clamp(node.querySelector('[data-h="omen-body"]'));
              if (moreControl && moreControl.parentNode === box) box.insertBefore(node, moreControl);
              else box.appendChild(node);
            });
            moreControl.hidden = true;
          };
        } else {
          moreControl.hidden = true;
        }
      }
    }
    $all(document, "[data-filter]").forEach(function (button) {
      button.onclick = function () {
        active = button.getAttribute("data-filter") || "all";
        paint();
      };
    });
    paint();
    var hauntedBox = document.querySelector('[data-list="haunted"]');
    var hauntedSection = document.querySelector('[data-section="haunted"]');
    if (hauntedBox) {
      if (data.haunted.length === 0) {
        if (hauntedSection) hide(hauntedSection);
      } else {
        if (hauntedSection) show(hauntedSection);
        var hauntedTemplate = hauntedBox.querySelector('template[data-t="haunted"]');
        $all(hauntedBox, ":scope > :not(template)").forEach(function (child) { hauntedBox.removeChild(child); });
        if (hauntedTemplate) {
          data.haunted.forEach(function (h) {
            var node = hauntedTemplate.content.cloneNode(true);
            fill(node, { "haunted-path": h.path, "haunted-score": String(h.score) });
            paintCells(node.querySelector("[data-cells]"), [[h.fixes, "#FF5C8A"], [h.reverts, "#FB923C"]], "#3A3C43");
            hauntedBox.appendChild(node);
          });
        }
      }
    }
  }

  function echoText(echo) {
    if (!echo || echo.confidence === "none") return "Echo · none";
    var quote = echo.quote ? "“" + echo.quote + "”" : "";
    var source = echo.source ? " (" + echo.source + ", " + echo.confidence + ")" : " (" + echo.confidence + ")";
    return ("Echo · " + quote + source).slice(0, 500);
  }

  var SEVERITY_COLOR = { critical: "#F43F5E", warning: "#FB923C", nitpick: "#38BDF8" };

  // Card border and tag in the severity's own icon colour.
  function paintSeverity(node, severity) {
    var c = SEVERITY_COLOR[severity] || "#9C9EA6";
    var card = node.querySelector("section");
    if (card) card.style.borderColor = c + "66";
    var tag = node.querySelector('[data-h="omen-severity"], [data-h="landed-severity"]');
    if (tag) {
      tag.style.color = c;
      tag.style.background = c + "1F";
    }
  }

  function toggleFlag(root, name, on) {
    var el = root.querySelector ? root.querySelector('[data-flag="' + name + '"]') : null;
    if (el) el.hidden = !on;
  }

  function renderUnderworld(data) {
    var summoning = data.summoning;
    var states = [];
    fill(document, { "uw-title": "The Underworld" });
    if (!summoning.found) {
      states.push("empty-underworld");
      hide(sectionOf("uw-body"));
      fill(document, { "uw-meta": "", "uw-sub": "No Summoning for this repo yet." });
    } else {
      showData(sectionOf("uw-body"));
      fill(document, {
        "uw-meta": "Summoning " + timeOf(summoning.at) + " · " + ageOf(summoning.at),
        "uw-sub": "We dug up " + summoning.summoned + " old bug" + (summoning.summoned === 1 ? "" : "s") + ". " + summoning.escaped + " walked right past your tests.",
        "uw-summoned": String(summoning.summoned),
        "uw-escaped": String(summoning.escaped),
        "uw-buried": String(summoning.buried),
        "uw-lost": String(summoning.lost),
      });
      paintCells(document.querySelector('[data-section="uw-body"] [data-cells]'), [[summoning.escaped, "#F43F5E"], [summoning.buried, "#34D399"], [summoning.lost, "#A78BFA"]]);
      var soulsBox = document.querySelector('[data-list="souls"]');
      if (soulsBox) {
        var template = soulsBox.querySelector('template[data-t="soul"]');
        $all(soulsBox, ":scope > :not(template):not(p)").forEach(function (child) { soulsBox.removeChild(child); });
        var note = soulsBox.querySelector(":scope > p");
        if (template) {
          summoning.souls.forEach(function (soul) {
            var node = template.content.cloneNode(true);
            fill(node, {
              "soul-subject": soul.subject,
              "soul-sha": soul.sha,
              "soul-files": soul.files.join(", "),
              "soul-test": soul.suggestedTest || "",
            });
            toggleFlag(node, "soul-test", !!soul.suggestedTest);
            soulsBox.insertBefore(node, note);
          });
        }
        if (note) {
          note.hidden = false;
          note.textContent = summoning.souls.length === 0
            ? "None escaped: your tests caught every bug we brought back."
            : "Suggested tests are shown, never added. Hades doesn’t touch your code. Kiro can, if you ask nicely.";
        }
      }
    }
    var warding = data.warding;
    showData(sectionOf("warding"));
    var wardBody = sectionOf("ward-body");
    if (!warding.found) {
      states.push("empty-warding");
      hide(sectionOf("warding"));
    } else {
      showData(wardBody);
      var scope = warding.scope === "repo" ? "Whole repo" : "Changed files of Judgment " + (warding.judgmentSha || "");
      var total = Object.keys(warding.counts).reduce(function (n, k) { return n + warding.counts[k]; }, 0);
      fill(document, {
        "ward-title": "Warding",
        "ward-meta": scope + " · " + timeOf(warding.at) + " · " + ageOf(warding.at),
        "ward-total": String(total),
        "ward-counts": total === 0 ? "No findings" : Object.keys(warding.counts).map(function (k) { return k + " " + warding.counts[k]; }).join(" · "),
      });
      var hi = 0, mid = 0, lo = 0;
      Object.keys(warding.counts).forEach(function (k) {
        var key = k.toLowerCase();
        if (key === "critical" || key === "high" || key === "error") hi += warding.counts[k];
        else if (key === "medium" || key === "warning" || key === "moderate") mid += warding.counts[k];
        else lo += warding.counts[k];
      });
      [["hi", hi], ["mid", mid], ["lo", lo]].forEach(function (pair) {
        var bar = document.querySelector('[data-bar="' + pair[0] + '"]');
        if (!bar) return;
        bar.style.flex = String(pair[1]);
        bar.hidden = pair[1] === 0;
      });
      list(document.querySelector('[data-list="scanners"]'), "scanner", warding.scanners, function (node, sc) {
        fill(node, { "scanner-name": sc.scanner, "scanner-status": sc.status + (sc.durationMs !== undefined ? " · " + durOf(sc.durationMs) : "") });
      });
      // One card per distinct finding (same scanner and text), listing every place it occurs.
      var groups = [];
      var byKey = {};
      warding.findings.forEach(function (f) {
        var key = f.scanner + "\u0000" + f.title;
        var where = f.path ? f.path + (f.line !== undefined ? ":" + f.line : "") : f.package ? f.package + " " + (f.version || "") + (f.fixedIn ? " → " + f.fixedIn : "") : "";
        if (!byKey[key]) {
          byKey[key] = { title: f.title, scanner: f.scanner, severity: f.severity, ids: [], places: [] };
          groups.push(byKey[key]);
        }
        byKey[key].ids.push(f.id);
        if (where) byKey[key].places.push(where);
      });
      list(document.querySelector('[data-list="findings"]'), "finding", groups, function (node, g) {
        var places = g.places.slice(0, 6).join(", ") + (g.places.length > 6 ? " and " + (g.places.length - 6) + " more" : "");
        fill(node, {
          "finding-title": g.title,
          "finding-id": g.ids.length > 1 ? "×" + g.ids.length : g.ids[0],
          "finding-meta": [g.scanner, g.severity, places].filter(function (x) { return x; }).join(" · "),
        });
      }, document.querySelector('[data-action="more-findings"]'));
    }
    showOnly(states);
  }

  function renderArchive(data) {
    if (!data.found) {
      showOnly(["empty-archive"]);
      hide(sectionOf("archive-body"));
      hide(sectionOf("archive-read"));
      fill(document, { "archive-meta": "" });
      return;
    }
    showOnly([]);
    showData(sectionOf("archive-body"));
    showData(sectionOf("archive-read"));
    var facts = Object.keys(data.entries).reduce(function (n, k) { return n + data.entries[k]; }, 0);
    var values = {
      "archive-meta": data.path,
      "archive-facts": String(facts),
      "archive-path": data.path,
      "archive-size": data.bytes > 1024 ? (data.bytes / 1024).toFixed(1) + " KB" : data.bytes + " B",
      "archive-badge": data.matchesRecord ? "matches record" : "changed since record",
      "archive-built": (data.builtAt ? data.builtAt : "…") + (data.head ? " · HEAD " + data.head : ""),
      "archive-written": data.builtAt ? "built " + data.builtAt : "",
      "archive-head": data.head ? "HEAD " + data.head : "",
      "archive-match": data.matchesRecord ? "Still matches the hash Hades recorded when it wrote it." : "Differs from the recorded hash.",
      "archive-text": data.text,
      "archive-haunted": pickEntry(data.entries, ["Most haunted", "Haunted"]),
      "archive-escaped": pickEntry(data.entries, ["Escaped"]),
      "archive-themes": pickEntry(data.entries, ["Recurring Omen", "Omen theme"]),
      "archive-findings": pickEntry(data.entries, ["Open Warding", "Warding"]),
    };
    fill(document, values);
    paintCells(document.querySelector('[data-section="archive-body"] [data-cells]'), [
      [Number(values["archive-haunted"]), "#FB923C"], [Number(values["archive-escaped"]), "#F43F5E"],
      [Number(values["archive-themes"]), "#FACC15"], [Number(values["archive-findings"]), "#38BDF8"],
    ]);
  }

  function pickEntry(entries, prefixes) {
    for (var i = 0; i < prefixes.length; i++) {
      for (var key in entries) {
        if (Object.prototype.hasOwnProperty.call(entries, key) && key.indexOf(prefixes[i]) === 0) {
          return String(entries[key]);
        }
      }
    }
    return "0";
  }

  function renderCerberus(data) {
    var reviewSection = sectionOf("cerb-body");
    showOnly([]);
    if (data.posted) {
      showData(reviewSection);
      showData(sectionOf("cerb-pills"));
      var posted = data.posted;
      fill(document, {
        "cerb-meta": "pull request #" + posted.pr,
        "cerb-pr": "PR #" + posted.pr,
        "cerb-token": posted.tokenVariable + (posted.tokenSet ? " set" : " missing"),
        "cerb-total": String(posted.landed.length),
        "cerb-time": "posted " + timeOf(posted.at),
        "cerb-inline": String(posted.inline),
        "cerb-body": String(posted.inBody),
        "cerb-skipped": String(posted.skipped),
        "cerb-link": posted.reviewUrl || "",
      });
      var landedBox = document.querySelector('[data-list="landed"]');
      if (landedBox) {
        var template = landedBox.querySelector('template[data-t="landed"]');
        $all(landedBox, ":scope > :not(template)").forEach(function (child) { landedBox.removeChild(child); });
        if (template) {
          posted.landed.forEach(function (omen) {
            var node = template.content.cloneNode(true);
            fill(node, {
              "landed-title": omen.title,
              "landed-severity": omen.severity,
              "landed-path": omen.path ? omen.path + (omen.lines ? " · " + omen.lines : "") : "body",
              "landed-side": omen.side,
            });
            paintSeverity(node, omen.severity);
            landedBox.appendChild(node);
          });
        }
      }
      var link = document.querySelector('[data-link="cerb-link"]');
      if (link) link.hidden = !posted.reviewUrl;
      paintCells(document.querySelector('[data-section="cerb-review"] [data-cells]'), [[posted.inline, "#34D399"], [posted.inBody, "#FACC15"], [posted.skipped, "#9C9EA6"]]);
    } else {
      hide(reviewSection);
      hide(sectionOf("cerb-pills"));
      fill(document, { "cerb-meta": "" });
    }
    var refusalCard = document.querySelector('[data-state="refusal"]');
    if (data.refusal) {
      var copies = {
        stale: ["The pull request moved on without us.", "It has new commits since the Judgment. Ask Kiro to judge it again, then preview and post."],
        closed: ["The pull request is closed.", "Cerberus only reviews open pull requests."],
        preview: ["The preview faded.", "Ask Kiro to preview the review again."],
        token: ["No write token set.", "Set the write token variable, then ask again."],
        other: [data.refusal.text, ""],
      };
      var copy = copies[data.refusal.code] || copies.other;
      if (data.refusal.code === "other") copy = [data.refusal.text, ""];
      fill(document, { "refusal-title": copy[0], "refusal-text": copy[1] });
      show(refusalCard);
    } else if (refusalCard) {
      hide(refusalCard);
    }
    if (!data.posted && !data.refusal) showOnly(["empty-cerberus"]);
  }

  function loadShared() {
    return get("/api/repos").then(function (home) {
      state.repos = home.repos || [];
      paintSidebar();
      return home;
    });
  }

  function boot() {
    restoreSidebar();
    var retry = document.querySelector('[data-action="retry"]');
    if (retry) {
      retry.addEventListener("click", function (event) {
        event.preventDefault();
        window.location.reload();
      });
    }
    if (state.page === "phantom") {
      state.reload = function () { return loadShared(); };
      showOnly(["empty-phantom"]);
      loadShared().then(function () {
        showOnly(["empty-phantom"]);
      }, fail);
      watchStream();
      return;
    }
    if (state.page === "home") {
      var homeLive = null;
      var cachedHome = readCache("");
      var paintedHome = false;
      if (cachedHome && cachedHome.live && cachedHome.home) {
        try {
          showOnly([]);
          renderStatus(Object.assign({}, cachedHome.live, { running: null }));
          renderHome(cachedHome.home);
          paintedHome = true;
        } catch (e) { /* fresh load follows */ }
      }
      if (!paintedHome) showOnly(["loading"]);
      state.reload = function () {
        return get("/api/live").then(function (live) {
          homeLive = live;
          state.repoId = null;
          renderStatus(live);
          return loadShared().then(function (home) {
            showOnly([]);
            renderHome(home);
            writeCache({ live: homeLive, home: home }, "");
          });
        });
      };
      get("/api/live").then(function (live) {
        homeLive = live;
        state.repoId = null;
        renderStatus(live);
        return loadShared();
      }).then(function (home) {
        showOnly([]);
        renderHome(home);
        if (homeLive) writeCache({ live: homeLive, home: home }, "");
      }, fail);
      watchStream();
      return;
    }
    if (state.page === "live") {
      var liveSeq = 0;
      var livePainted = 0;
      var lastLive = null;
      var cachedLive = readCache("");
      var paintedLive = false;
      if (cachedLive) {
        try {
          var cn = ++liveSeq;
          livePainted = cn;
          var cachedNapping = Object.assign({}, cachedLive, { running: null });
          lastLive = cachedNapping;
          showOnly([]);
          renderLive(cachedNapping);
          state.repoId = pickRepo(cachedNapping);
          paintSidebar();
          paintedLive = true;
        } catch (e) { /* fresh load follows */ }
      }
      if (!paintedLive) {
        showOnly(["loading"]);
        skelOn(sectionOf("running"));
        skelOn(sectionOf("peeks"));
      }
      state.reload = function () {
        var n = ++liveSeq;
        return get("/api/live").then(function (live) {
          if (n < livePainted) return;
          livePainted = n;
          lastLive = live;
          writeCache(live, "");
          showOnly([]);
          renderLive(live);
          state.repoId = pickRepo(live);
          paintSidebar();
        });
      };
      (function () {
        var n = ++liveSeq;
        get("/api/live").then(function (live) {
          if (n < livePainted) return null;
          livePainted = n;
          lastLive = live;
          writeCache(live, "");
          showOnly([]);
          renderLive(live);
          return loadShared().then(function () {
            if (n < livePainted) return;
            state.repoId = pickRepo(live);
            paintSidebar();
          });
        }, fail);
      })();
      setInterval(function () {
        if (lastLive && lastLive.running) {
          fill(document, { "live-elapsed": durOf(Date.now() - Date.parse(lastLive.running.startedAt)) + " elapsed" });
        }
      }, 1000);
      setInterval(function () {
        var nap = document.querySelector('[data-state="napping"]');
        if (nap && !nap.hidden && lastLive && !lastLive.running) paintNapLast(lastLive);
      }, 30000);
      watchStream();
      return;
    }
    if (state.page === "cerberus") {
      var cachedCerberus = readCache("");
      var paintedCerberus = false;
      if (cachedCerberus && cachedCerberus.cerberus) {
        try {
          renderCerberus(cachedCerberus.cerberus);
          paintedCerberus = true;
        } catch (e) { /* fresh load follows */ }
      }
      if (!paintedCerberus) {
        showOnly(["loading"]);
        skelOn(sectionOf("cerb-pills"));
        skelOn(sectionOf("cerb-body"));
      }
      state.reload = function () {
        return Promise.all([get("/api/live"), get("/api/cerberus")]).then(function (parts) {
          writeCache({ live: parts[0], cerberus: parts[1] }, "");
          state.repoId = pickRepo(parts[0]);
          paintSidebar();
          return loadShared().then(function () { renderCerberus(parts[1]); });
        });
      };
      Promise.all([get("/api/live"), get("/api/cerberus"), loadShared()]).then(function (parts) {
        writeCache({ live: parts[0], cerberus: parts[1] }, "");
        state.repoId = pickRepo(parts[0]);
        paintSidebar();
        renderCerberus(parts[1]);
      }, fail);
      watchStream();
      return;
    }
    // judgment, underworld, archive: render the cached repo page before the
    // first paint, then refresh it from the server.
    var cachedRepo = state.repoId ? readCache(state.repoId) : null;
    var paintedRepo = false;
    if (cachedRepo) {
      try {
        if (state.page === "judgment") renderJudgment(cachedRepo);
        else if (state.page === "underworld") renderUnderworld(cachedRepo);
        else if (state.page === "archive") renderArchive(cachedRepo);
        paintedRepo = true;
      } catch (e) { /* fresh load follows */ }
    }
    if (!paintedRepo) {
      showOnly(["loading"]);
      if (state.page === "judgment") skelOn(sectionOf("judge-body"));
      else if (state.page === "underworld") { skelOn(sectionOf("uw-body")); skelOn(sectionOf("warding")); }
      else if (state.page === "archive") { skelOn(sectionOf("archive-body")); skelOn(sectionOf("archive-read")); }
    }
    state.reload = reloadRepoPage;
    reloadRepoPage().then(function () { /* painted */ }, fail);
    watchStream();
  }

  function reloadRepoPage() {
    return get("/api/live").then(function (live) {
      return loadShared().then(function () {
        var repoId = pickRepo(live);
        state.repoId = repoId;
        paintSidebar();
        if (!repoId) {
          fill(document, { "error-title": "No repos yet", "error-text": "Ask Kiro to run a Hades tool on a repo." });
          showOnly(["error"]);
          return null;
        }
        if (state.page === "judgment") {
          var cachedJ = readCache(repoId);
          if (cachedJ) { try { renderJudgment(cachedJ); } catch (e) { /* fresh load follows */ } }
          return get("/api/repos/" + repoId + "/judgment").then(function (body) { if (state.repoId !== repoId) return null; writeCache(body, repoId); renderJudgment(body); });
        }
        if (state.page === "underworld") {
          var cachedU = readCache(repoId);
          if (cachedU) { try { renderUnderworld(cachedU); } catch (e) { /* fresh load follows */ } }
          return get("/api/repos/" + repoId + "/underworld").then(function (body) { if (state.repoId !== repoId) return null; writeCache(body, repoId); renderUnderworld(body); });
        }
        if (state.page === "archive") {
          var cachedA = readCache(repoId);
          if (cachedA) { try { renderArchive(cachedA); } catch (e) { /* fresh load follows */ } }
          return get("/api/repos/" + repoId + "/archive").then(function (body) { if (state.repoId !== repoId) return null; writeCache(body, repoId); renderArchive(body); });
        }
        return null;
      });
    });
  }

  function watchStream() {
    var source;
    try {
      source = new EventSource("/events");
    } catch (error) {
      state.streamOk = false;
      return;
    }
    source.addEventListener("open", function () {
      state.streamOk = true;
      hide(document.querySelector('[data-state="lost"]'));
      if (state.reload) state.reload().catch(function () { /* keep the old data */ });
    });
    source.addEventListener("activity", function (event) {
      var parsed;
      try {
        parsed = JSON.parse(event.data);
      } catch (error) {
        return;
      }
      if (state.page === "live") {
        if (state.reload) state.reload().catch(function () { /* the next event retries */ });
      } else if (parsed.kind === "tool-end" && RESULT_TOOLS[parsed.tool]) {
        if (state.reload) state.reload().catch(function () { /* keep the old data */ });
      }
      if (parsed.kind === "tool-start" || parsed.kind === "tool-end") {
        loadShared().catch(function () { /* sidebar keeps its old list */ });
      }
    });
    source.onerror = function () {
      get("/api/session").then(function () {
        state.streamOk = true;
      }, function () {
        state.streamOk = false;
        show(document.querySelector('[data-state="lost"]'));
      });
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
