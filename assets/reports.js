/* ==========================================================================
   Environmental reports, website view (read-only).

   Contract: vault note 01.01.01.46, with the photos round of 01.01.01.47.
   Behaviours implemented here: B24 to B28, B31, B32, B39, B40, B44, B45,
   read-only.
   No signal buttons and no hiding: those are app-only (contract section 6).

   Every visible string comes from the page's own
   <script type="application/json" id="envreport-strings"> block, which carries
   the contract's section 5 values verbatim for that page's language.

   Clustering is the algorithm of vault 01.01.01.19 section 2 with C = 96,
   written out here rather than taken from a plugin, so the website, iOS and
   Android draw the same bubbles at the same zoom (contract B25).
   ========================================================================== */
(function () {
  'use strict';

  /* ---------------------------------------------------------------- config */

  var API_DEFAULT = 'https://reports.anglerbook.fun';
  var TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  var TILE_ATTRIB = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
  var TILE_MAXZOOM = 19;
  var CONTACT_EMAIL = 'support.anglerbook@glysk.eu';

  /* Cloudflare Turnstile site key for the flag form: a public value, safe in
     the page. The flag form is shown only when a sitekey is set; without one
     the contact line takes its place. */
  var TURNSTILE_SITEKEY = '';

  var TURNSTILE_API = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

  var CLUSTER_PX = 96;              /* vault 01.01.01.19 section 2 */
  var MERCATOR_LAT_LIMIT = 85.05112878;
  var ZERO_SPAN_ZOOM = 10;          /* vault 01.01.01.19 section 4, zero-span guard */
  var PAGE_LIMIT = 10;              /* at most 10 cursor pages per load */

  var CATEGORIES = ['pollution', 'garbage', 'behaviour', 'wildlife', 'habitat', 'other'];
  var PUBLIC_STATUSES = ['open', 'resolved', 'expired'];   /* contract B40 */

  function isLocal() {
    var h = location.hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '';
  }

  /* A ?api= / ?sitekey= override exists for local testing against
     `wrangler dev` only. On anglerbook.fun they are ignored, so a crafted
     link cannot point a visitor's browser at another host. */
  function localOverride(name) {
    if (!isLocal()) return null;
    try { return new URLSearchParams(location.search).get(name); } catch (e) { return null; }
  }

  var API = localOverride('api') || API_DEFAULT;
  var SITEKEY = localOverride('sitekey') || TURNSTILE_SITEKEY;

  /* ------------------------------------------------------------- the strings */

  var LANG = document.documentElement.getAttribute('lang') || 'en';
  var S = {};
  try {
    var node = document.getElementById('envreport-strings');
    if (node) S = JSON.parse(node.textContent);
  } catch (e) { S = {}; }

  var pr = null;
  try { pr = new Intl.PluralRules(LANG); } catch (e) { pr = null; }

  /* A string is either plain text or, in the contract's shape for a plural,
     {"plural": {"one": ..., "other": ...}}. */
  function t(id, n) {
    var v = S[id];
    if (v === undefined || v === null) { return ''; }
    if (typeof v === 'object') {
      var forms = v.plural || v;
      var cat = pr ? pr.select(n) : (n === 1 ? 'one' : 'other');
      v = (forms[cat] !== undefined ? forms[cat] : forms.other);
    }
    return v === undefined || v === null ? '' : v;
  }

  /* Fill the contract's placeholders: %lld a number, %@ a string. */
  function fill(s, value) {
    /* A function replacement, so a value containing "$" (a nickname may) is
       inserted literally instead of being read as $&, $1 and friends. */
    return String(s).replace(/%lld|%@/, function () { return String(value); });
  }
  function tn(id, n) { return fill(t(id, n), formatNumber(n)); }

  /* Section 5 writes the pager label with positional specifiers ("Photo %1$lld
     of %2$lld"), which fill() above cannot do: it takes one value. Function
     replacements again, so a formatted number carrying "$" is inserted
     literally instead of being read as $& or $1. */
  function fillPair(s, a, b) {
    return String(s)
      .replace(/%1\$lld/, function () { return formatNumber(a); })
      .replace(/%2\$lld/, function () { return formatNumber(b); });
  }

  function formatNumber(n) {
    try { return new Intl.NumberFormat(LANG).format(n); } catch (e) { return String(n); }
  }

  /* A photo can 404 while its report is still in the list: the list is edge
     cached for 5 minutes (contract section 4) but a hidden report's photo
     answers 404 at once, so the two disagree for up to 5 minutes. Drop the
     image rather than leave a browser's broken-image icon on the page. */
  function dropOnError(img) {
    img.addEventListener('error', function () {
      if (img.parentNode) img.parentNode.removeChild(img);
    });
  }

  /* Only the map bubbles are built as markup, because Leaflet's divIcon takes
     an HTML string. Everything else on the page is set with textContent. */
  function escapeHTML(s) {
    return String(s).replace(/[&<>]/g, function (ch) {
      return ch === '&' ? '&amp;' : (ch === '<' ? '&lt;' : '&gt;');
    });
  }
  function escapeAttr(s) {
    return escapeHTML(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* seenDay is YYYYMMDD. Read as UTC and printed as UTC so the day never
     shifts with the reader's time zone. Never a time (contract B9, B27). */
  function formatDay(seenDay) {
    var s = String(seenDay || '');
    if (!/^\d{8}$/.test(s)) return s;
    var d = new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)));
    try {
      return new Intl.DateTimeFormat(LANG, {
        year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC'
      }).format(d);
    } catch (e) { return s; }
  }

  function dayStamp(d) {
    return String(d.getUTCFullYear()) +
      String(d.getUTCMonth() + 1).padStart(2, '0') +
      String(d.getUTCDate()).padStart(2, '0');
  }

  /* --------------------------------------------------------------- clustering */

  /* Web Mercator world pixels at fractional zoom z (vault 01.01.01.19 2.1). */
  function project(lat, lon, z) {
    var W = 256 * Math.pow(2, z);
    var la = Math.max(-MERCATOR_LAT_LIMIT, Math.min(MERCATOR_LAT_LIMIT, lat)) * Math.PI / 180;
    return {
      x: (lon + 180) / 360 * W,
      y: (1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2 * W
    };
  }

  /* Greedy pass (vault 01.01.01.19 2.2 to 2.5) with the seeding order of
     contract B25: day seen descending, then report id ascending. A cluster is
     anchored at its seed and carries the seed's photo. */
  function clusterReports(reports, z) {
    var ordered = reports.slice().sort(function (a, b) {
      var da = String(a.seenDay || ''), db = String(b.seenDay || '');
      if (da !== db) return da < db ? 1 : -1;
      var ia = String(a.id || ''), ib = String(b.id || '');
      return ia < ib ? -1 : (ia > ib ? 1 : 0);
    });
    var pts = ordered.map(function (r) { return project(+r.lat, +r.lon, z); });
    var taken = new Array(ordered.length);
    var out = [];
    for (var i = 0; i < ordered.length; i++) {
      if (taken[i]) continue;
      taken[i] = true;
      var members = [ordered[i]];
      for (var j = i + 1; j < ordered.length; j++) {
        if (taken[j]) continue;
        if (Math.abs(pts[j].x - pts[i].x) <= CLUSTER_PX &&
            Math.abs(pts[j].y - pts[i].y) <= CLUSTER_PX) {
          taken[j] = true;
          members.push(ordered[j]);
        }
      }
      out.push({ seed: ordered[i], members: members });
    }
    return out;
  }

  /* Exported so the canonical vectors of vault 01.01.01.19 section 6 can be
     asserted against this exact code rather than against a copy of it. */
  window.AnglerBookReports = { project: project, cluster: clusterReports, CLUSTER_PX: CLUSTER_PX };

  if (!document.getElementById('rep-app')) return;

  /* -------------------------------------------------------------- page state */

  var state = {
    view: 'map',
    categories: CATEGORIES.slice(),
    status: 'open',          /* contract B24 default */
    period: '12m',           /* contract B24 default */
    area: 'map',             /* contract B24 default */
    reports: [],
    loadedAt: null,
    stale: false,
    framed: false,
    seq: 0
  };

  var el = {
    app: document.getElementById('rep-app'),
    map: document.getElementById('rep-map'),
    list: document.getElementById('rep-list'),
    count: document.getElementById('rep-count'),
    skeleton: document.getElementById('rep-skeleton'),
    empty: document.getElementById('rep-empty'),
    error: document.getElementById('rep-error'),
    stale: document.getElementById('rep-stale'),
    filters: document.getElementById('rep-filters'),
    btnMap: document.getElementById('rep-view-map'),
    btnList: document.getElementById('rep-view-list'),
    detail: document.getElementById('rep-detail'),
    detailBody: document.getElementById('rep-detail-body'),
    flag: document.getElementById('rep-flag'),
    flagForm: document.getElementById('rep-flag-form'),
    flagMsg: document.getElementById('rep-flag-msg'),
    turnstile: document.getElementById('rep-turnstile')
  };

  /* ------------------------------------------------------------------- map */

  var map = null, tiles = null, layer = null;
  var detailMap = null;

  function ensureMap() {
    if (map) return map;
    map = L.map(el.map, {
      zoomSnap: 0,            /* fractional zoom, the input the algorithm expects */
      worldCopyJump: false,
      attributionControl: true
    }).setView([46.0, 11.0], 5);
    tiles = L.tileLayer(TILE_URL, { maxZoom: TILE_MAXZOOM, attribution: TILE_ATTRIB });
    tiles.addTo(map);
    layer = L.layerGroup().addTo(map);
    /* Debounced: a drag fires moveend once, but a flick through several
       zoom levels fires it repeatedly, and the Worker allows 120 reads a
       minute per IP. */
    var moveTimer = null;
    map.on('moveend', function () {
      if (!(state.area === 'map' && state.framed)) { drawMap(); return; }
      if (moveTimer) clearTimeout(moveTimer);
      moveTimer = setTimeout(function () { moveTimer = null; load(); }, 400);
    });
    return map;
  }

  function photoURL(path) {
    /* Contract section 4: the paths in photos, and thumb, are relative to the
       API origin, always "/p/<key>", never absolute URLs. Anything else is
       not a photo this page will load from. */
    if (typeof path !== 'string' || path.indexOf('/p/') !== 0) return null;
    return API + path;
  }

  /* Contract section 4, round two: a public report carries "photos", an array
     of "/p/<key>" paths in order holding the cleared photos only, which may be
     empty, and "thumb", a path or null. The single "photo" of round one is
     gone. */
  function photosOf(r) {
    if (!r || !Array.isArray(r.photos)) return [];
    /* Three is the contract's limit (B5 as replaced), so a longer array is a
       Worker this page does not know; show the three it describes. */
    return r.photos.map(photoURL).filter(function (u) { return !!u; }).slice(0, 3);
  }

  /* B44: lists and map bubbles show the first photo's small copy. "thumb"
     follows the cover, including after a moderator removes the first photo
     (B46), so it is read first and the cover photo itself is the fallback. */
  function coverURL(r) {
    return photoURL(r && r.thumb) || photosOf(r)[0] || null;
  }

  /* B44: with no photo, a row or bubble shows the category's icon in white on
     the site's crest green, which is already the empty-photo background here.
     One colour for every category, by the contract: the icon carries the
     meaning, the colour carries the brand. Drawn inline so the page still
     reaches no host but the Worker and the tile server (section 8), and none
     is red or a warning sign (B1). */
  var ICON_SHAPES = {
    pollution: '<path d="M12 3.4s5.6 5.9 5.6 9.6a5.6 5.6 0 0 1-11.2 0C6.4 9.3 12 3.4 12 3.4z"/>',
    garbage: '<path d="M5 7h14"/><path d="M10 4.6h4"/><path d="M9.6 10.6v6.8"/>' +
      '<path d="M14.4 10.6v6.8"/><path d="M6.9 7l.8 12.1a1.4 1.4 0 0 0 1.4 1.3h5.8' +
      'a1.4 1.4 0 0 0 1.4-1.3L17.1 7"/>',
    behaviour: '<circle cx="12" cy="6.4" r="2.8"/>' +
      '<path d="M7 20.6v-1.9c0-2.8 2.2-5 5-5s5 2.2 5 5v1.9"/>',
    wildlife: '<ellipse cx="13.2" cy="12" rx="7.4" ry="4.6"/>' +
      '<path d="M5.8 12 1.8 8.7v6.6z"/>' +
      '<circle cx="16.6" cy="10.5" r="0.95" fill="currentColor" stroke="none"/>',
    habitat: '<path d="M3 10.4q2.6-2.3 5.2 0t5.2 0 5.2 0"/>' +
      '<path d="M3 15.4q2.6-2.3 5.2 0t5.2 0 5.2 0"/>',
    other: '<circle cx="6" cy="12" r="1.7" fill="currentColor" stroke="none"/>' +
      '<circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/>' +
      '<circle cx="18" cy="12" r="1.7" fill="currentColor" stroke="none"/>'
  };

  /* B44 again: on a bubble the icon carries the category name, because the
     bubble has no text of its own. In a list row it is decorative, because the
     row already says the category in words and a named icon would make a
     screen reader read it twice. */
  function categoryIcon(category, named) {
    /* An own-property check, not ICON_SHAPES[category]: category comes from the
       API, and "constructor" or "toString" would otherwise put the text of a
       native function into the markup. */
    var known = Object.prototype.hasOwnProperty.call(ICON_SHAPES, category);
    var shape = known ? ICON_SHAPES[category] : ICON_SHAPES.other;
    var naming = named
      ? 'role="img" aria-label="' + escapeAttr(t('envreport.category.' + category)) + '"'
      : 'aria-hidden="true"';
    return '<svg class="rep-ico" viewBox="0 0 24 24" focusable="false" ' + naming +
      ' fill="none" stroke="currentColor" stroke-width="1.9" ' +
      'stroke-linecap="round" stroke-linejoin="round">' + shape + '</svg>';
  }

  /* Named from section 5 only: the count for a cluster, the category for a
     single report. */
  function bubbleName(c) {
    return c.members.length > 1
      ? tn('envreport.browse.count', c.members.length)
      : t('envreport.category.' + c.seed.category);
  }

  function bubbleHTML(c) {
    var cover = coverURL(c.seed);
    var img = cover
      ? '<img src="' + escapeAttr(cover) + '" alt="">'
      : categoryIcon(c.seed.category, true);
    var stack = c.members.length > 1
      ? '<div class="ab-bubble-stack s2"></div><div class="ab-bubble-stack s1"></div>' : '';
    var count = c.members.length > 1
      ? '<div class="ab-bubble-count">' + escapeHTML(formatNumber(c.members.length)) + '</div>' : '';
    return '<div class="ab-bubble">' + stack +
      '<div class="ab-bubble-card">' + img + '</div>' +
      '<div class="ab-bubble-tail"></div>' + count + '</div>';
  }

  function drawMap() {
    if (!map) return;
    layer.clearLayers();
    var clusters = clusterReports(state.reports, map.getZoom());
    clusters.forEach(function (c) {
      var marker = L.marker([+c.seed.lat, +c.seed.lon], {
        icon: L.divIcon({
          className: '',
          html: bubbleHTML(c),
          iconSize: [84, 90],
          iconAnchor: [42, 80]      /* the tail tip is the anchor */
        }),
        zIndexOffset: c.members.length,   /* higher count on top (01.01.01.19 section 3) */
        keyboard: true,
        /* Leaflet puts role="button" and tabindex on the divIcon container but
           applies "alt" only to an <img> icon, so a div bubble would reach a
           screen reader as an unnamed button. "title" names it, and the
           aria-label below is set on the container once it exists. */
        title: bubbleName(c),
        alt: bubbleName(c)
      });
      marker.on('click', function () {
        if (c.members.length > 1) frame(c.members);
        else openDetail(c.seed);
      });
      marker.addTo(layer);
      var elBubble = marker.getElement();
      if (elBubble) elBubble.setAttribute('aria-label', bubbleName(c));
    });
  }

  function bounds(items) {
    return L.latLngBounds(items.map(function (r) { return [+r.lat, +r.lon]; }));
  }

  /* Zero-span guard, vault 01.01.01.19 section 4: one report, or every report
     at the same point, gets a fixed centred zoom instead of a fit. */
  function frame(items) {
    if (!items.length) return;
    var b = bounds(items);
    var span = Math.max(
      Math.abs(b.getNorth() - b.getSouth()),
      Math.abs(b.getEast() - b.getWest())
    );
    if (items.length === 1 || span < 1e-7) map.setView(b.getCenter(), ZERO_SPAN_ZOOM);
    /* The bounds hold the report points, but what is drawn is an 84 by 90
       bubble anchored at (42, 80), so the padding has to clear the bubble and
       not just the point, or an edge report is cut off on a narrow screen. */
    else map.fitBounds(b, { paddingTopLeft: [56, 96], paddingBottomRight: [56, 32] });
  }

  /* ------------------------------------------------------------------ list */

  function statusLabel(s) {
    if (s === 'expired') return t('envreport.status.past');
    if (s === 'resolved') return t('envreport.status.resolved');
    return t('envreport.status.open');
  }

  function signature(r) {
    return r.nickname ? fill(t('envreport.detail.by_nickname'), r.nickname)
                      : t('envreport.detail.by_anonymous');
  }

  function drawList() {
    el.list.textContent = '';
    /* newest day seen first, then report id (contract B26) */
    var rows = state.reports.slice().sort(function (a, b) {
      var da = String(a.seenDay || ''), db = String(b.seenDay || '');
      if (da !== db) return da < db ? 1 : -1;
      return String(a.id) < String(b.id) ? -1 : 1;
    });
    rows.forEach(function (r) {
      var card = document.createElement('button');
      card.type = 'button';
      card.className = 'rep-card';

      var thumb = document.createElement('div');
      thumb.className = 'rep-thumb';
      var url = coverURL(r);
      if (url) {
        var img = document.createElement('img');
        img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
        /* A cover that 404s during the five minutes the list and the photo
           disagree falls back to the category icon, not to an empty tile. */
        img.addEventListener('error', function () {
          thumb.innerHTML = categoryIcon(r.category, false);
        });
        img.src = url;
        thumb.appendChild(img);
      } else {
        thumb.innerHTML = categoryIcon(r.category, false);
      }

      var text = document.createElement('div');
      var top = document.createElement('div');
      top.className = 'rep-card-top';
      var cat = document.createElement('span');
      cat.className = 'rep-cat';
      cat.textContent = t('envreport.category.' + r.category);
      var st = document.createElement('span');
      st.className = 'rep-status' + (r.status === 'open' ? ' is-open' : '');
      st.textContent = statusLabel(r.status);
      top.appendChild(cat); top.appendChild(st);

      var meta = document.createElement('p');
      meta.className = 'rep-meta';
      [fill(t('envreport.detail.seen_on'), formatDay(r.seenDay)), signature(r)]
        .concat(r.seenCount > 0 ? [tn('envreport.detail.seen_count', r.seenCount)] : [])
        .forEach(function (part) {
          var s = document.createElement('span');
          s.textContent = part;
          meta.appendChild(s);
        });

      text.appendChild(top); text.appendChild(meta);
      card.appendChild(thumb); card.appendChild(text);
      card.addEventListener('click', function () { openDetail(r); });
      el.list.appendChild(card);
    });
  }

  /* ---------------------------------------------------------------- fetching */

  function query() {
    var p = new URLSearchParams();
    p.set('status', state.status);
    if (state.categories.length && state.categories.length < CATEGORIES.length) {
      p.set('category', state.categories.join(','));
    }
    if (state.period !== 'all') {
      var d = new Date();
      if (state.period === '30d') d.setUTCDate(d.getUTCDate() - 30);
      else d.setUTCMonth(d.getUTCMonth() - 12);
      p.set('from', dayStamp(d));
    }
    /* The first load has no meaningful map area yet: it asks for everything so
       the page can frame the reports, and the area filter takes effect from the
       next camera move onwards. */
    if (state.area === 'map' && state.framed && map) {
      var b = map.getBounds();
      p.set('bbox', [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]
        .map(function (n) { return n.toFixed(5); }).join(','));
    }
    return p;
  }

  /* Contract section 4, "API as built" with its round two block: GET
     /v1/reports answers exactly {"schema": 2, "reports": [...], "cursor":
     "<opaque>" | null} and the cursor goes back as ?cursor=. Read only that.
     An envelope this does not recognise is a Worker that has changed, and the
     error state saying so is better than a page that quietly shows nothing.
     Schema 1 is refused for the same reason: it carried one "photo" and no
     "photos", so every report would render without its picture. */
  function itemsOf(body) {
    if (!body || typeof body !== 'object' || body.schema !== 2 ||
        !Array.isArray(body.reports)) {
      throw new Error('unexpected envelope');
    }
    return { items: body.reports, cursor: body.cursor || null };
  }

  function setBusy(busy) {
    el.skeleton.classList.toggle('is-hidden', !busy);
    if (busy) {
      el.empty.classList.add('is-hidden');
      el.error.classList.add('is-hidden');
      if (!state.reports.length) {
        el.map.classList.add('is-hidden');
        el.list.classList.add('is-hidden');
      }
    }
  }

  function load() {
    /* No category ticked matches no report. Answer that here instead of
       sending a request with no category parameter, which the Worker would
       read as "every category". */
    if (!state.categories.length) {
      state.seq += 1;
      setBusy(false);
      state.reports = [];
      state.loadedAt = new Date();
      state.stale = false;
      render();
      return;
    }

    var mine = ++state.seq;
    setBusy(true);

    var collected = [];
    var pages = 0;

    function step(cursor) {
      var p = query();
      if (cursor) p.set('cursor', cursor);
      return fetch(API + '/v1/reports?' + p.toString(), {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        credentials: 'omit'
      }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      }).then(function (body) {
        var got = itemsOf(body);
        collected = collected.concat(got.items);
        pages += 1;
        if (got.cursor && pages < PAGE_LIMIT) return step(got.cursor);
        return collected;
      });
    }

    step(null).then(function (items) {
      if (mine !== state.seq) return;
      /* Defensive: a non-public status must never reach the page (B40). */
      state.reports = items.filter(function (r) {
        return r && PUBLIC_STATUSES.indexOf(r.status) !== -1 &&
          isFinite(+r.lat) && isFinite(+r.lon);
      });
      state.loadedAt = new Date();
      state.stale = false;
      render();
      if (!state.framed && state.reports.length) {
        state.framed = true;
        frame(state.reports);
        drawMap();
      } else {
        state.framed = true;
      }
    }).catch(function (err) {
      if (mine !== state.seq) return;
      if (window.console && console.warn) console.warn('reports load failed', err);
      state.stale = state.reports.length > 0;
      render(true);
    });
  }

  /* ---------------------------------------------------------------- render */

  function render(failed) {
    setBusy(false);
    var n = state.reports.length;
    el.count.textContent = n ? tn('envreport.browse.count', n) : '';

    /* A failed load with an earlier result still on screen: keep the result and
       say how old it is (contract B28, envreport.browse.stale). */
    el.stale.classList.toggle('is-hidden', !(failed && state.stale));
    if (failed && state.stale && state.loadedAt) {
      el.stale.textContent = fill(t('envreport.browse.stale'), formatDay(dayStamp(
        new Date(Date.UTC(state.loadedAt.getFullYear(), state.loadedAt.getMonth(), state.loadedAt.getDate()))
      )));
    }
    el.error.classList.toggle('is-hidden', !(failed && !state.stale));

    var hardFail = failed && !state.stale;
    var mapView = state.view === 'map';

    /* In Map view the map stays on screen even with no results, and the empty
       line appears with it: with the area filter on, an empty result usually
       means the user has panned somewhere quiet, and hiding the map would
       take away the only way back. The List has no such handle, so there the
       empty state stands alone. */
    var showMap = mapView && !hardFail;
    var showList = !mapView && n > 0 && !hardFail;

    el.empty.classList.toggle('is-hidden', !(n === 0 && !failed));
    el.map.classList.toggle('is-hidden', !showMap);
    el.list.classList.toggle('is-hidden', !showList);

    if (showMap) { ensureMap(); map.invalidateSize(); drawMap(); }
    if (showList) drawList();
  }

  /* ---------------------------------------------------------------- detail */

  /* B45: the detail shows the report's photos as a horizontal pager with a
     position indicator; with one photo there is no indicator; with no photo
     the photo area is absent altogether.

     The pager is a scroll-snap strip, not a pair of arrow buttons. Arrows
     would need a "previous photo" and a "next photo" name, and section 5 gives
     no such strings: inventing them here is exactly what the contract forbids.
     A strip needs none. Swiping, a trackpad, a scrollbar and the arrow keys on
     the focused strip all move it, and the strip carries the position string
     as its accessible name, so the indicator is read rather than merely seen.

     A photo that 404s is left in place: dropping one slide would renumber the
     rest and make the indicator lie about how many photos the report has. */
  function buildPhotos(r) {
    var urls = photosOf(r);
    if (!urls.length) return null;

    if (urls.length === 1) {
      var one = document.createElement('img');
      one.className = 'rep-photo';
      one.alt = ''; one.decoding = 'async';
      dropOnError(one);
      one.src = urls[0];
      return one;
    }

    var wrap = document.createElement('div');

    var pos = document.createElement('p');
    pos.className = 'rep-pager-pos';
    pos.id = 'rep-pager-pos';
    /* The line is the strip's accessible name and also announces itself when
       the photo changes, so moving the strip is heard and not only seen. */
    pos.setAttribute('aria-live', 'polite');

    var strip = document.createElement('div');
    strip.className = 'rep-strip';
    strip.tabIndex = 0;
    strip.setAttribute('role', 'group');
    strip.setAttribute('aria-labelledby', pos.id);

    /* One slide that fails keeps its place, so the count stays true. All of
       them failing means the report was hidden while a cached list still
       showed it, and then there is no photo area at all rather than a strip of
       blanks under "Photo 1 of 3". */
    var failed = 0;
    urls.forEach(function (u, n) {
      var img = document.createElement('img');
      img.alt = ''; img.decoding = 'async';
      /* The first slide is the one on screen the moment the dialog opens, so
         it loads eagerly; the other two wait until the strip is moved. */
      img.loading = n === 0 ? 'eager' : 'lazy';
      img.addEventListener('error', function () {
        failed += 1;
        /* A slide that fails usually means the report was hidden while a
           cached list still offered it, so the others are about to fail too.
           Lazy slides in a horizontal scroller may never be asked for, and
           then the count could never complete and the strip would sit blank
           under "Photo 1 of 3". A failure wakes the rest so they can answer.
           They stay lazy while nothing has failed, which is the case that
           saves the data. */
        var rest = strip.querySelectorAll('img[loading="lazy"]');
        for (var k = 0; k < rest.length; k += 1) { rest[k].loading = 'eager'; }
        if (failed === urls.length && wrap.parentNode) {
          wrap.parentNode.removeChild(wrap);
        }
      });
      img.src = u;
      strip.appendChild(img);
    });

    var ticking = false, settle = null;
    function indexNow() {
      var i = Math.round(strip.scrollLeft / (strip.clientWidth || 1));
      if (i < 0) return 0;
      return i > urls.length - 1 ? urls.length - 1 : i;
    }
    /* The line is a live region, so every write is an announcement. Write it
       only when the words actually change, and let one writer own it at a
       time: a key press states where it is going, and the scroll handler stays
       quiet until the strip arrives there, instead of reading out every
       position the smooth scroll passes through. */
    var target = null;
    function write(i) {
      var line = fillPair(t('envreport.detail.photo.position'), i + 1, urls.length);
      if (pos.textContent !== line) pos.textContent = line;
    }
    function mark(i) {
      if (typeof i === 'number') { write(i); return; }
      var now = indexNow();
      if (target !== null) {
        if (now !== target) return;
        target = null;
      }
      write(now);
    }
    /* One key press, one photo. A focused scroll container answers the arrow
       keys by itself, but by a step the browser chooses, which lands between
       two photos until the snap catches up. */
    strip.addEventListener('keydown', function (e) {
      var step = e.key === 'ArrowRight' ? 1 : (e.key === 'ArrowLeft' ? -1 : 0);
      if (!step || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      var i = indexNow() + step;
      if (i < 0) i = 0;
      if (i > urls.length - 1) i = urls.length - 1;
      target = i;
      strip.scrollTo({ left: i * (strip.clientWidth || 1), behavior: 'smooth' });
      mark(i);
    });
    strip.addEventListener('scroll', function () {
      /* One mark a frame while the strip is moving, so the line keeps up with
         a drag without reading layout on every event. */
      if (!ticking) {
        ticking = true;
        requestAnimationFrame(function () { ticking = false; mark(); });
      }
      /* And one more once it stops. Browsers coalesce scroll events, so the
         event carrying the settled position is not guaranteed to arrive after
         the snap animation ends, and that is the position the line states.
         scrollend would say this directly but is not on every browser yet. */
      if (settle) clearTimeout(settle);
      settle = setTimeout(function () {
        /* The strip has stopped, so whatever it says now is the truth, even if
           it never landed exactly on a key press's target. */
        settle = null;
        target = null;
        mark();
      }, 120);
    });
    mark();

    wrap.appendChild(strip);
    wrap.appendChild(pos);
    return wrap;
  }

  function openDetail(r) {
    el.detailBody.textContent = '';

    var h = document.createElement('h2');
    h.textContent = t('envreport.category.' + r.category);
    el.detailBody.appendChild(h);

    var st = document.createElement('p');
    st.className = 'rep-meta';
    st.textContent = statusLabel(r.status) + ' · ' + fill(t('envreport.detail.seen_on'), formatDay(r.seenDay));
    el.detailBody.appendChild(st);

    var photos = buildPhotos(r);
    if (photos) el.detailBody.appendChild(photos);

    var c = document.createElement('p');
    c.className = 'rep-comment';
    c.textContent = r.comment || '';
    el.detailBody.appendChild(c);

    var mapHost = document.createElement('div');
    mapHost.className = 'rep-detail-map';
    el.detailBody.appendChild(mapHost);

    var sign = document.createElement('p');
    sign.className = 'rep-sign';
    sign.textContent = signature(r) + (r.seenCount > 0
      ? ' · ' + tn('envreport.detail.seen_count', r.seenCount) : '');
    el.detailBody.appendChild(sign);

    var flagBtn = document.createElement('button');
    flagBtn.type = 'button';
    flagBtn.className = 'rep-flag-link';
    flagBtn.textContent = t('envreport.detail.flag');
    flagBtn.addEventListener('click', function () { openFlag(r); });
    var flagP = document.createElement('p');
    flagP.appendChild(flagBtn);
    el.detailBody.appendChild(flagP);

    var contact = document.createElement('p');
    contact.className = 'rep-sign';
    var parts = fill(t('envreport.rules.contact'), '\u0000').split('\u0000');
    contact.appendChild(document.createTextNode(parts[0] || ''));
    var a = document.createElement('a');
    a.href = 'mailto:' + CONTACT_EMAIL;
    a.textContent = CONTACT_EMAIL;
    contact.appendChild(a);
    contact.appendChild(document.createTextNode(parts[1] || ''));
    el.detailBody.appendChild(contact);

    if (history.replaceState) history.replaceState(null, '', '#' + r.id);
    /* The detail has no static heading to point aria-labelledby at, so the
       dialog is named at open time from the report's own category. */
    el.detail.setAttribute('aria-label', t('envreport.category.' + r.category));
    showDialog(el.detail);

    /* A report whose coordinates are missing or unusable still opens: the
       dialog is already on screen by this point, so throwing here would leave
       a half-drawn detail behind. Drop the map and keep the rest. */
    if (!isFinite(+r.lat) || !isFinite(+r.lon)) {
      mapHost.parentNode.removeChild(mapHost);
      return;
    }

    detailMap = L.map(mapHost, {
      zoomControl: false, dragging: false, scrollWheelZoom: false,
      doubleClickZoom: false, touchZoom: false, keyboard: false, attributionControl: true
    }).setView([+r.lat, +r.lon], 14);
    L.tileLayer(TILE_URL, { maxZoom: TILE_MAXZOOM, attribution: TILE_ATTRIB }).addTo(detailMap);
    L.circleMarker([+r.lat, +r.lon], {
      radius: 9, color: '#16543C', weight: 3, fillColor: '#16543C', fillOpacity: 0.35
    }).addTo(detailMap);
    setTimeout(function () { detailMap.invalidateSize(); }, 0);
  }

  function closeDetail() {
    if (detailMap) { detailMap.remove(); detailMap = null; }
    if (history.replaceState) history.replaceState(null, '', location.pathname + location.search);
  }

  /* reports.html#er-xxxxxxxxxx opens that report, which is what makes a report
     linkable in an email (contract B23). */
  function openFromHash() {
    var id = location.hash.replace(/^#/, '');
    if (!id) return;
    var known = state.reports.filter(function (r) { return r.id === id; })[0];
    if (known) { openDetail(known); return; }
    fetch(API + '/v1/reports/' + encodeURIComponent(id), {
      headers: { 'Accept': 'application/json' }, credentials: 'omit'
    }).then(function (res) { return res.ok ? res.json() : null; })
      .then(function (body) {
        /* The single report answers its own fields at the top level beside
           "schema": 2 (contract section 4, round two). No other shape, for the
           same reason itemsOf reads no other envelope. */
        if (!body || typeof body !== 'object' || body.schema !== 2) return;
        if (body.id && PUBLIC_STATUSES.indexOf(body.status) !== -1) openDetail(body);
      }).catch(function () { /* a 404 answers every non-public status alike */ });
  }

  /* ------------------------------------------------------------------ flags */

  var flagFor = null;
  var turnstileWidget = null;

  function openFlag(r) {
    flagFor = r;
    /* Put the dialog into a known state here rather than leaving it to the
       close handler: a submit hides the form, and whether close has fired
       since is not something opening a report should depend on. With no
       Turnstile widget the form stays hidden for good and the published
       contact address takes its place, so there is always a way to tell us. */
    el.flagForm.classList.toggle('is-hidden', !SITEKEY);
    el.flagMsg.textContent = SITEKEY ? '' : contactLine();
    /* With a sitekey, Send waits for the Turnstile token; with none, the form
       is hidden anyway and the contact line stands in its place. */
    setSubmitEnabled(!SITEKEY ||
      !!(window.turnstile && turnstileWidget !== null && window.turnstile.getResponse(turnstileWidget)));
    el.flagForm.reset();
    if (el.detail.open) { el.detail.close(); }
    showDialog(el.flag);
    if (SITEKEY) mountTurnstile();
  }

  /* Turnstile's script is fetched only when the flag form is opened, so simply
     browsing the page talks to the Worker and the tile server and to nothing
     else (contract section 8, "Website"). */
  var turnstileMounting = false;
  function mountTurnstile() {
    /* The widget is rendered once per container. Without the in-flight guard,
       opening the form, closing it and opening it again before the script has
       landed queues a second render on the same element. */
    if (turnstileWidget !== null || turnstileMounting) return;
    turnstileMounting = true;
    loadTurnstile().then(function () {
      turnstileWidget = window.turnstile.render(el.turnstile, {
        sitekey: SITEKEY,
        /* Send stays disabled until there is a token to send with it, so the
           form cannot be submitted into a refusal the page has no words for. */
        callback: function () { setSubmitEnabled(true); },
        'expired-callback': function () { setSubmitEnabled(false); },
        'error-callback': function () { setSubmitEnabled(false); }
      });
      turnstileMounting = false;
    }).catch(function () {
      turnstileMounting = false;
      turnstileWidget = null;
      el.flagMsg.textContent = contactLine();
    });
  }

  function setSubmitEnabled(on) {
    var btn = el.flagForm.querySelector('button[type="submit"]');
    if (btn) btn.disabled = !on;
  }

  var turnstilePromise = null;
  function loadTurnstile() {
    if (turnstilePromise) return turnstilePromise;
    turnstilePromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = TURNSTILE_API;
      s.async = true; s.defer = true;
      s.onload = function () { window.turnstile ? resolve() : reject(new Error('no turnstile')); };
      s.onerror = function () { reject(new Error('turnstile blocked')); };
      document.head.appendChild(s);
    });
    return turnstilePromise;
  }

  function contactLine() { return fill(t('envreport.rules.contact'), CONTACT_EMAIL); }

  function submitFlag(ev) {
    ev.preventDefault();
    if (!flagFor) return;
    var data = new FormData(el.flagForm);
    var reason = data.get('reason');
    if (!reason) return;

    var token = '';
    if (SITEKEY) {
      token = (window.turnstile && turnstileWidget !== null)
        ? window.turnstile.getResponse(turnstileWidget) : '';
      if (!token) { setSubmitEnabled(false); return; }
    }

    var payload = { reason: reason };
    var text = (data.get('text') || '').toString().trim();
    var name = (data.get('name') || '').toString().trim();
    var email = (data.get('email') || '').toString().trim();
    if (text) payload.text = text.slice(0, 500);
    if (name) payload.name = name;
    if (email) payload.email = email;
    if (token) payload.turnstileToken = token;

    var btn = el.flagForm.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;

    fetch(API + '/v1/reports/' + encodeURIComponent(flagFor.id) + '/flags', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      credentials: 'omit',
      body: JSON.stringify(payload)
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      el.flagForm.classList.add('is-hidden');
      el.flagMsg.textContent = t('envreport.flag.thanks');
      /* A flag for a person or for something unlawful hides the report from
         everyone at once (contract B32), so take it off this page too. */
      if (reason === 'person' || reason === 'illegal') {
        var gone = flagFor.id;
        state.reports = state.reports.filter(function (r) { return r.id !== gone; });
        render();
      }
    }).catch(function () {
      /* envreport.mine.status.failed, "Couldn't send". Section 5 carries no
         line that tells 429 from 422 from a dropped connection, and this one
         is true of all three. */
      el.flagMsg.textContent = t('envreport.mine.status.failed');
      if (btn) btn.disabled = false;
      if (window.turnstile && turnstileWidget !== null) window.turnstile.reset(turnstileWidget);
    });
  }

  /* ---------------------------------------------------------------- dialogs */

  function showDialog(d) {
    if (typeof d.showModal === 'function') d.showModal();
    else d.setAttribute('open', 'open');
  }

  /* ------------------------------------------------------------------- wire */

  function readFilters() {
    var f = el.filters;
    state.categories = Array.prototype.slice
      .call(f.querySelectorAll('input[name="category"]:checked'))
      .map(function (i) { return i.value; });
    var get = function (n) {
      var i = f.querySelector('input[name="' + n + '"]:checked');
      return i ? i.value : null;
    };
    state.status = get('status') || 'open';
    state.period = get('period') || '12m';
    state.area = get('area') || 'map';
  }

  function setView(v) {
    state.view = v;
    el.btnMap.setAttribute('aria-pressed', String(v === 'map'));
    el.btnList.setAttribute('aria-pressed', String(v === 'list'));
    render();
  }

  el.btnMap.addEventListener('click', function () { setView('map'); });
  el.btnList.addEventListener('click', function () { setView('list'); });

  el.filters.addEventListener('change', function () {
    readFilters();
    /* Keep the camera. Changing a filter refines what is shown where the user
       is looking, so the map must not jump back to the whole dataset while
       the area filter still says "Area shown on the map". Only Reset and the
       first load reframe. */
    load();
  });

  /* "Reset filters" sits both in the filter panel and beside the empty state
     (contract B28), so wire every copy of it. */
  Array.prototype.slice.call(document.querySelectorAll('[data-rep-reset]')).forEach(function (b) {
    b.addEventListener('click', function () {
      Array.prototype.slice.call(el.filters.querySelectorAll('input[name="category"]'))
        .forEach(function (i) { i.checked = true; });
      var d = function (n, v) {
        var i = el.filters.querySelector('input[name="' + n + '"][value="' + v + '"]');
        if (i) i.checked = true;
      };
      d('status', 'open'); d('period', '12m'); d('area', 'map');
      readFilters();
      state.framed = false;
      load();
    });
  });

  Array.prototype.slice.call(document.querySelectorAll('[data-rep-retry]')).forEach(function (b) {
    b.addEventListener('click', function () { load(); });
  });
  Array.prototype.slice.call(document.querySelectorAll('[data-rep-close]')).forEach(function (b) {
    b.addEventListener('click', function () {
      var d = b.closest('dialog');
      if (d) d.close();
    });
  });

  el.detail.addEventListener('close', closeDetail);
  el.flag.addEventListener('close', function () {
    /* openFlag sets the form's own state, so closing only has to spend the
       Turnstile token: a token is good for one verification. */
    if (window.turnstile && turnstileWidget !== null) window.turnstile.reset(turnstileWidget);
  });
  el.flagForm.addEventListener('submit', submitFlag);

  if (!SITEKEY) {
    /* No widget, no form: the page offers the published contact address
       instead, which is a notice route in its own right. */
    el.flagForm.classList.add('is-hidden');
    el.flagMsg.textContent = contactLine();
  }

  readFilters();
  load();
  window.addEventListener('hashchange', openFromHash);
  if (location.hash) setTimeout(openFromHash, 0);
})();
