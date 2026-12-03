/*
 * 안내 시작 후 화면 (상단 안내 배너)
 *
 * - 현재 위치를 경로에 맞춰 "다음에 할 일"을 계산해 상단에 보여준다.
 *     예) ↰ 35m 앞 좌회전 / ⚠ 80m 앞 계단 / 목적지까지 320m · 약 5분
 * - panorama-guide.js 의 start / update / stop 이 같이 호출해 주므로 script.js 를 따로 고칠 필요가 없다.
 */
(function () {
  "use strict";

  var TURN_MIN_DEG = 35; // 이 각도 이상 꺾이면 회전 안내
  var TURN_WINDOW_M = 12; // 회전 각도를 재는 앞뒤 거리
  var MERGE_M = 20; // 이 거리 안의 회전 후보는 하나로 합친다
  var WARN_LOOKAHEAD_M = 120; // 이 거리 안에 있는 시설/위험 구간을 예고
  var ARRIVE_M = 20; // 목적지에서 이 거리 안이면 도착
  var WALK_SPEED_MPS = 1.1;

  var FEATURE_LABEL = {
    stair: "계단",
    ramp: "경사로",
    elevator: "엘리베이터",
    crosswalk: "횡단보도",
    danger: "위험 구간",
  };

  var state = { active: false, model: null, key: "", banner: null, hasFix: false };

  function toDeg(rad) {
    return (rad * 180) / Math.PI;
  }

  function bearing(a, b) {
    return (toDeg(Math.atan2(b.x - a.x, b.y - a.y)) + 360) % 360;
  }

  function dist(a, b) {
    return Math.hypot(b.x - a.x, b.y - a.y);
  }

  function routeKey(route) {
    var path = (route && route.path) || [];
    if (!path.length) return "";
    var first = path[0];
    var last = path[path.length - 1];
    return [path.length, first.lat, first.lng, last.lat, last.lng].join("|");
  }

  function pointAt(model, s) {
    var cum = model.cum;
    var pts = model.pts;
    if (s <= 0) return pts[0];
    if (s >= model.total) return pts[pts.length - 1];
    var lo = 0;
    var hi = cum.length - 1;
    while (hi - lo > 1) {
      var mid = (lo + hi) >> 1;
      if (cum[mid] <= s) lo = mid;
      else hi = mid;
    }
    var len = cum[hi] - cum[lo] || 1;
    var t = (s - cum[lo]) / len;
    return {
      x: pts[lo].x + (pts[hi].x - pts[lo].x) * t,
      y: pts[lo].y + (pts[hi].y - pts[lo].y) * t,
    };
  }

  // 경로 위에서 가장 가까운 지점의 시작점부터의 거리(m)
  function project(model, lat, lng) {
    var p = { x: (lng - model.lng0) * model.kx, y: (lat - model.lat0) * model.ky };
    var best = null;
    for (var i = 0; i < model.pts.length - 1; i += 1) {
      var a = model.pts[i];
      var b = model.pts[i + 1];
      var dx = b.x - a.x;
      var dy = b.y - a.y;
      var len2 = dx * dx + dy * dy;
      var t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
      var d = Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
      if (!best || d < best.dist) best = { dist: d, s: model.cum[i] + t * Math.sqrt(len2) };
    }
    return best;
  }

  function build(route) {
    var nodes = ((route && route.path) || [])
      .map(function (n) { return { lat: Number(n.lat), lng: Number(n.lng), type: n.type || "path" }; })
      .filter(function (n) { return Number.isFinite(n.lat) && Number.isFinite(n.lng); });
    if (nodes.length < 2) return null;

    var lat0 = nodes[0].lat;
    var lng0 = nodes[0].lng;
    var kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
    var ky = 111320;
    var pts = nodes.map(function (n) {
      return { x: (n.lng - lng0) * kx, y: (n.lat - lat0) * ky, type: n.type };
    });
    var cum = [0];
    for (var i = 1; i < pts.length; i += 1) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
    var model = { pts: pts, cum: cum, total: cum[cum.length - 1], kx: kx, ky: ky, lat0: lat0, lng0: lng0, events: [] };

    // 1) 회전 지점
    var turns = [];
    for (var j = 1; j < pts.length - 1; j += 1) {
      var s = cum[j];
      var a = pointAt(model, s - TURN_WINDOW_M);
      var c = pointAt(model, s + TURN_WINDOW_M);
      if (dist(a, pts[j]) < 4 || dist(pts[j], c) < 4) continue;
      var delta = ((bearing(pts[j], c) - bearing(a, pts[j]) + 540) % 360) - 180;
      if (Math.abs(delta) >= TURN_MIN_DEG) turns.push({ s: s, kind: "turn", delta: delta });
    }
    var merged = [];
    turns.forEach(function (turn) {
      var last = merged[merged.length - 1];
      if (last && turn.s - last.s <= MERGE_M) {
        if (Math.abs(turn.delta) > Math.abs(last.delta)) merged[merged.length - 1] = turn;
      } else {
        merged.push(turn);
      }
    });
    model.events = model.events.concat(merged);

    // 2) 계단·경사로·엘리베이터·횡단보도 (연속된 같은 종류는 하나로)
    var lastFeature = {};
    pts.forEach(function (pt, index) {
      if (!FEATURE_LABEL[pt.type]) return;
      var prev = lastFeature[pt.type];
      if (prev && cum[index] - prev.s <= 15) return;
      var event = { s: cum[index], kind: pt.type, label: FEATURE_LABEL[pt.type] };
      lastFeature[pt.type] = event;
      model.events.push(event);
    });

    // 3) 위험 구역(승인된 제보 등)
    var spots = (route && (route.dangerSpots || route.dangerZones)) || [];
    spots.forEach(function (spot) {
      var lat = Number(spot.lat != null ? spot.lat : spot.latitude);
      var lng = Number(spot.lng != null ? spot.lng : spot.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
      var hit = project(model, lat, lng);
      if (!hit || hit.dist > 40) return;
      var nearExisting = model.events.some(function (e) {
        return e.kind !== "turn" && Math.abs(e.s - hit.s) <= 20 && (e.kind === "stair" || e.kind === "danger");
      });
      if (nearExisting) return;
      var reason = spot.reasons && spot.reasons[0];
      model.events.push({ s: hit.s, kind: "danger", label: (reason && reason.type) || "위험 구간" });
    });

    model.events.sort(function (x, y) { return x.s - y.s; });
    return model;
  }

  function fmt(meters) {
    var m = Math.max(0, meters);
    if (m >= 1000) return (m / 1000).toFixed(1) + "km";
    if (m >= 100) return Math.round(m / 10) * 10 + "m";
    return Math.max(5, Math.round(m / 5) * 5) + "m";
  }

  function turnInfo(delta) {
    var a = Math.abs(delta);
    var right = delta > 0;
    if (a < 75) return { icon: right ? "↗" : "↖", label: "약간 " + (right ? "우" : "좌") + "회전" };
    if (a < 140) return { icon: right ? "→" : "←", label: (right ? "우" : "좌") + "회전" };
    return { icon: right ? "↪" : "↩", label: "크게 " + (right ? "우" : "좌") + "회전" };
  }

  function ensureBanner() {
    if (state.banner && document.body.contains(state.banner)) return state.banner;
    var el = document.createElement("div");
    el.id = "navBanner";
    el.className = "nav-banner";
    el.hidden = true;
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.innerHTML =
      '<div class="nav-banner-icon" aria-hidden="true">↑</div>' +
      '<div class="nav-banner-text"><strong></strong><span></span></div>' +
      '<button class="nav-banner-end" type="button" aria-label="안내 종료">종료</button>';
    el.querySelector(".nav-banner-end").addEventListener("click", function () {
      // script.js 의 안내 종료 함수를 그대로 사용한다
      if (typeof window.stopNavigationTracking === "function") window.stopNavigationTracking();
      else stop();
    });
    (document.querySelector(".phone") || document.body).appendChild(el);
    state.banner = el;
    return el;
  }

  function show(icon, title, sub, mode) {
    var el = ensureBanner();
    el.hidden = false;
    el.classList.toggle("warn", mode === "warn");
    el.classList.toggle("arrived", mode === "arrived");
    el.querySelector(".nav-banner-icon").textContent = icon;
    el.querySelector("strong").textContent = title;
    el.querySelector("span").textContent = sub;
  }

  function refresh(location) {
    var model = state.model;
    if (!model) {
      show("↑", "경로 안내 중", "경로 정보를 불러오는 중...");
      return;
    }
    var lat = location ? Number(location.latitude) : NaN;
    var lng = location ? Number(location.longitude) : NaN;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      show("⌖", "위치 확인 중...", "GPS 신호를 기다리고 있어요");
      return;
    }

    state.hasFix = true;
    var here = project(model, lat, lng).s;
    var remaining = model.total - here;
    var minutes = Math.max(1, Math.ceil(remaining / WALK_SPEED_MPS / 60));

    if (remaining <= ARRIVE_M) {
      show("⚑", "목적지에 도착했어요", "안내를 종료하려면 아래 '안내 종료'를 눌러주세요", "arrived");
      return;
    }

    var nextTurn = null;
    var warning = null;
    for (var i = 0; i < model.events.length; i += 1) {
      var e = model.events[i];
      if (e.kind === "turn") {
        if (!nextTurn && e.s > here + 3 && model.total - e.s > 10) nextTurn = e;
      } else if (!warning && e.s > here - 5 && e.s - here <= WARN_LOOKAHEAD_M) {
        warning = e;
      }
    }

    var icon = "↑";
    var title;
    if (nextTurn) {
      var info = turnInfo(nextTurn.delta);
      var d = nextTurn.s - here;
      if (d <= 60) {
        icon = info.icon;
        title = d < 15 ? "곧 " + info.label : fmt(d) + " 앞 " + info.label;
      } else {
        title = fmt(d) + " 직진 후 " + info.label;
      }
    } else {
      title = "목적지까지 " + fmt(remaining) + " 직진";
    }

    var sub;
    var mode = "";
    if (warning) {
      var wd = warning.s - here;
      var risky = warning.kind === "stair" || warning.kind === "danger";
      sub = (risky ? "⚠ " : "• ") + (wd < 10 ? "바로 앞 " : fmt(wd) + " 앞 ") + warning.label;
      if (risky && wd <= 40) mode = "warn";
    } else {
      sub = "목적지까지 " + fmt(remaining) + " · 약 " + minutes + "분";
    }
    show(icon, title, sub, mode);
  }

  function setRoute(route) {
    var key = routeKey(route);
    if (key && key === state.key) return;
    state.key = key;
    state.model = build(route);
  }

  function start(route) {
    state.active = true;
    state.hasFix = false;
    state.key = "";
    setRoute(route);
    refresh(null);
  }

  function update(location, route) {
    if (!state.active) return;
    if (route) setRoute(route);
    refresh(location);
  }

  function stop() {
    state.active = false;
    state.model = null;
    state.key = "";
    if (state.banner) state.banner.hidden = true;
  }

  window.NavGuide = { start: start, update: update, stop: stop, _build: build, _project: project };
})();