/*
 * 경로 안내 파노라마 (MapService 파노라마 기능 이식)
 *
 * - 경로 시트 맨 위 미리보기 한 곳에서 파노라마를 보여준다. (안내 시작 후에도 같은 자리)
 * - 안내 시작 후에는 GPS 로 다음 지점에 가까워지면 자동으로 넘어가고, ‹ › 버튼으로 수동 이동도 된다.
 * - 미리보기를 탭하면 360° 전체화면 뷰어가 열린다. 뷰어 안에는 지도(미니맵)가 있어 어디를 보는지 표시된다.
 * - 메인 지도에도 사진 촬영 지점과 바라보는 방향(부채꼴)이 표시된다.
 * - 사진이 없는 지점은 "사진 없음"으로 표시한다.
 *
 * script.js 에서는 PanoGuide.start / update / stop / attachPreview / sync 만 호출한다.
 */
(function () {
  "use strict";

  var ADVANCE_DISTANCE_M = 15; // 다음 지점에 이만큼 가까워지면 자동으로 넘김 (상한)
  var MIN_ADVANCE_M = 5; // 노드 간격이 아주 짧을 때의 하한
  var MANUAL_HOLD_MS = 15000; // 수동 조작 후 자동 전환을 잠시 멈추는 시간
  var CUT_FOV_DEG = 90; // 패널 썸네일의 수평 시야각
  var MAX_TEXTURE_WIDTH = 4096; // 모바일 WebView 메모리 보호용 상한
  var IMAGE_CACHE_LIMIT = 4;

  var els = {};
  var state = {
    active: false,
    path: [],
    pathKey: "",
    step: 0,
    manualUntil: 0,
    renderToken: 0,
    overlayOpen: false,
    route: null,
    bearing: 0,
  };
  var imageCache = new Map(); // url -> Promise<HTMLImageElement>
  var preview = { root: null }; // 경로 시트 맨 위 파노라마 미리보기

  var viewer = {
    renderer: null,
    scene: null,
    camera: null,
    mesh: null,
    animId: null,
    lon: 0,
    lat: 0,
    dragging: false,
    startX: 0,
    startY: 0,
    startLon: 0,
    startLat: 0,
    pointers: new Map(),
    pinchStart: 0,
    pinchFov: 75,
    lastHeading: -1,
  };

  // 지도 위 시점 표시 (메인 지도 + 뷰어 안 미니맵)
  var CONE_SPAN_DEG = 80;
  var mapViz = { main: null, mini: null, miniMap: null, miniLine: null, miniKey: "", miniNode: "" };

  /* ---------- 유틸 ---------- */

  function toRad(deg) {
    return (deg * Math.PI) / 180;
  }

  function distanceMeters(lat1, lng1, lat2, lng2) {
    var dLat = toRad(lat2 - lat1);
    var dLng = toRad(lng2 - lng1);
    var a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  // 북=0, 동=90, 남=180, 서=270
  function bearingDegrees(lat1, lng1, lat2, lng2) {
    var dLng = toRad(lng2 - lng1);
    var y = Math.sin(dLng) * Math.cos(toRad(lat2));
    var x =
      Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
      Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLng);
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  }

  var ARROWS = ["↑", "↗", "→", "↘", "↓", "↙", "←", "↖"];
  var LABELS = ["북", "북동", "동", "남동", "남", "남서", "서", "북서"];

  function arrowFor(bearing) {
    return ARROWS[Math.round(bearing / 45) % 8];
  }

  function labelFor(bearing) {
    return LABELS[Math.round(bearing / 45) % 8];
  }

  function normalizeNode(node) {
    var lat = Number(node && (node.lat != null ? node.lat : node.latitude));
    var lng = Number(node && (node.lng != null ? node.lng : node.longitude));
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return {
      id: String(node.id != null ? node.id : lat + "," + lng),
      name: node.name || "경로 지점",
      lat: lat,
      lng: lng,
      panorama_url: node.panorama_url || node.panoramaUrl || null,
    };
  }

  function buildPath(route) {
    return ((route && route.path) || []).map(normalizeNode).filter(Boolean);
  }

  function pathKeyOf(path) {
    return path.map(function (node) { return node.id; }).join("|");
  }

  /* ---------- 이미지 로딩 ---------- */

  function loadPanorama(url) {
    if (imageCache.has(url)) return imageCache.get(url);

    var promise = new Promise(function (resolve, reject) {
      var img = new Image();
      img.decoding = "async";
      img.onload = function () { resolve(img); };
      img.onerror = function () {
        imageCache.delete(url);
        reject(new Error("panorama load failed"));
      };
      img.src = url;
    });

    imageCache.set(url, promise);
    while (imageCache.size > IMAGE_CACHE_LIMIT) {
      imageCache.delete(imageCache.keys().next().value);
    }
    return promise;
  }

  // equirectangular 이미지에서 bearing 방향을 잘라 canvas 에 그린다.
  // 이미지 왼쪽 끝이 북쪽이라는 MapService 의 가정을 그대로 따른다.
  function drawDirectionCut(canvas, img, bearing) {
    var ctx = canvas.getContext("2d");
    var cw = canvas.width;
    var ch = canvas.height;
    var srcW = img.naturalWidth;
    var srcH = img.naturalHeight;
    var cutW = srcW * (CUT_FOV_DEG / 360);
    var cutH = cutW * (ch / cw);
    var sy = Math.max(0, Math.min(srcH - cutH, srcH * 0.45 - cutH / 2));
    var sx = (bearing / 360) * srcW - cutW / 2;
    sx = ((sx % srcW) + srcW) % srcW;

    ctx.clearRect(0, 0, cw, ch);
    if (sx + cutW <= srcW) {
      ctx.drawImage(img, sx, sy, cutW, cutH, 0, 0, cw, ch);
    } else {
      var leftW = srcW - sx;
      var leftDw = (cw * leftW) / cutW;
      ctx.drawImage(img, sx, sy, leftW, cutH, 0, 0, leftDw, ch);
      ctx.drawImage(img, 0, sy, cutW - leftW, cutH, leftDw, 0, cw - leftDw, ch);
    }
  }

  /* ---------- 패널 렌더링 ---------- */

  function currentPair() {
    var from = state.path[state.step];
    var to = state.path[state.step + 1];
    return from && to ? { from: from, to: to } : null;
  }

  function render() {
    var pair = currentPair();
    if (!pair) return;

    var token = ++state.renderToken;
    var bearing = bearingDegrees(pair.from.lat, pair.from.lng, pair.to.lat, pair.to.lng);
    state.bearing = bearing;
    var total = state.path.length - 1;

    var pv = previewRefs();
    if (pv) {
      pv.tag.textContent =
        (state.active ? "안내 중 · " : "") +
        (state.step + 1) + " / " + total + " · " + arrowFor(bearing) + " " + labelFor(bearing) + "쪽";
      pv.prev.disabled = state.step <= 0;
      pv.next.disabled = state.step >= total - 1;
    }

    if (!pair.from.panorama_url) {
      setPreview(previewRefs(), "사진 없음");
    } else {
      setPreview(previewRefs(), "불러오는 중...");
      loadPanorama(pair.from.panorama_url).then(
        function (img) {
          if (token !== state.renderToken) return;
          setPreview(previewRefs(), "", img, bearing);
        },
        function () {
          if (token !== state.renderToken) return;
          setPreview(previewRefs(), "사진을 불러올 수 없습니다");
        }
      );
    }

    if (state.overlayOpen) showViewer();
    updateMapViz();
  }

  /* ---------- 지도 위 시점 표시 ---------- */

  function createCone() {
    var el = document.createElement("div");
    el.className = "pano-cone";
    var c = 60;
    var r = 56;
    var half = toRad(CONE_SPAN_DEG / 2);
    var x1 = (c - r * Math.sin(half)).toFixed(1);
    var x2 = (c + r * Math.sin(half)).toFixed(1);
    var y = (c - r * Math.cos(half)).toFixed(1);
    el.innerHTML =
      '<svg width="120" height="120" viewBox="0 0 120 120" aria-hidden="true">' +
      '<path d="M60 60 L' + x1 + " " + y + " A56 56 0 0 1 " + x2 + " " + y +
      ' Z" fill="rgba(124,58,237,0.28)" stroke="rgba(124,58,237,0.9)" stroke-width="1.5"/>' +
      '<circle cx="60" cy="60" r="11" fill="#fff" stroke="#7c3aed" stroke-width="2.5"/>' +
      '<text x="60" y="65" text-anchor="middle" font-size="13">📷</text>' +
      "</svg>";
    return el;
  }

  function placeCone(slot, kmap, node, heading) {
    var viz = mapViz[slot];
    var pos = new kakao.maps.LatLng(node.lat, node.lng);
    if (!viz) {
      var el = createCone();
      var overlay = new kakao.maps.CustomOverlay({
        position: pos,
        content: el,
        xAnchor: 0.5,
        yAnchor: 0.5,
        zIndex: 14,
        clickable: false,
      });
      viz = mapViz[slot] = { el: el, overlay: overlay };
    }
    viz.overlay.setPosition(pos);
    if (viz.overlay.getMap() !== kmap) viz.overlay.setMap(kmap);
    viz.el.style.transform = "rotate(" + heading + "deg)";
  }

  function removeCone(slot) {
    var viz = mapViz[slot];
    if (viz) viz.overlay.setMap(null);
  }

  // 지금 바라보는 방위 (북=0). 전체화면 뷰어가 열려 있으면 뷰어 시점, 아니면 다음 지점 방향.
  function viewHeading() {
    if (state.overlayOpen && viewer.camera) return (((Math.round(viewer.lon) + 90) % 360) + 360) % 360;
    return Math.round(state.bearing);
  }

  function rotateCones(heading) {
    ["main", "mini"].forEach(function (slot) {
      if (mapViz[slot]) mapViz[slot].el.style.transform = "rotate(" + heading + "deg)";
    });
  }

  function updateMiniMap(pair, heading) {
    if (!els.mini || typeof kakao === "undefined") return;
    var pos = new kakao.maps.LatLng(pair.from.lat, pair.from.lng);
    if (!mapViz.miniMap) {
      mapViz.miniMap = new kakao.maps.Map(els.mini, {
        center: pos,
        level: 2,
        draggable: false,
        scrollwheel: false,
        disableDoubleClickZoom: true,
      });
    }
    mapViz.miniMap.relayout();
    if (mapViz.miniKey !== state.pathKey) {
      if (mapViz.miniLine) mapViz.miniLine.setMap(null);
      mapViz.miniLine = new kakao.maps.Polyline({
        map: mapViz.miniMap,
        path: state.path.map(function (node) { return new kakao.maps.LatLng(node.lat, node.lng); }),
        strokeWeight: 4,
        strokeColor: "#2563eb",
        strokeOpacity: 0.7,
      });
      mapViz.miniKey = state.pathKey;
    }
    mapViz.miniMap.setCenter(pos);
    placeCone("mini", mapViz.miniMap, pair.from, heading);
  }

  function updateMapViz() {
    if (typeof kakao === "undefined") return;
    var pair = currentPair();
    var heading = viewHeading();
    var mainMap = typeof map !== "undefined" ? map : null;

    // 안내 중에는 내 위치(파란 점)와 헷갈리지 않도록 메인 지도에는 표시하지 않는다
    if (pair && mainMap && !state.active && previewRefs()) placeCone("main", mainMap, pair.from, heading);
    else removeCone("main");

    if (pair && state.overlayOpen) updateMiniMap(pair, heading);
    viewer.lastHeading = heading;
  }

  /* ---------- 경로 시트 미리보기 (안내 시작 전) ---------- */

  function previewMarkup() {
    return (
      '<div class="pano-preview">' +
      '<button class="pano-preview-thumb" type="button" data-pano="open" aria-label="파노라마 전체화면으로 보기" disabled>' +
      '<canvas width="640" height="224" hidden></canvas>' +
      '<span class="pano-preview-empty">불러오는 중...</span>' +
      "</button>" +
      '<button class="pano-preview-nav" type="button" data-pano="prev" aria-label="이전 지점">‹</button>' +
      '<button class="pano-preview-nav" type="button" data-pano="next" aria-label="다음 지점">›</button>' +
      '<span class="pano-preview-tag"></span>' +
      "</div>"
    );
  }

  function previewRefs() {
    var root = preview.root;
    if (!root || !document.body.contains(root)) return null;
    return {
      canvas: root.querySelector("canvas"),
      empty: root.querySelector(".pano-preview-empty"),
      tag: root.querySelector(".pano-preview-tag"),
      prev: root.querySelector('[data-pano="prev"]'),
      next: root.querySelector('[data-pano="next"]'),
      thumb: root.querySelector('[data-pano="open"]'),
    };
  }

  function setPreview(pv, message, img, bearing) {
    if (!pv) return;
    if (img) {
      drawDirectionCut(pv.canvas, img, bearing);
      pv.canvas.hidden = false;
      pv.empty.hidden = true;
      pv.thumb.disabled = false;
    } else {
      pv.canvas.hidden = true;
      pv.empty.hidden = false;
      pv.empty.textContent = message;
      pv.thumb.disabled = true;
    }
  }

  // 경로 시트 맨 위(.pano-preview-slot)에 파노라마 미리보기를 붙인다.
  // 경로 지점 중 사진이 하나도 없으면 칸을 숨긴다.
  function attachPreview(route) {
    var slot = document.querySelector(".pano-preview-slot");
    preview.root = null;
    if (route) state.route = route;
    if (!slot) {
      if (!state.active) removeCone("main");
      return;
    }

    var path = buildPath(route || state.route);
    var hasPhoto = path.some(function (node) { return node.panorama_url; });
    if (path.length < 2 || !hasPhoto) {
      slot.hidden = true;
      slot.innerHTML = "";
      removeCone("main");
      return;
    }

    var key = pathKeyOf(path);
    if (key !== state.pathKey) {
      state.path = path;
      state.pathKey = key;
      state.step = 0;
      for (var i = 0; i < path.length - 1; i += 1) {
        if (path[i].panorama_url) {
          state.step = i; // 사진이 있는 첫 지점부터 보여준다
          break;
        }
      }
    }

    slot.innerHTML = previewMarkup();
    slot.hidden = false;
    preview.root = slot;
    slot.onclick = function (event) {
      var button = event.target.closest("[data-pano]");
      if (!button || button.disabled) return;
      var action = button.getAttribute("data-pano");
      if (action === "prev") goToStep(state.step - 1, true);
      else if (action === "next") goToStep(state.step + 1, true);
      else if (action === "open") openViewer();
    };
    render();
  }

  function setPath(route) {
    var path = buildPath(route);
    var key = pathKeyOf(path);
    if (key === state.pathKey) return false;
    state.path = path;
    state.pathKey = key;
    state.step = 0;
    return true;
  }

  function goToStep(nextStep, manual) {
    var maxStep = state.path.length - 2;
    var clamped = Math.max(0, Math.min(nextStep, maxStep));
    if (manual) state.manualUntil = Date.now() + MANUAL_HOLD_MS;
    if (clamped === state.step) return;
    state.step = clamped;
    render();

    // 안내 전에 미리보기를 넘겨볼 때는 지도도 그 지점으로 옮겨 준다
    var pair = currentPair();
    if (manual && !state.active && pair && typeof map !== "undefined" && typeof kakao !== "undefined") {
      map.panTo(new kakao.maps.LatLng(pair.from.lat, pair.from.lng));
    }
  }

  /* ---------- script.js 에서 호출하는 API ---------- */

  function start(route) {
    if (window.NavGuide) window.NavGuide.start(route);
    state.active = true;
    state.manualUntil = 0;
    attachPreview(route || state.route);
  }

  function update(location, route) {
    if (window.NavGuide) window.NavGuide.update(location, route);
    if (!state.active) return;

    var changed = false;
    if (route && setPath(route)) {
      state.route = route;
      changed = true;
    }
    if (state.path.length < 2) return;

    // 경로 시트가 다시 그려져 미리보기가 사라졌으면 다시 붙인다
    if (!previewRefs() && document.querySelector(".pano-preview-slot")) {
      attachPreview(route || state.route);
      changed = false;
    }

    var lat = Number(location && location.latitude);
    var lng = Number(location && location.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng) && Date.now() >= state.manualUntil) {
      var maxStep = state.path.length - 2;
      var next = state.step;
      while (next < maxStep) {
        var prev = state.path[next];
        var target = state.path[next + 1];
        // 노드 간격이 짧으면(수 m) 기준 거리를 줄여 여러 지점을 한꺼번에 건너뛰지 않게 한다
        var leg = distanceMeters(prev.lat, prev.lng, target.lat, target.lng);
        var threshold = Math.min(ADVANCE_DISTANCE_M, Math.max(MIN_ADVANCE_M, leg * 0.5));
        if (distanceMeters(lat, lng, target.lat, target.lng) > threshold) break;
        next += 1;
      }
      if (next !== state.step) {
        state.step = next;
        changed = true;
      }
    }

    if (changed) render();
  }

  function stop() {
    if (window.NavGuide) window.NavGuide.stop();
    state.active = false;
    closeViewer();
    if (previewRefs() && currentPair()) render();
    else removeCone("main");
  }

  // 경로 시트가 다시 그려질 때 호출: 안내 중이면 미리보기를 복구하고, 경로가 사라졌으면 지도 표시를 지운다.
  function sync() {
    var slot = document.querySelector(".pano-preview-slot");
    if (!slot) {
      preview.root = null;
      if (!state.active) removeCone("main");
      return;
    }
    if (!slot.firstChild) {
      if (state.active) attachPreview(state.route);
      else removeCone("main");
    }
  }

  /* ---------- 360° 전체화면 뷰어 (Three.js) ---------- */

  function ensureViewer() {
    if (viewer.renderer) return true;
    if (!window.THREE) return false;

    var THREE = window.THREE;
    var canvas = els.viewerCanvas;
    viewer.renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true });
    viewer.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    viewer.scene = new THREE.Scene();
    viewer.camera = new THREE.PerspectiveCamera(75, 1, 0.1, 1000);
    viewer.camera.position.set(0, 0, 0.01);

    var geometry = new THREE.SphereGeometry(500, 60, 40);
    geometry.scale(-1, 1, 1);
    viewer.mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: 0x111111 }));
    viewer.scene.add(viewer.mesh);

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerUp);
    canvas.addEventListener(
      "wheel",
      function (event) {
        event.preventDefault();
        setFov(viewer.camera.fov + event.deltaY * 0.05);
      },
      { passive: false }
    );
    window.addEventListener("resize", resizeViewer);
    return true;
  }

  function setFov(value) {
    viewer.camera.fov = Math.min(110, Math.max(30, value));
    viewer.camera.updateProjectionMatrix();
  }

  function resizeViewer() {
    if (!viewer.renderer || !state.overlayOpen) return;
    var w = els.viewerCanvas.clientWidth;
    var h = els.viewerCanvas.clientHeight;
    if (!w || !h) return;
    viewer.renderer.setSize(w, h, false);
    viewer.camera.aspect = w / h;
    viewer.camera.updateProjectionMatrix();
  }

  function onPointerDown(event) {
    els.viewerCanvas.setPointerCapture(event.pointerId);
    viewer.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (viewer.pointers.size === 1) {
      viewer.dragging = true;
      viewer.startX = event.clientX;
      viewer.startY = event.clientY;
      viewer.startLon = viewer.lon;
      viewer.startLat = viewer.lat;
    } else if (viewer.pointers.size === 2) {
      viewer.dragging = false;
      viewer.pinchStart = pinchDistance();
      viewer.pinchFov = viewer.camera.fov;
    }
  }

  function onPointerMove(event) {
    if (!viewer.pointers.has(event.pointerId)) return;
    viewer.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (viewer.pointers.size === 2 && viewer.pinchStart > 0) {
      setFov(viewer.pinchFov * (viewer.pinchStart / pinchDistance()));
      return;
    }
    if (!viewer.dragging) return;
    viewer.lon = viewer.startLon - (event.clientX - viewer.startX) * 0.2;
    viewer.lat = viewer.startLat + (event.clientY - viewer.startY) * 0.2;
  }

  function onPointerUp(event) {
    viewer.pointers.delete(event.pointerId);
    viewer.dragging = false;
    viewer.pinchStart = 0;
  }

  function pinchDistance() {
    var points = Array.from(viewer.pointers.values());
    if (points.length < 2) return 1;
    return Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y) || 1;
  }

  function renderLoop() {
    viewer.animId = requestAnimationFrame(renderLoop);
    var THREE = window.THREE;
    viewer.lat = Math.max(-85, Math.min(85, viewer.lat));
    var phi = THREE.MathUtils.degToRad(90 - viewer.lat);
    var theta = THREE.MathUtils.degToRad(viewer.lon);
    viewer.camera.lookAt(
      500 * Math.sin(phi) * Math.cos(theta),
      500 * Math.cos(phi),
      500 * Math.sin(phi) * Math.sin(theta)
    );
    viewer.renderer.render(viewer.scene, viewer.camera);

    // 시점이 바뀌면 지도의 부채꼴도 같이 돌린다
    var heading = viewHeading();
    if (heading !== viewer.lastHeading) {
      viewer.lastHeading = heading;
      rotateCones(heading);
    }
  }

  function setViewerNotice(message) {
    els.viewerNotice.hidden = !message;
    els.viewerNotice.textContent = message || "";
  }

  function disposeMaterial() {
    var material = viewer.mesh && viewer.mesh.material;
    if (!material) return;
    if (material.map) material.map.dispose();
    material.dispose();
  }

  function showViewer() {
    var pair = currentPair();
    if (!pair || !ensureViewer()) return;

    var THREE = window.THREE;
    var token = state.renderToken;
    var bearing = bearingDegrees(pair.from.lat, pair.from.lng, pair.to.lat, pair.to.lng);

    els.viewerTitle.textContent = pair.from.name + " → " + pair.to.name;
    els.viewerPrev.disabled = state.step <= 0;
    els.viewerNext.disabled = state.step >= state.path.length - 2;

    // 진행 방향을 바라본 상태로 시작 (MapService 와 같은 보정값)
    viewer.lon = bearing - 90;
    viewer.lat = 0;
    setFov(75);

    disposeMaterial();
    viewer.mesh.material = new THREE.MeshBasicMaterial({ color: 0x1a1a2e });

    if (!pair.from.panorama_url) {
      setViewerNotice("이 지점에는 사진이 없습니다");
      return;
    }

    setViewerNotice("불러오는 중...");
    loadPanorama(pair.from.panorama_url).then(
      function (img) {
        if (!state.overlayOpen || token !== state.renderToken) return;
        var source = img;
        if (img.naturalWidth > MAX_TEXTURE_WIDTH) {
          var scale = MAX_TEXTURE_WIDTH / img.naturalWidth;
          source = document.createElement("canvas");
          source.width = MAX_TEXTURE_WIDTH;
          source.height = Math.round(img.naturalHeight * scale);
          source.getContext("2d").drawImage(img, 0, 0, source.width, source.height);
        }
        var texture = new THREE.Texture(source);
        texture.minFilter = THREE.LinearFilter;
        texture.generateMipmaps = false;
        texture.needsUpdate = true;
        disposeMaterial();
        viewer.mesh.material = new THREE.MeshBasicMaterial({ map: texture });
        setViewerNotice("");
      },
      function () {
        if (!state.overlayOpen || token !== state.renderToken) return;
        setViewerNotice("사진을 불러올 수 없습니다");
      }
    );
  }

  function openViewer() {
    if (!currentPair() || !els.overlay) return;
    if (!window.THREE) {
      window.alert("360° 뷰어를 불러오지 못했습니다. 네트워크 연결을 확인해주세요.");
      return;
    }
    state.overlayOpen = true;
    els.overlay.hidden = false;
    ensureViewer();
    resizeViewer();
    showViewer();
    updateMapViz();
    if (!viewer.animId) renderLoop();
  }

  function closeViewer() {
    state.overlayOpen = false;
    if (els.overlay) els.overlay.hidden = true;
    if (viewer.animId) {
      cancelAnimationFrame(viewer.animId);
      viewer.animId = null;
    }
    disposeMaterial();
    removeCone("mini");
    updateMapViz();
  }

  /* ---------- 초기화 ---------- */

  function init() {
    els.overlay = document.getElementById("panoOverlay");
    if (!els.overlay) return;

    els.viewerCanvas = document.getElementById("panoViewerCanvas");
    els.viewerTitle = document.getElementById("panoViewerTitle");
    els.viewerNotice = document.getElementById("panoViewerNotice");
    els.viewerPrev = document.getElementById("panoViewerPrev");
    els.viewerNext = document.getElementById("panoViewerNext");

    // 전체화면 뷰어 안의 미니맵 (어디를 보는지 표시)
    els.mini = document.createElement("div");
    els.mini.className = "pano-minimap";
    els.overlay.appendChild(els.mini);

    els.viewerPrev.addEventListener("click", function () { goToStep(state.step - 1, true); });
    els.viewerNext.addEventListener("click", function () { goToStep(state.step + 1, true); });
    document.getElementById("panoViewerClose").addEventListener("click", closeViewer);
  }

  window.PanoGuide = { start: start, update: update, stop: stop, attachPreview: attachPreview, sync: sync };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();