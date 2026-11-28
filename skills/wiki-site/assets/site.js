"use strict";
// Page bodies arrive as HTML rendered and escaped by build_site.py. Everything else — titles,
// frontmatter values, log lines — is untrusted text and is only ever set through textContent.
(function () {
  var DATA = JSON.parse(document.getElementById("wiki-data").textContent);
  var PAGES = DATA.pages, BY_ID = {};
  PAGES.forEach(function (p) { BY_ID[p.id] = p; });
  var GROUPS = ["clients", "projects", "teams", "domains"];
  var TYPES = ["plan", "decision", "work-item", "doc", "component", "feature", "gap", "question", "integration", "meeting", "entity"];
  var PLAN_STATES = ["draft", "approved", "in-progress", "done", "superseded", "abandoned"];
  var WORK_STATES = ["planned", "in-progress", "blocked", "done", "dropped"];
  var STATE_COLOR = { draft: "var(--tbd)", planned: "var(--tbd)", approved: "var(--config)", "in-progress": "var(--custom)", blocked: "var(--gapc)", done: "var(--ootb)", superseded: "var(--third)", abandoned: "var(--soft)", dropped: "var(--soft)", proposed: "var(--custom)", accepted: "var(--ootb)", rejected: "var(--gapc)", unrated: "var(--soft)" };
  var DECISIONS = ["ootb", "config", "custom", "gap", "third-party", "tbd"];
  var DECISION_LABEL = { ootb: "OOTB", config: "Config", custom: "Custom dev", gap: "Gap", "third-party": "3rd party", tbd: "TBD" };
  var DECISION_COLOR = { ootb: "var(--ootb)", config: "var(--config)", custom: "var(--custom)", gap: "var(--gapc)", "third-party": "var(--third)", tbd: "var(--tbd)" };
  var SEVERITIES = ["critical", "high", "medium", "low"];
  var SEVERITY_COLOR = { critical: "var(--gapc)", high: "#e8833a", medium: "var(--custom)", low: "var(--tbd)", unrated: "var(--soft)" };
  var CLOSED = { resolved: 1, answered: 1, accepted: 1, closed: 1, mitigated: 1, deferred: 1, done: 1, superseded: 1, abandoned: 1, dropped: 1, rejected: 1 };

  var main = document.getElementById("main"), nav = document.getElementById("nav"), search = document.getElementById("search");
  document.getElementById("brand").textContent = DATA.title;
  document.getElementById("built").textContent = PAGES.length + " pages · built " + DATA.built;

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === "text") n.textContent = attrs[k];
      else if (k === "class") n.className = attrs[k];
      else n.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) { if (c) n.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return n;
  }
  function href(id) { return "#/" + id.split("/").map(encodeURIComponent).join("/"); }
  function plural(t) { return /y$/.test(t) ? t.replace(/y$/, "ies") : t + "s"; }
  function pretty(s) { return String(s || "").replace(/[-_]/g, " ").replace(/\b\w/g, function (c) { return c.toUpperCase(); }); }
  function val(p, k) { var v = p.meta[k]; return Array.isArray(v) ? v.join(", ") : (v == null ? "" : String(v)); }
  function cls(s) { return String(s || "").replace(/[^\w-]/g, ""); }
  function dot(type) { return el("span", { class: "dot t-" + cls(type) }); }
  function isOpen(p) { return !CLOSED[val(p, "status").toLowerCase()]; }
  function link(p, text) { return el("a", { href: href(p.id), text: text || p.title }); }
  function byTitle(a, b) { return a.title.localeCompare(b.title); }

  // ------------------------------------------------------------ sidebar
  function buildNav() {
    nav.textContent = "";
    nav.appendChild(el("a", { class: "item navhome", href: "#/", "data-id": "" }, [el("span", { class: "t", text: "Overview" })]));
    var sections = {};
    PAGES.forEach(function (p) { (sections[p.section] = sections[p.section] || []).push(p); });
    Object.keys(sections).sort(function (a, b) {
      return (GROUPS.indexOf(b) >= 0) - (GROUPS.indexOf(a) >= 0) || a.localeCompare(b);
    }).forEach(function (sec) {
      var pages = sections[sec];
      var d = el("details", GROUPS.indexOf(sec) >= 0 ? { open: "" } : null, [el("summary", null, [pretty(sec), el("span", { class: "count", text: String(pages.length) })])]);
      var body = el("div", { class: "sub" });
      var grouped = {};
      pages.forEach(function (p) { var k = (p.client || "") + "\u0001" + (p.folder || ""); (grouped[k] = grouped[k] || []).push(p); });
      var clients = {};
      Object.keys(grouped).forEach(function (k) { var c = k.split("\u0001")[0]; (clients[c] = clients[c] || []).push(k); });
      Object.keys(clients).sort().forEach(function (c) {
        var holder = body;
        if (c) {
          var n = clients[c].reduce(function (s, k) { return s + grouped[k].length; }, 0);
          var cd = el("details", { "data-client": c }, [el("summary", null, [pretty(c), el("span", { class: "count", text: String(n) })])]);
          holder = el("div", { class: "sub" });
          cd.appendChild(holder);
          body.appendChild(cd);
        }
        clients[c].sort().forEach(function (k) {
          var folder = k.split("\u0001")[1], list = grouped[k].slice().sort(byTitle), into = holder;
          if (folder) {
            var fd = el("details", null, [el("summary", null, [pretty(folder), el("span", { class: "count", text: String(list.length) })])]);
            into = el("div", { class: "sub" });
            fd.appendChild(into);
            holder.appendChild(fd);
          }
          list.forEach(function (p) {
            into.appendChild(el("a", { class: "item", href: href(p.id), "data-id": p.id, title: p.title }, [dot(p.type), el("span", { class: "t", text: p.title })]));
          });
        });
      });
      d.appendChild(body);
      nav.appendChild(d);
    });
  }
  function markActive(id) {
    Array.prototype.forEach.call(nav.querySelectorAll("a.item"), function (a) {
      var on = a.getAttribute("data-id") === id;
      a.classList.toggle("active", on);
      if (on) { for (var n = a.parentNode; n && n !== nav; n = n.parentNode) if (n.tagName === "DETAILS") n.open = true; }
    });
    var act = nav.querySelector("a.item.active");
    if (act && act.scrollIntoView) act.scrollIntoView({ block: "nearest" });
  }

  // ------------------------------------------------------------ shared pieces
  function chip(key, value) {
    return el("span", { class: "chip k-" + cls(value) }, [key ? el("b", { text: key }) : null, String(value)]);
  }
  function chipsFor(p) {
    var box = el("div", { class: "chips" });
    ["status", "decision", "decision-status", "severity", "priority", "effort", "category"].forEach(function (k) {
      if (val(p, k)) box.appendChild(chip(k, val(p, k)));
    });
    return box;
  }
  function bar(parts, total) {
    var b = el("div", { class: "bar", role: "img" }), label = [];
    parts.forEach(function (x) {
      if (!x.n) return;
      var i = el("i", { title: x.label + ": " + x.n });
      i.style.width = (100 * x.n / total) + "%";
      i.style.background = x.color;
      b.appendChild(i);
      label.push(x.label + " " + x.n);
    });
    b.setAttribute("aria-label", label.join(", "));
    return b;
  }
  function legend(parts) {
    var l = el("div", { class: "legend" });
    parts.forEach(function (x) { if (x.n) { var s = el("span", { text: x.label + " " + x.n }); s.style.setProperty("--k", x.color); l.appendChild(s); } });
    return l;
  }
  function count(list, key, order) {
    var c = {};
    list.forEach(function (p) { var v = (val(p, key) || "").toLowerCase() || "unrated"; c[v] = (c[v] || 0) + 1; });
    var keys = order.filter(function (k) { return c[k]; }).concat(Object.keys(c).filter(function (k) { return order.indexOf(k) < 0; }).sort());
    return keys.map(function (k) { return { key: k, n: c[k] }; });
  }

  // ------------------------------------------------------------ overview
  function overview() {
    var ofType = function (t) { return PAGES.filter(function (p) { return p.type === t; }); };
    var openQ = ofType("question").filter(isOpen), gaps = ofType("gap").filter(isOpen);
    var urgentGaps = gaps.filter(function (p) { return /^(critical|high)$/i.test(val(p, "severity")); });
    var brokenPages = PAGES.filter(function (p) { return p.broken.length; });
    var brokenCount = brokenPages.reduce(function (s, p) { return s + p.broken.length; }, 0);

    main.appendChild(el("h1", { text: DATA.title }));
    main.appendChild(el("p", { class: "lede", text: "A read-only view of the wiki, built " + DATA.built + (DATA.scope ? " for " + DATA.scope : "") + ". The Markdown files are the record." }));

    var tiles = el("div", { class: "tiles" });
    function tile(n, label, to, type, warn) {
      tiles.appendChild(el("a", { class: "tile" + (warn && n ? " warn" : ""), href: to }, [el("div", { class: "n", text: String(n) }), el("div", { class: "l" }, [type ? dot(type) : null, label])]));
    }
    tile(PAGES.length, "pages", "#/list/all");
    TYPES.forEach(function (t) { var n = ofType(t).length; if (n) tile(n, pretty(n === 1 ? t : plural(t)), "#/list/" + t, t); });
    tile(openQ.length, "open questions", "#/list/question", "question");
    if (ofType("gap").length) tile(urgentGaps.length, "open critical or high gaps", "#/list/gap", "gap", true);
    var openPlans = ofType("plan").filter(isOpen);
    if (ofType("plan").length) tile(openPlans.length, "open plans", "#/list/plan", "plan");
    tile(brokenCount, "broken links", "#/broken", null, true);
    main.appendChild(tiles);

    // project-implementation wikis: where the work stands
    var track = [["plan", "Plans by status", PLAN_STATES], ["work-item", "Work by status", WORK_STATES], ["decision", "Decisions by status", ["proposed", "accepted", "pending", "decided", "superseded", "rejected"]]]
      .filter(function (t) { return (t[0] !== "decision" || ofType("plan").length || ofType("work-item").length) && ofType(t[0]).length; });
    if (track.length) {
      main.appendChild(el("h2", { text: "Implementation" }));
      var tcards = el("div", { class: "cards" });
      track.forEach(function (t) {
        var list = ofType(t[0]);
        var parts = count(list, "status", t[2]).map(function (x) { return { label: x.key === "unrated" ? "No status" : pretty(x.key), n: x.n, color: STATE_COLOR[x.key] || "var(--c-other)" }; });
        var card = el("div", { class: "card" }, [el("h3", null, [el("a", { href: "#/list/" + t[0], text: t[1] })])]);
        card.appendChild(bar(parts, list.length));
        card.appendChild(legend(parts));
        tcards.appendChild(card);
      });
      main.appendChild(tcards);
    }

    var clients = {};
    PAGES.forEach(function (p) { if (p.client) (clients[p.client] = clients[p.client] || []).push(p); });
    var names = Object.keys(clients).sort();
    if (names.length) {
      main.appendChild(el("h2", { text: names.length === 1 ? "Workspace" : "Workspaces" }));
      var cards = el("div", { class: "cards" });
      names.forEach(function (c) {
        var ps = clients[c], feats = ps.filter(function (p) { return p.type === "feature"; }), gs = ps.filter(function (p) { return p.type === "gap"; });
        var qs = ps.filter(function (p) { return p.type === "question" && isOpen(p); });
        var card = el("div", { class: "card" }, [el("h3", null, [el("a", { href: "#/list/all/" + encodeURIComponent(c), text: pretty(c) })])]);
        if (feats.length) {
          var dparts = count(feats, "decision", DECISIONS).map(function (x) { return { label: DECISION_LABEL[x.key] || pretty(x.key), n: x.n, color: DECISION_COLOR[x.key] || "var(--soft)" }; });
          card.appendChild(el("div", { class: "barlabel" }, [el("span", { text: "Features by decision" }), el("span", { text: String(feats.length) })]));
          card.appendChild(bar(dparts, feats.length));
          card.appendChild(legend(dparts));
        }
        if (gs.length) {
          var sparts = count(gs, "severity", SEVERITIES).map(function (x) { return { label: pretty(x.key), n: x.n, color: SEVERITY_COLOR[x.key] || "var(--soft)" }; });
          card.appendChild(el("div", { class: "barlabel" }, [el("span", { text: "Gaps by severity" }), el("span", { text: String(gs.length) })]));
          card.appendChild(bar(sparts, gs.length));
          card.appendChild(legend(sparts));
        }
        card.appendChild(el("div", { class: "barlabel" }, [el("span", { text: ps.length + " pages · " + qs.length + " open questions" }), el("a", { href: "#/list/all/" + encodeURIComponent(c), text: "Browse" })]));
        cards.appendChild(card);
      });
      main.appendChild(cards);
    }

    var cols = el("div", { class: "cols" });
    function listCard(title, items, render, none) {
      var ul = el("ul", { class: "plain" });
      items.forEach(function (x) { ul.appendChild(render(x)); });
      cols.appendChild(el("div", { class: "card" }, [el("h3", { text: title }), items.length ? ul : el("p", { class: "empty", text: none })]));
    }
    var rank = function (p) { var v = val(p, "priority").toUpperCase(); return v ? v : "P9"; };
    listCard("Open questions", openQ.slice().sort(function (a, b) { return rank(a).localeCompare(rank(b)) || byTitle(a, b); }).slice(0, 12), function (p) {
      return el("li", null, [dot("question"), el("span", { class: "grow" }, [link(p)]), val(p, "priority") ? chip("", val(p, "priority")) : null]);
    }, "No open questions.");
    var sevRank = function (p) { var i = SEVERITIES.indexOf(val(p, "severity").toLowerCase()); return i < 0 ? 9 : i; };
    if (ofType("plan").length) listCard("Open plans", openPlans.slice().sort(byTitle).slice(0, 12), function (p) {
      return el("li", null, [dot("plan"), el("span", { class: "grow" }, [link(p)]), val(p, "status") ? chip("", val(p, "status")) : null]);
    }, "No open plans.");
    if (ofType("gap").length || !ofType("plan").length) listCard("Open gaps", gaps.slice().sort(function (a, b) { return sevRank(a) - sevRank(b) || byTitle(a, b); }).slice(0, 12), function (p) {
      return el("li", null, [dot("gap"), el("span", { class: "grow" }, [link(p)]), val(p, "severity") ? chip("", val(p, "severity")) : null]);
    }, "No open gaps.");
    listCard("Recent activity", DATA.log, function (e) {
      return el("li", null, [el("span", { class: "when", text: e.date }), el("span", { class: "op", text: e.op }), el("span", { class: "grow", text: e.summary, title: e.summary })]);
    }, "The log has no entries yet.");
    main.appendChild(cols);
  }

  // ------------------------------------------------------------ one page
  function graph(p) {
    var nodes = [], seen = {};
    p.links.forEach(function (id) { if (BY_ID[id] && !seen[id]) { seen[id] = 1; nodes.push({ p: BY_ID[id], out: true, inn: p.backlinks.indexOf(id) >= 0 }); } });
    p.backlinks.forEach(function (id) { if (BY_ID[id] && !seen[id]) { seen[id] = 1; nodes.push({ p: BY_ID[id], out: false, inn: true }); } });
    if (!nodes.length) return null;
    var shown = nodes.slice(0, 14), NS = "http://www.w3.org/2000/svg", W = 320, H = 240, cx = W / 2, cy = H / 2, R = 58;
    var svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.setAttribute("class", "graph");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Pages linked to and from " + p.title);
    function s(tag, attrs, text) {
      var n = document.createElementNS(NS, tag);
      Object.keys(attrs).forEach(function (k) { n.setAttribute(k, attrs[k]); });
      if (text != null) n.textContent = text;
      return n;
    }
    var color = function (t) { return TYPES.indexOf(t) >= 0 ? "var(--c-" + t + ")" : "var(--c-other)"; };
    var pts = shown.map(function (n, i) {
      var a = -Math.PI / 2 + 2 * Math.PI * i / shown.length;
      return { n: n, a: a, x: cx + R * Math.cos(a), y: cy + R * Math.sin(a) };
    });
    pts.forEach(function (q) { svg.appendChild(s("line", { x1: cx, y1: cy, x2: q.x, y2: q.y, class: q.n.out ? "out" : "in" })); });
    pts.forEach(function (q) {
      var a = s("a", { href: href(q.n.p.id) });
      a.appendChild(s("title", {}, q.n.p.title + (q.n.out && q.n.inn ? " (links both ways)" : q.n.out ? " (this page links to it)" : " (links to this page)")));
      a.appendChild(s("circle", { cx: q.x, cy: q.y, r: 6, class: "c", fill: color(q.n.p.type) }));
      var right = Math.cos(q.a) > 0.15, left = Math.cos(q.a) < -0.15;
      // the dot colour already says the type, so drop a "Gap: " style prefix and keep the label inside the box
      var name = q.n.p.title.replace(/^[A-Za-z]+:\s+/, "");
      name = name.length > 15 ? name.slice(0, 14) + "…" : name;
      a.appendChild(s("text", { x: q.x + (right ? 10 : left ? -10 : 0), y: q.y + (right || left ? 4 : (Math.sin(q.a) < 0 ? -11 : 18)), "text-anchor": right ? "start" : left ? "end" : "middle" }, name));
      svg.appendChild(a);
    });
    svg.appendChild(s("circle", { cx: cx, cy: cy, r: 9, class: "c", fill: color(p.type) }));
    var box = el("div", { class: "card" }, [el("h4", { text: "Connections" })]);
    box.appendChild(svg);
    box.appendChild(el("div", { class: "graphkey", text: "Solid: this page links out. Dashed: linked from." + (nodes.length > shown.length ? " Showing " + shown.length + " of " + nodes.length + "." : "") }));
    return box;
  }
  function page(p) {
    document.title = p.title + " · " + DATA.title;
    var crumbs = [p.section, p.client, p.folder].filter(Boolean).map(pretty).join(" / ");
    var head = el("div", null, [el("div", { class: "crumbs", text: crumbs }), el("h1", null, [dot(p.type), " ", p.title]), chipsFor(p)]);
    main.appendChild(head);
    var doc = el("article", { class: "doc" });
    doc.innerHTML = p.html;  // rendered and escaped at build time
    var rail = el("aside", { class: "rail" });
    var keys = Object.keys(p.meta).filter(function (k) { return ["title"].indexOf(k) < 0; });
    if (keys.length) {
      var dl = el("dl", { class: "kv" });
      keys.forEach(function (k) { dl.appendChild(el("dt", { text: k })); dl.appendChild(el("dd", { text: val(p, k) })); });
      rail.appendChild(el("div", { class: "card" }, [el("h4", { text: "Properties" }), dl]));
    }
    var g = graph(p);
    if (g) rail.appendChild(g);
    function refs(title, ids) {
      if (!ids.length) return;
      var ul = el("ul", { class: "plain" });
      ids.map(function (id) { return BY_ID[id]; }).filter(Boolean).sort(byTitle).forEach(function (q) {
        ul.appendChild(el("li", null, [dot(q.type), el("span", { class: "grow" }, [link(q)])]));
      });
      rail.appendChild(el("div", { class: "card" }, [el("h4", { text: title + " (" + ids.length + ")" }), ul]));
    }
    refs("Linked from", p.backlinks);
    if (p.broken.length) {
      var bl = el("ul", { class: "plain" });
      p.broken.forEach(function (t) { bl.appendChild(el("li", null, [el("span", { class: "broken", text: t })])); });
      rail.appendChild(el("div", { class: "card" }, [el("h4", { text: "Broken links (" + p.broken.length + ")" }), bl]));
    }
    rail.appendChild(el("div", { class: "card" }, [el("h4", { text: "Source file" }), el("div", { class: "kv" }, [el("dd", { text: p.id })])]));
    main.appendChild(el("div", { class: "page" }, [doc, rail]));
  }

  // ------------------------------------------------------------ listing, search, broken links
  var sortState = { key: "title", dir: 1 };
  function listing(type, client) {
    var all = PAGES.filter(function (p) { return (type === "all" || p.type === type) && (!client || p.client === client); });
    main.appendChild(el("h1", { text: (type === "all" ? "All pages" : pretty(plural(type))) + (client ? " · " + pretty(client) : "") }));
    var filters = el("div", { class: "filters" });
    var q = el("input", { type: "search", placeholder: "Filter this list…", "aria-label": "Filter this list" });
    var onlyOpen = el("select", { "aria-label": "Status filter" }, [el("option", { value: "", text: "Any status" }), el("option", { value: "open", text: "Open only" })]);
    filters.appendChild(q); filters.appendChild(onlyOpen);
    main.appendChild(filters);
    var cols = [["title", "Page"]];
    if (type === "all") cols.push(["type", "Type"]);
    if (!client) cols.push(["client", "Workspace"]);
    ["status", "decision", "severity", "priority", "effort", "updated"].forEach(function (k) {
      if (all.some(function (p) { return val(p, k); })) cols.push([k, pretty(k)]);
    });
    var wrap = el("div", { class: "listing" }), table = el("table"), thead = el("thead"), tbody = el("tbody"), tr = el("tr");
    cols.forEach(function (c) {
      var th = el("th", { text: c[1], scope: "col", tabindex: "0" });
      function go() { sortState = { key: c[0], dir: sortState.key === c[0] ? -sortState.dir : 1 }; draw(); }
      th.addEventListener("click", go);
      th.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
      th.setAttribute("data-key", c[0]);
      tr.appendChild(th);
    });
    thead.appendChild(tr); table.appendChild(thead); table.appendChild(tbody); wrap.appendChild(table);
    var note = el("p", { class: "when" });
    main.appendChild(note); main.appendChild(wrap);
    function get(p, k) { return k === "title" ? p.title : k === "type" ? p.type : k === "client" ? p.client : val(p, k); }
    function draw() {
      var term = q.value.trim().toLowerCase();
      var rows = all.filter(function (p) {
        return (!term || (p.title + " " + cols.map(function (c) { return get(p, c[0]); }).join(" ")).toLowerCase().indexOf(term) >= 0) && (!onlyOpen.value || isOpen(p));
      }).sort(function (a, b) {
        var x = get(a, sortState.key), y = get(b, sortState.key);
        return (!x - !y) || sortState.dir * String(x).localeCompare(String(y), undefined, { numeric: true }) || byTitle(a, b);
      });
      Array.prototype.forEach.call(tr.children, function (th) {
        if (th.getAttribute("data-key") === sortState.key) th.setAttribute("aria-sort", sortState.dir > 0 ? "ascending" : "descending"); else th.removeAttribute("aria-sort");
      });
      tbody.textContent = "";
      rows.forEach(function (p) {
        var r = el("tr");
        cols.forEach(function (c) {
          var v = get(p, c[0]);
          if (c[0] === "title") r.appendChild(el("td", null, [dot(p.type), " ", link(p)]));
          else if (["decision", "severity", "priority"].indexOf(c[0]) >= 0 && v) r.appendChild(el("td", null, [chip("", v)]));
          else r.appendChild(el("td", { class: c[0] === "updated" ? "num" : "", text: c[0] === "client" || c[0] === "type" ? pretty(v) : v }));
        });
        tbody.appendChild(r);
      });
      note.textContent = rows.length + " of " + all.length + " pages";
    }
    q.addEventListener("input", draw); onlyOpen.addEventListener("change", draw);
    draw();
  }
  function results(term) {
    main.appendChild(el("h1", { text: "Search: " + term }));
    var words = term.toLowerCase().split(/\s+/).filter(Boolean);
    var hits = PAGES.map(function (p) {
      var t = p.title.toLowerCase(), body = p.text.toLowerCase(), score = 0, ok = true;
      words.forEach(function (w) {
        var inT = t.indexOf(w) >= 0, inB = body.indexOf(w) >= 0, inM = JSON.stringify(p.meta).toLowerCase().indexOf(w) >= 0;
        if (!inT && !inB && !inM) ok = false;
        score += (inT ? 10 : 0) + (inM ? 2 : 0) + (inB ? 1 : 0);
      });
      return ok ? { p: p, score: score } : null;
    }).filter(Boolean).sort(function (a, b) { return b.score - a.score || byTitle(a.p, b.p); });
    main.appendChild(el("p", { class: "lede", text: hits.length + (hits.length === 1 ? " page matches." : " pages match.") }));
    hits.slice(0, 60).forEach(function (h) {
      var p = h.p, low = p.text.toLowerCase(), at = Math.max(0, low.indexOf(words[0]) - 70);
      var snippet = (at > 0 ? "…" : "") + p.text.slice(at, at + 210) + (p.text.length > at + 210 ? "…" : "");
      main.appendChild(el("div", { class: "hit" }, [el("div", null, [dot(p.type), " ", link(p)]), el("div", { class: "where", text: [p.section, p.client, p.folder].filter(Boolean).map(pretty).join(" / ") }), el("p", { text: snippet })]));
    });
  }
  function broken() {
    main.appendChild(el("h1", { text: "Broken links" }));
    var pages = PAGES.filter(function (p) { return p.broken.length; });
    main.appendChild(el("p", { class: "lede", text: pages.length ? "These pages link to a page name that does not exist in the wiki." : "Every wiki-link resolves." }));
    pages.forEach(function (p) {
      var ul = el("ul", { class: "plain" });
      p.broken.forEach(function (t) { ul.appendChild(el("li", null, [el("span", { class: "broken", text: t })])); });
      main.appendChild(el("div", { class: "hit" }, [el("div", null, [dot(p.type), " ", link(p), el("span", { class: "when", text: "  " + p.broken.length })]), ul]));
    });
  }

  // ------------------------------------------------------------ router
  function route() {
    var h = decodeURIComponent((location.hash || "#/").replace(/^#\/?/, ""));
    main.textContent = "";
    document.body.classList.remove("navopen");
    document.getElementById("menu").setAttribute("aria-expanded", "false");
    document.title = DATA.title;
    var id = null;
    if (!h) { id = ""; overview(); }
    else if (h.indexOf("search/") === 0) results(h.slice(7));
    else if (h === "broken") broken();
    else if (h.indexOf("list/") === 0) { var parts = h.slice(5).split("/"); listing(parts[0] || "all", parts[1] || ""); }
    else if (BY_ID[h]) { id = h; page(BY_ID[h]); }
    else { main.appendChild(el("h1", { text: "Page not found" })); main.appendChild(el("p", { class: "lede", text: h })); }
    markActive(id);
    window.scrollTo(0, 0);
  }
  var timer;
  search.addEventListener("input", function () {
    clearTimeout(timer);
    timer = setTimeout(function () { var v = search.value.trim(); location.hash = v ? "#/search/" + encodeURIComponent(v) : "#/"; }, 180);
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "/" && document.activeElement !== search && !/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName)) { e.preventDefault(); search.focus(); }
  });
  document.getElementById("menu").addEventListener("click", function () {
    var open = document.body.classList.toggle("navopen");
    this.setAttribute("aria-expanded", String(open));
  });
  // ------------------------------------------------------------ theme
  var themeBtn = document.getElementById("theme"), rootEl = document.documentElement;
  function saved() { try { return localStorage.getItem("wiki-theme"); } catch (e) { return null; } }
  function showTheme(t) {
    rootEl.setAttribute("data-theme", t);
    var other = t === "dark" ? "light" : "dark";
    themeBtn.textContent = t === "dark" ? "\u2600" : "\u263E";   // sun when dark, moon when light: the icon is what a press gives you
    themeBtn.setAttribute("aria-label", "Switch to " + other + " theme");
    themeBtn.title = "Switch to " + other + " theme";
  }
  showTheme(rootEl.getAttribute("data-theme") === "dark" ? "dark" : "light");
  themeBtn.addEventListener("click", function () {
    var t = rootEl.getAttribute("data-theme") === "dark" ? "light" : "dark";
    try { localStorage.setItem("wiki-theme", t); } catch (e) {}
    showTheme(t);
  });
  if (window.matchMedia) {
    var mq = matchMedia("(prefers-color-scheme: dark)"), follow = function (e) { if (!saved()) showTheme(e.matches ? "dark" : "light"); };
    if (mq.addEventListener) mq.addEventListener("change", follow); else if (mq.addListener) mq.addListener(follow);
  }

  window.addEventListener("hashchange", route);
  buildNav();
  route();
})();
