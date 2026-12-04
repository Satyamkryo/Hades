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
        el.textContent = value === undefined || value === null ? "" : esc(value);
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

  // Clone a <template data-t> per item; show the first few, then a control
  // for the rest.
  function list(container, name, items, fillFn, moreControl) {
    if (!container) return;
    var template = container.querySelector('template[data-t="' + name + '"]');
    if (!template) return;
    $all(container, ":scope > :not(template)").forEach(function (child) {
      container.removeChild(child);
    });
    var shown = items.slice(0, SHOW_FIRST);
    var rest = items.slice(SHOW_FIRST);
    shown.forEach(function (item) {
      var node = template.content.cloneNode(true);
      fillFn(node, item);
      container.appendChild(node);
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
            container.appendChild(node);
          });
          moreControl.hidden = true;
        };
      } else {
        moreControl.hidden = true;
      }
    }
  }

  // Long text: 3 clamped lines with a Read more toggle.
  function clamp(el) {
    if (!el) return;
    el.style.display = "-webkit-box";
    el.style.setProperty("-webkit-line-clamp", "3");
    el.style.setProperty("-webkit-box-orient", "vertical");
    el.style.overflow = "hidden";
    requestAnimationFrame(function () {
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

  function paintSidebar() {
    $all(document, '[data-section="sidebar-repos"]').forEach(function (section) {
      var template = section.querySelector('template[data-t="sidebar-repo"]');
      if (!template) return;
      $all(section, ":scope > a").forEach(function (link) {
        if (!link.querySelector || link.tagName !== "A") return;
        section.removeChild(link);
      });
      var shown = state.repos.slice(0, 5);
      shown.forEach(function (repo) {
        var node = template.content.cloneNode(true);
        fill(node, {
          "sb-name": repo.name,
          "sb-state": repo.live ? "live" : repo.lastSeen ? ageOf(repo.lastSeen) : "…",
          "sb-link": "live.html?repo=" + repo.id,
        });
        section.appendChild(node);
      });
    });
    // Keep the repo on the "This repo" links.
    if (state.repoId) {
      $all(document, 'nav a[href$=".html"]').forEach(function (link) {
        var href = link.getAttribute("href") || "";
        if (/^(live|judgment|underworld|archive|cerberus|phantom)\.html$/.test(href)) {
          link.setAttribute("href", href + "?repo=" + state.repoId);
        }
      });
    }
  }

  function renderLive(live) {
    fill(document, { "session-pill": "Session " + live.session.number + " · since " + timeOf(live.session.startedAt) });
    var awake = document.querySelector('[data-section="awake"]');
    var napping = document.querySelector('[data-state="napping"]');
    var current = live.running || (live.calls.length > 0 ? live.calls[0] : null);
    var finished = !live.running && live.calls.length > 0;
    if (current) {
      hide(napping);
      show(awake);
      var elapsed = current.endedAt ? current.durationMs : Date.now() - Date.parse(current.startedAt);
      fill(document, {
        "live-tool": toolTitle(current.tool).toLowerCase(),
        "live-repo": (current.repo && current.repo.name) || "…",
        "live-target": describeTarget(current),
        "live-elapsed": durOf(elapsed) + " elapsed",
        "run-title": toolTitle(current.tool) + (finished ? " finished" : " in progress"),
        "run-sub": describeRun(current),
        "run-progress": current.steps.length > 0 ? "step " + current.steps.length : "…",
      });
      var stepsBox = document.querySelector('[data-list="steps"]');
      if (stepsBox) {
        var template = stepsBox.querySelector('template[data-t="step"]');
        $all(stepsBox, ":scope > :not(template)").forEach(function (child) { stepsBox.removeChild(child); });
        if (template) {
          current.steps.forEach(function (s) {
            var node = template.content.cloneNode(true);
            fill(node, { "step-name": stepLabel(current.tool, s.step, s.fields), "step-time": s.durationMs !== undefined ? durOf(s.durationMs) : s.state === "current" ? "…" : "" });
            stepsBox.appendChild(node);
          });
        }
      }
      var peeksBox = document.querySelector('[data-list="peeks"]');
      if (peeksBox) {
        var peekTemplate = peeksBox.querySelector('template[data-t="peek"]');
        $all(peeksBox, ":scope > :not(template)").forEach(function (child) { peeksBox.removeChild(child); });
        if (peekTemplate) {
          current.peeks.slice(-5).reverse().forEach(function (p) {
            var node = peekTemplate.content.cloneNode(true);
            fill(node, { "peek-what": p.what, "peek-kind": p.kind, "peek-tag": p.tag || "" });
            peeksBox.appendChild(node);
          });
        }
      }
    } else {
      hide(awake);
      show(napping);
    }
    var callsBox = document.querySelector('[data-list="calls"]');
    if (callsBox) {
      var callTemplate = callsBox.querySelector('template[data-t="call"]');
      $all(callsBox, ":scope > :not(template)").forEach(function (child) { callsBox.removeChild(child); });
      if (callTemplate) {
        live.calls.forEach(function (call) {
          var node = callTemplate.content.cloneNode(true);
          fill(node, {
            "call-tool": toolTitle(call.tool),
            "call-meta": timeOf(call.startedAt) + " · " + countsText(call.counts),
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
          fill(node, { "whisper-text": w.text, "whisper-fix": w.tool, "whisper-link": w.link || "live.html" });
          whispersBox.appendChild(node);
        });
      }
    }
  }

  function describeTarget(call) {
    var inputs = call.inputs || {};
    if (inputs.target) return String(inputs.target).slice(0, 64);
    if (inputs.pr !== undefined) return "PR #" + inputs.pr;
    if (inputs.rev || inputs.from || inputs.to) return String(inputs.rev || inputs.from || inputs.to).slice(0, 64);
    return "…";
  }

  function describeRun(call) {
    var counts = countsText(call.counts);
    return call.tool + " · " + counts;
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
    var gallery = document.querySelector('[data-section="state-gallery"]');
    if (home.repos.length === 0) {
      showOnly(["empty-repos"]);
    } else if (gallery) {
      hide(gallery);
    }
  }

  var severityOrder = { critical: 0, warning: 1, nitpick: 2 };

  function renderJudgment(data) {
    if (!data.found) {
      showOnly(["empty-judgment"]);
      return;
    }
    var target = data.target.kind === "pr" && data.pr !== undefined ? "pull request #" + data.pr
      : data.target.kind + (data.target.sha ? " " + data.target.sha : "");
    fill(document, {
      "judge-meta": data.repo.name + " · " + target + " · judged " + timeOf(data.judgedAt),
      "judge-title": "Judgment has been passed",
      "judge-sub": data.omens.length + " Omens · critical " + data.counts.critical + " · warning " + data.counts.warning + " · nitpick " + data.counts.nitpick,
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
    if (data.summary) clamp(document.querySelector('[data-h="judge-summary"]'));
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
      $all(box, ":scope > :not(template)").forEach(function (child) { box.removeChild(child); });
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
        toggleFlag(node, "escaped", omen.escapedSoul);
        toggleFlag(node, "finding", !!omen.finding);
        toggleFlag(node, "prompt", true);
        clamp(node.querySelector('[data-h="omen-body"]'));
        box.appendChild(node);
      });
      if (moreControl) {
        if (rest.length > 0) {
          moreControl.hidden = false;
          fill(moreControl, { "more-omens": "Show " + rest.length + " more" });
          moreControl.onclick = function () {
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
              toggleFlag(node, "escaped", omen.escapedSoul);
              toggleFlag(node, "finding", !!omen.finding);
              toggleFlag(node, "prompt", true);
              clamp(node.querySelector('[data-h="omen-body"]'));
              box.appendChild(node);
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
        var hauntedTemplate = hauntedBox.querySelector('template[data-t="haunted"]');
        $all(hauntedBox, ":scope > :not(template)").forEach(function (child) { hauntedBox.removeChild(child); });
        if (hauntedTemplate) {
          data.haunted.forEach(function (h) {
            var node = hauntedTemplate.content.cloneNode(true);
            fill(node, { "haunted-path": h.path, "haunted-score": String(h.score) });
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

  function toggleFlag(root, name, on) {
    var el = root.querySelector ? root.querySelector('[data-flag="' + name + '"]') : null;
    if (el) el.hidden = !on;
  }

  function renderUnderworld(data) {
    var summoning = data.summoning;
    if (!summoning.found) {
      showOnly(["empty-underworld"]);
    } else {
      fill(document, {
        "uw-meta": "Summoning " + timeOf(summoning.at) + " · last " + summoning.summoned + " bug fixes",
        "uw-sub": "We dug up " + summoning.summoned + " old bugs. " + summoning.escaped + " walked right past.",
        "uw-summoned": String(summoning.summoned),
        "uw-escaped": String(summoning.escaped),
        "uw-buried": String(summoning.buried),
        "uw-lost": String(summoning.lost),
      });
      var soulsBox = document.querySelector('[data-list="souls"]');
      if (soulsBox) {
        var template = soulsBox.querySelector('template[data-t="soul"]');
        $all(soulsBox, ":scope > :not(template)").forEach(function (child) { soulsBox.removeChild(child); });
        if (template) {
          summoning.souls.forEach(function (soul) {
            var node = template.content.cloneNode(true);
            fill(node, {
              "soul-subject": soul.subject,
              "soul-sha": soul.sha,
              "soul-files": soul.files.join(", "),
              "soul-test": soul.suggestedTest ? "Suggested test: " + soul.suggestedTest : "",
            });
            toggleFlag(node, "soul-test", !!soul.suggestedTest);
            soulsBox.appendChild(node);
          });
        }
      }
    }
    var warding = data.warding;
    var wardSection = document.querySelector('[data-section="warding"]');
    if (!warding.found) {
      if (wardSection) hide(wardSection);
      show(document.querySelector('[data-state="empty-warding"]'));
    } else {
      var scope = warding.scope === "repo" ? "Whole repo" : "Changed files of Judgment " + (warding.judgmentSha || "");
      fill(document, {
        "ward-title": "Warding",
        "ward-meta": scope + " · " + timeOf(warding.at),
        "ward-total": String(Object.keys(warding.counts).reduce(function (n, k) { return n + warding.counts[k]; }, 0)),
        "ward-counts": Object.keys(warding.counts).map(function (k) { return k + " " + warding.counts[k]; }).join(" · "),
      });
      var scannersBox = document.querySelector('[data-list="scanners"]');
      if (scannersBox) {
        var scannerTemplate = scannersBox.querySelector('template[data-t="scanner"]');
        $all(scannersBox, ":scope > :not(template)").forEach(function (child) { scannersBox.removeChild(child); });
        if (scannerTemplate) {
          warding.scanners.forEach(function (s) {
            var node = scannerTemplate.content.cloneNode(true);
            fill(node, { "scanner-name": s.scanner, "scanner-status": s.status + (s.durationMs !== undefined ? " · " + durOf(s.durationMs) : "") });
            scannersBox.appendChild(node);
          });
        }
      }
      var findingsBox = document.querySelector('[data-list="findings"]');
      if (findingsBox) {
        var findingTemplate = findingsBox.querySelector('template[data-t="finding"]');
        $all(findingsBox, ":scope > :not(template)").forEach(function (child) { findingsBox.removeChild(child); });
        if (findingTemplate) {
          warding.findings.forEach(function (f) {
            var node = findingTemplate.content.cloneNode(true);
            fill(node, {
              "finding-title": f.title,
              "finding-meta": f.id + " " + f.scanner + (f.severity ? " " + f.severity : "") + (f.path ? " " + f.path + (f.line !== undefined ? ":" + f.line : "") : f.package ? " " + f.package + " " + (f.version || "") : ""),
            });
            findingsBox.appendChild(node);
          });
        }
      }
    }
  }

  function renderArchive(data) {
    if (!data.found) {
      showOnly(["empty-archive"]);
      return;
    }
    var facts = Object.keys(data.entries).reduce(function (n, k) { return n + data.entries[k]; }, 0);
    var values = {
      "archive-meta": data.path,
      "archive-facts": String(facts),
      "archive-path": data.path,
      "archive-size": data.bytes > 1024 ? (data.bytes / 1024).toFixed(1) + " KB" : data.bytes + " B",
      "archive-badge": data.matchesRecord ? "matches record" : "changed since record",
      "archive-built": (data.builtAt ? "Built " + data.builtAt : "") + (data.head ? " from HEAD " + data.head : ""),
      "archive-match": data.matchesRecord ? "Still matches the hash Hades recorded when it wrote it." : "Differs from the recorded hash.",
      "archive-text": data.text,
      "archive-haunted": pickEntry(data.entries, ["Most haunted", "Haunted"]),
      "archive-escaped": pickEntry(data.entries, ["Escaped"]),
      "archive-themes": pickEntry(data.entries, ["Recurring Omen", "Omen theme"]),
      "archive-findings": pickEntry(data.entries, ["Open Warding", "Warding"]),
    };
    fill(document, values);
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
    var reviewSection = document.querySelector('[data-section="cerb-review"]');
    if (data.posted) {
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
            landedBox.appendChild(node);
          });
        }
      }
      var link = document.querySelector('[data-link="cerb-link"]');
      if (link && !posted.reviewUrl) hide(link);
    } else if (reviewSection) {
      hide(reviewSection);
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
    showOnly(["loading"]);
    var retry = document.querySelector('[data-action="retry"]');
    if (retry) {
      retry.addEventListener("click", function (event) {
        event.preventDefault();
        window.location.reload();
      });
    }
    if (state.page === "phantom") {
      state.reload = function () { return loadShared(); };
      loadShared().then(function () {
        showOnly(["empty-phantom"]);
      }, fail);
      watchStream();
      return;
    }
    if (state.page === "home") {
      state.reload = function () {
        return get("/api/live").then(function (live) {
          state.repoId = null;
          return loadShared().then(function (home) { renderHome(home); });
        });
      };
      get("/api/live").then(function () {
        return loadShared();
      }).then(function (home) {
        renderHome(home);
        show(document.querySelector('[data-section="state-gallery"]'));
      }, fail);
      watchStream();
      return;
    }
    if (state.page === "live") {
      state.reload = function () {
        return get("/api/live").then(function (live) { renderLive(live); });
      };
      get("/api/live").then(function (live) {
        showOnly([]);
        renderLive(live);
      }, fail);
      watchStream();
      return;
    }
    if (state.page === "cerberus") {
      state.reload = function () {
        return Promise.all([get("/api/live"), get("/api/cerberus")]).then(function (parts) {
          state.repoId = pickRepo(parts[0]);
          paintSidebar();
          return loadShared().then(function () { renderCerberus(parts[1]); });
        });
      };
      Promise.all([get("/api/live"), get("/api/cerberus"), loadShared()]).then(function (parts) {
        state.repoId = pickRepo(parts[0]);
        paintSidebar();
        renderCerberus(parts[1]);
      }, fail);
      watchStream();
      return;
    }
    // judgment, underworld, archive: the repo from ?repo=, the session, or newest.
    state.reload = reloadRepoPage;
    reloadRepoPage().then(function () { /* painted */ }, fail);
    watchStream();
  }

  function reloadRepoPage() {
    return get("/api/live").then(function (live) {
      return loadShared().then(function () {
        state.repoId = pickRepo(live);
        paintSidebar();
        if (!state.repoId) {
          showOnly(["error"]);
          return null;
        }
        if (state.page === "judgment") return get("/api/repos/" + state.repoId + "/judgment").then(renderJudgment);
        if (state.page === "underworld") return get("/api/repos/" + state.repoId + "/underworld").then(renderUnderworld);
        if (state.page === "archive") return get("/api/repos/" + state.repoId + "/archive").then(renderArchive);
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
    source.onmessage = function (event) {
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
    };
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
