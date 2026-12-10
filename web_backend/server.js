console.log("🔥 지금 실행 중인 파일:", __filename);

require("dotenv").config({ path: ".env" });

const express = require("express");
const path = require("path");
const fs = require("fs/promises");
const mysql = require("mysql2/promise");
const { randomBytes, randomUUID, scryptSync, timingSafeEqual } = require("crypto");
const http = require("http");
const { Server: SocketIOServer } = require("socket.io");

const app = express();
const httpServer = http.createServer(app);
const io = new SocketIOServer(httpServer, {
  cors: { origin: "*" },
});
const PORT = process.env.PORT || 3000;
const MAX_NEARBY_ROUTE_TARGET_DISTANCE = 150;
const DATA_DIR = path.join(__dirname, "data");
const ACCESSIBILITY_REPORTS_FILE = path.join(DATA_DIR, "accessibility-reports.json");
const PLACE_ACCESSIBILITY_FILE = path.join(DATA_DIR, "place-accessibility.json");
const MAPSERVICE_PROJECT_DIR = path.resolve(
  process.env.MAPSERVICE_PROJECT_DIR || path.join(__dirname, "mapservice")
);
const MAPSERVICE_ADMIN_DIR = path.join(MAPSERVICE_PROJECT_DIR, "Test", "graphManager2");
const MAPSERVICE_IMAGES_DIR = path.join(MAPSERVICE_PROJECT_DIR, "Test", "images");
const MAPSERVICE_PANORAMAS_DIR = path.join(MAPSERVICE_PROJECT_DIR, "Test", "panoramas");
const KAKAO_MAP_JS_KEY =
  process.env.KAKAO_MAP_KEY ||
  process.env.KAKAO_JAVASCRIPT_KEY ||
  "";

const ORS_API_KEY = process.env.ORS_API_KEY;
const GOOGLE_PLACES_API_KEY =
  process.env.GOOGLE_PLACES_API_KEY || process.env.GOOGLE_MAPS_API_KEY;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const googlePhotoCache = new Map();
const AUTH_USERS_FILE = path.join(DATA_DIR, "auth-users.json");

app.use(express.json({ limit: "8mb" }));

app.use((req, res, next) => {
  console.log("요청 들어옴:", req.method, req.url);
  next();
});

const db = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD || process.env.DB_PASS,
  database: process.env.DB_NAME,
});

const mapServiceDb = mysql.createPool({
  host: process.env.MAPSERVICE_DB_HOST || process.env.DB_HOST,
  port: Number(process.env.MAPSERVICE_DB_PORT || process.env.DB_PORT || 3306),
  user: process.env.MAPSERVICE_DB_USER || process.env.DB_USER,
  password:
    process.env.MAPSERVICE_DB_PASSWORD ||
    process.env.MAPSERVICE_DB_PASS ||
    process.env.DB_PASSWORD ||
    process.env.DB_PASS,
  database: process.env.MAPSERVICE_DB_NAME || "barrier_free_db",
});

// ================= 긴급 도움 요청 (Socket.io) =================

async function ensureEmergencyHelpTable() {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS emergency_help_requests (
      id VARCHAR(36) PRIMARY KEY,
      requester_id VARCHAR(64) NOT NULL,
      requester_name VARCHAR(100),
      lat DOUBLE NOT NULL,
      lng DOUBLE NOT NULL,
      location_label VARCHAR(255),
      mobility_type VARCHAR(32),
      status ENUM('pending', 'accepted', 'declined', 'cancelled', 'completed') NOT NULL DEFAULT 'pending',
      volunteer_id VARCHAR(64),
      volunteer_name VARCHAR(100),
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      accepted_at DATETIME NULL,
      closed_at DATETIME NULL
    )
  `);
}

// userId -> Set of socket.id (한 사용자가 여러 탭/기기로 접속할 수 있어 Set으로 관리)
const userSocketRoom = (userId) => `user:${userId}`;

const HELP_REQUEST_REPLAY_MINUTES = 10;

async function sendRecentPendingHelpRequest(socket, userId) {
  const [rows] = await db.execute(
    `SELECT * FROM emergency_help_requests
     WHERE status = 'pending'
       AND requester_id <> ?
       AND created_at >= NOW() - INTERVAL ${HELP_REQUEST_REPLAY_MINUTES} MINUTE
     ORDER BY created_at DESC
     LIMIT 1`,
    [String(userId)]
  );
  const row = rows[0];
  if (!row) return;

  socket.emit("help:incoming", {
    id: row.id,
    requesterId: row.requester_id,
    requesterName: row.requester_name,
    lat: Number(row.lat),
    lng: Number(row.lng),
    locationLabel: row.location_label,
    mobilityType: row.mobility_type,
    createdAt: new Date(row.created_at).toISOString(),
  });
}

io.on("connection", (socket) => {
  socket.data.userId = null;

  // 로그인한 사용자가 소켓 연결 직후 자신의 개인 room에 join
  socket.on("auth:register", ({ userId, nickname } = {}) => {
    if (!userId) return;
    socket.data.userId = userId;
    socket.data.nickname = nickname || null;
    socket.join(userSocketRoom(userId));

    // 요청이 나간 뒤에 접속한 사용자도 최근 대기 중인 요청을 받을 수 있게 다시 보내 준다.
    sendRecentPendingHelpRequest(socket, userId).catch((error) =>
      console.error("대기 중인 도움 요청 전달 실패:", error)
    );
  });

  // 1) 도움 요청 생성 (요청자 -> 서버 -> 주변에 있는 모든 로그인 사용자)
  socket.on("help:request", async (payload = {}, ack) => {
    try {
      const id = payload.id || randomUUID();
      const requesterId = String(payload.requesterId || socket.data.userId || "");
      if (!requesterId) throw new Error("requesterId가 없습니다.");

      const record = {
        id,
        requester_id: requesterId,
        requester_name: payload.requesterName || "익명",
        lat: Number(payload.lat),
        lng: Number(payload.lng),
        location_label: payload.locationLabel || "",
        mobility_type: payload.mobilityType || "walking",
      };

      await db.execute(
        `INSERT INTO emergency_help_requests
          (id, requester_id, requester_name, lat, lng, location_label, mobility_type, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
        [
          record.id,
          record.requester_id,
          record.requester_name,
          record.lat,
          record.lng,
          record.location_label,
          record.mobility_type,
        ]
      );

      // 요청자 본인을 제외한 현재 접속 중인 모든 사용자에게 실시간 전달
      socket.broadcast.emit("help:incoming", {
        id: record.id,
        requesterId: record.requester_id,
        requesterName: record.requester_name,
        lat: record.lat,
        lng: record.lng,
        locationLabel: record.location_label,
        mobilityType: record.mobility_type,
        createdAt: new Date().toISOString(),
      });

      // 요청자 본인 계정을 뺀, 지금 접속해 있는 로그인 사용자 수 (0이면 화면에 안내)
      const onlineSockets = await io.fetchSockets();
      const recipients = new Set(
        onlineSockets
          .map((s) => s.data.userId)
          .filter((uid) => uid && String(uid) !== requesterId)
          .map(String)
      ).size;

      if (typeof ack === "function") ack({ ok: true, id: record.id, recipients });
    } catch (error) {
      console.error("help:request 처리 실패:", error);
      if (typeof ack === "function") {
        ack({ ok: false, error: error.message || "요청 처리 중 오류가 발생했습니다." });
      }
    }
  });

  // 2) 봉사자가 요청을 수락
  socket.on("help:accept", async ({ requestId, volunteerId, volunteerName } = {}, ack) => {
    try {
      const [rows] = await db.execute(
        `SELECT * FROM emergency_help_requests WHERE id = ?`,
        [requestId]
      );
      const request = rows[0];
      if (!request) throw new Error("요청을 찾을 수 없습니다.");
      if (request.status !== "pending") {
        if (typeof ack === "function") ack({ ok: false, error: "이미 처리된 요청입니다." });
        return;
      }

      await db.execute(
        `UPDATE emergency_help_requests
         SET status = 'accepted', volunteer_id = ?, volunteer_name = ?, accepted_at = NOW()
         WHERE id = ?`,
        [volunteerId || null, volunteerName || null, requestId]
      );

      socket.join(userSocketRoom(volunteerId));

      // 요청자에게 수락 알림
      io.to(userSocketRoom(request.requester_id)).emit("help:accepted", {
        id: requestId,
        volunteerId,
        volunteerName: volunteerName || "봉사자",
      });

      // 다른 봉사자들에게는 이 요청이 마감됐음을 알려 목록/알림에서 지우게 함
      socket.broadcast.emit("help:closed", { id: requestId, reason: "accepted" });

      if (typeof ack === "function") ack({ ok: true });
    } catch (error) {
      console.error("help:accept 처리 실패:", error);
      if (typeof ack === "function") {
        ack({ ok: false, error: error.message || "수락 처리 중 오류가 발생했습니다." });
      }
    }
  });

  // 3) 요청자가 요청을 취소
  socket.on("help:cancel", async ({ requestId } = {}, ack) => {
    try {
      await db.execute(
        `UPDATE emergency_help_requests
         SET status = 'cancelled', closed_at = NOW()
         WHERE id = ? AND status = 'pending'`,
        [requestId]
      );
      socket.broadcast.emit("help:closed", { id: requestId, reason: "cancelled" });
      if (typeof ack === "function") ack({ ok: true });
    } catch (error) {
      console.error("help:cancel 처리 실패:", error);
      if (typeof ack === "function") ack({ ok: false, error: error.message });
    }
  });

  // 4) 매칭 성사 이후 실시간 위치 공유 (양방향 중계)
  socket.on("help:location", ({ targetUserId, requestId, lat, lng } = {}) => {
    if (!targetUserId) return;
    io.to(userSocketRoom(targetUserId)).emit("help:location", {
      requestId,
      lat,
      lng,
      fromUserId: socket.data.userId,
    });
  });

  // 5) 매칭 성사 이후 간단한 메시지 전달
  socket.on("help:message", ({ targetUserId, requestId, text } = {}) => {
    if (!targetUserId || !text) return;
    io.to(userSocketRoom(targetUserId)).emit("help:message", {
      requestId,
      text: String(text).slice(0, 500),
      fromUserId: socket.data.userId,
      sentAt: new Date().toISOString(),
    });
  });
});

// ================= 접근성 제보 (관리자 승인) =================

async function ensureAccessibilityReportsTable() {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS accessibility_reports (
      id VARCHAR(36) PRIMARY KEY,
      reporter_id VARCHAR(64),
      reporter_name VARCHAR(100),
      place_name VARCHAR(255),
      address VARCHAR(255),
      lat DOUBLE,
      lng DOUBLE,
      type VARCHAR(64),
      slope VARCHAR(16),
      wheelchair_access VARCHAR(32),
      detail TEXT,
      image_data LONGTEXT,
      status ENUM('pending', 'approved', 'rejected') NOT NULL DEFAULT 'pending',
      reviewed_by VARCHAR(64),
      reviewed_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

// 이 프로젝트는 토큰을 서버에서 검증하지 않는 구조라(로그인 시 매번 새로 발급되는 임시 문자열),
// 관리자 여부도 클라이언트가 넘겨준 userId를 auth-users.json에서 조회해 판단한다.
// (실서비스라면 세션/JWT 검증이 필요하지만, 지금 로그인 구조 전체가 그렇지 않아 다른 API들과 동일한 신뢰 수준을 맞춘 것)
async function isAdminUser(userId) {
  if (!userId) return false;
  const users = await readAuthUsers();
  const user = users.find((item) => item.id === userId);
  return Boolean(user && String(user.userType || "").toLowerCase() === "admin");
}

function reportRowToJson(row) {
  return {
    id: row.id,
    reporterId: row.reporter_id,
    reporterName: row.reporter_name,
    placeName: row.place_name,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    type: row.type,
    slope: row.slope,
    wheelchairAccess: row.wheelchair_access,
    detail: row.detail,
    imageData: row.image_data,
    status: row.status,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
  };
}

async function handleListAccessibilityReports(req, res) {
  try {
    const status = String(req.query.status || "approved");

    if (status === "pending" || status === "all") {
      const isAdmin = await isAdminUser(req.query.adminId);
      if (!isAdmin) {
        return res.status(403).json({ ok: false, error: "관리자만 조회할 수 있습니다." });
      }
    }

    const [rows] =
      status === "all"
        ? await db.execute(`SELECT * FROM accessibility_reports ORDER BY created_at DESC`)
        : await db.execute(
            `SELECT * FROM accessibility_reports WHERE status = ? ORDER BY created_at DESC`,
            [status]
          );

    return res.json({ ok: true, reports: rows.map(reportRowToJson) });
  } catch (error) {
    console.error("접근성 제보 목록 조회 실패:", error);
    return res.status(500).json({ ok: false, error: "제보 목록을 불러오지 못했습니다." });
  }
}

async function handleReviewAccessibilityReport(req, res, nextStatus) {
  try {
    const { id } = req.params;
    const adminId = req.body.adminId;

    const isAdmin = await isAdminUser(adminId);
    if (!isAdmin) {
      return res.status(403).json({ ok: false, error: "관리자만 처리할 수 있습니다." });
    }

    const [result] = await db.execute(
      `UPDATE accessibility_reports
       SET status = ?, reviewed_by = ?, reviewed_at = NOW()
       WHERE id = ? AND status = 'pending'`,
      [nextStatus, adminId, id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ ok: false, error: "이미 처리됐거나 존재하지 않는 제보입니다." });
    }

    return res.json({ ok: true });
  } catch (error) {
    console.error("접근성 제보 처리 실패:", error);
    return res.status(500).json({ ok: false, error: "처리 중 오류가 발생했습니다." });
  }
}

function uuidToBuffer(uuid) {
  return Buffer.from(uuid.replace(/-/g, ""), "hex");
}

async function sendConfiguredHtml(res, filename) {
  try {
    const html = await fs.readFile(path.join(__dirname, filename), "utf8");
    res.type("html").send(html.replace(/__KAKAO_KEY__/g, KAKAO_MAP_JS_KEY));
  } catch (error) {
    res.status(500).send(`Page load failed: ${error.message}`);
  }
}

app.get(["/", "/index.html"], (req, res) => sendConfiguredHtml(res, "index.html"));
app.get("/report.html", (req, res) => sendConfiguredHtml(res, "report.html"));

app.use(express.static(__dirname));

app.use("/map-admin", express.static(MAPSERVICE_ADMIN_DIR));
app.use("/images", express.static(MAPSERVICE_IMAGES_DIR));
app.use("/panoramas", express.static(MAPSERVICE_PANORAMAS_DIR));
app.use("/panoramas", express.static(path.join(MAPSERVICE_PROJECT_DIR, "Test", "panoramas")));

app.get("/admin", async (req, res) => {
  try {
    let html = await fs.readFile(
      path.join(MAPSERVICE_ADMIN_DIR, "graphManager2.html"),
      "utf-8"
    );

    html = html
      .replace(/href="graphManager2\.css"/g, 'href="/map-admin/graphManager2.css"')
      .replace(/src="graphManager2\.js"/g, 'src="/map-admin/graphManager2.js"')
      .replace(/src="adminPanel\.js"/g, 'src="/map-admin/adminPanel.js"')
      .replace(/__KAKAO_KEY__/g, KAKAO_MAP_JS_KEY);

    res.type("html").send(html);
  } catch (error) {
    res.status(500).send(`Admin page load failed: ${error.message}`);
  }
});

// ================= 테스트 API =================

app.get("/api/test", (req, res) => {
  res.json({
    ok: true,
    message: "API 연결 성공!",
  });
});

async function readAuthUsers() {
  try {
    const raw = await fs.readFile(AUTH_USERS_FILE, "utf8");
    const users = JSON.parse(raw);
    return Array.isArray(users) ? users : [];
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function writeAuthUsers(users) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(AUTH_USERS_FILE, JSON.stringify(users, null, 2), "utf8");
}

function publicAuthUser(user) {
  return {
    id: user.id,
    email: user.email,
    nickname: user.nickname || user.email.split("@")[0],
    userType: user.userType || "Requester",
    provider: user.provider || "email",
  };
}

function createAuthResult(user) {
  return {
    ok: true,
    token: randomBytes(32).toString("hex"),
    user: publicAuthUser(user),
  };
}

function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  return {
    salt,
    passwordHash: scryptSync(password, salt, 64).toString("hex"),
  };
}

function passwordMatches(password, user) {
  if (!user.salt || !user.passwordHash) return false;
  const actual = scryptSync(password, user.salt, 64);
  const expected = Buffer.from(user.passwordHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

app.post("/api/auth/signup", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const nickname = String(req.body.nickname || "").trim();

    if (!/^\S+@\S+\.\S+$/.test(email)) {
      return res.status(400).json({ ok: false, error: "올바른 이메일 주소를 입력해주세요." });
    }
    if (password.length < 6) {
      return res.status(400).json({ ok: false, error: "비밀번호는 6자 이상이어야 합니다." });
    }
    if (!nickname) {
      return res.status(400).json({ ok: false, error: "닉네임을 입력해주세요." });
    }

    const users = await readAuthUsers();
    if (users.some((user) => user.email === email)) {
      return res.status(409).json({ ok: false, error: "이미 가입된 이메일입니다." });
    }

    const user = {
      id: randomUUID(),
      email,
      nickname,
      userType: req.body.userType || "Requester",
      provider: "email",
      ...hashPassword(password),
    };
    users.push(user);
    await writeAuthUsers(users);
    return res.status(201).json(createAuthResult(user));
  } catch (error) {
    console.error("회원가입 실패:", error);
    return res.status(500).json({ ok: false, error: "회원가입 처리 중 오류가 발생했습니다." });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const users = await readAuthUsers();
    const user = users.find((item) => item.email === email && item.provider === "email");

    if (!user || !passwordMatches(password, user)) {
      return res.status(401).json({ ok: false, error: "이메일 또는 비밀번호가 올바르지 않습니다." });
    }
    return res.json(createAuthResult(user));
  } catch (error) {
    console.error("로그인 실패:", error);
    return res.status(500).json({ ok: false, error: "로그인 처리 중 오류가 발생했습니다." });
  }
});

app.get("/api/auth/google-client-id", (req, res) => {
  res.json({ ok: true, clientId: GOOGLE_CLIENT_ID });
});

app.post("/api/auth/google", async (req, res) => {
  try {
    const accessToken = String(req.body.accessToken || "");
    const idToken = String(req.body.idToken || "");
    if (!GOOGLE_CLIENT_ID || (!accessToken && !idToken)) {
      return res.status(503).json({ ok: false, error: "Google 로그인이 설정되지 않았습니다." });
    }

    const response = idToken
      ? await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`)
      : await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
    const profile = await response.json();
    if (
      !response.ok ||
      !profile.email ||
      (idToken && profile.aud !== GOOGLE_CLIENT_ID) ||
      (idToken && String(profile.email_verified) !== "true")
    ) {
      return res.status(401).json({ ok: false, error: "Google 계정을 확인할 수 없습니다." });
    }

    const email = String(profile.email).toLowerCase();
    const users = await readAuthUsers();
    let user = users.find((item) => item.email === email);
    if (!user) {
      user = {
        id: randomUUID(),
        email,
        nickname: profile.name || email.split("@")[0],
        userType: req.body.userType || "Requester",
        provider: "google",
        providerUserId: profile.sub,
      };
      users.push(user);
      await writeAuthUsers(users);
    }
    return res.json(createAuthResult(user));
  } catch (error) {
    console.error("Google 로그인 실패:", error);
    return res.status(500).json({ ok: false, error: "Google 로그인 처리 중 오류가 발생했습니다." });
  }
});

// ================= 테스트 사용자 생성 API =================

app.post("/api/test-users", async (req, res) => {
  try {
    const { email, nickname, provider, providerUserId } = req.body;

    if (!email || !provider || !providerUserId) {
      return res.status(400).json({
        ok: false,
        error: "email, provider, providerUserId가 필요합니다.",
      });
    }

    const userId = randomUUID();

    await db.execute(
      `
      INSERT INTO users (id, email, nickname)
      VALUES (?, ?, ?)
      `,
      [uuidToBuffer(userId), email, nickname || null]
    );

    await db.execute(
      `
      INSERT INTO user_auth_providers
        (user_id, provider, provider_user_id, provider_email)
      VALUES (?, ?, ?, ?)
      `,
      [uuidToBuffer(userId), provider, providerUserId, email]
    );

    res.json({
      ok: true,
      user: {
        id: userId,
        email,
        nickname,
        provider,
      },
    });
  } catch (error) {
    console.error("사용자 생성 실패:", error);

    res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
});

// ================= ORS 경로 API =================

app.get("/api/walking-route", async (req, res) => {
  try {
    const origin = {
      x: req.query.ox,
      y: req.query.oy,
    };

    const destination = {
      x: req.query.dx,
      y: req.query.dy,
    };

    if (!origin.x || !origin.y || !destination.x || !destination.y) {
      return res.status(400).json({
        ok: false,
        error: "ox, oy, dx, dy 값이 필요합니다.",
      });
    }

    const routeData = await fetchWalkingRouteFromORS(origin, destination);
    const coords = routeData.features[0].geometry.coordinates;

    const routePath = coords.map(([lng, lat]) => ({
      lat,
      lng,
    }));

    let hitZones = [];

    try {
      const dangerZones = normalizeDangerZones(await fetchApprovedDangerReports());
      hitZones = findDangerZonesOnRoute(routePath, dangerZones);
    } catch (err) {
      console.warn("MapService 생략:", err.message);
    }

    res.json({
      ok: true,
      summary: {
        distance: routeData.features[0].properties.summary.distance,
        duration: routeData.features[0].properties.summary.duration,
      },
      path: routePath,
      dangerZones: hitZones,
      dangerCount: hitZones.length,
    });
  } catch (err) {
    console.error("ORS 경로 오류:", err);

    res.status(500).json({
      ok: false,
      error: err.message,
    });
  }
});

app.get("/api/weather", async (req, res) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);

    if (Number.isNaN(lat) || Number.isNaN(lng)) {
      return res.status(400).json({
        ok: false,
        error: "lat, lng 값이 필요합니다.",
      });
    }

    const weatherUrl = new URL("https://api.open-meteo.com/v1/forecast");
    weatherUrl.searchParams.set("latitude", String(lat));
    weatherUrl.searchParams.set("longitude", String(lng));
    weatherUrl.searchParams.set(
      "current",
      [
        "temperature_2m",
        "apparent_temperature",
        "precipitation",
        "rain",
        "snowfall",
        "weather_code",
        "wind_speed_10m",
      ].join(",")
    );
    weatherUrl.searchParams.set(
      "daily",
      [
        "temperature_2m_max",
        "temperature_2m_min",
        "precipitation_probability_max",
        "precipitation_sum",
      ].join(",")
    );
    weatherUrl.searchParams.set("forecast_days", "1");
    weatherUrl.searchParams.set("timezone", "auto");

    const response = await fetch(weatherUrl);
    const text = await response.text();

    if (!response.ok) {
      return res.status(response.status).json({
        ok: false,
        error: text,
      });
    }

    const data = JSON.parse(text);
    const current = data.current || {};
    const daily = data.daily || {};
    const code = Number(current.weather_code);

    res.json({
      ok: true,
      weather: {
        temperature: roundWeatherValue(current.temperature_2m),
        apparentTemperature: roundWeatherValue(current.apparent_temperature),
        windSpeed: roundWeatherValue(current.wind_speed_10m),
        precipitation: roundWeatherValue(current.precipitation),
        rain: roundWeatherValue(current.rain),
        snowfall: roundWeatherValue(current.snowfall),
        precipitationProbability: daily.precipitation_probability_max?.[0] ?? null,
        temperatureMax: roundWeatherValue(daily.temperature_2m_max?.[0]),
        temperatureMin: roundWeatherValue(daily.temperature_2m_min?.[0]),
        code,
        label: weatherCodeLabel(code),
        icon: weatherCodeIcon(code),
        time: current.time || null,
      },
    });
  } catch (err) {
    console.error("Open-Meteo weather error:", err);
    res.status(500).json({
      ok: false,
      error: err.message,
    });
  }
});

function buildAvoidPolygons(zones) {
  const polygons = zones.map((zone) => {
    const half = Number(zone.radius || 20) + 3;
    const dLat = half / 111320;
    const dLng = half / (111320 * Math.cos((zone.lat * Math.PI) / 180));
    const west = zone.lng - dLng;
    const east = zone.lng + dLng;
    const south = zone.lat - dLat;
    const north = zone.lat + dLat;
    return [[[west, south], [east, south], [east, north], [west, north], [west, south]]];
  });
  return { type: "MultiPolygon", coordinates: polygons };
}

async function fetchWalkingRouteFromORS(origin, destination, { avoidZones = [] } = {}) {
  if (!ORS_API_KEY) {
    throw new Error("ORS_API_KEY가 .env에 설정되지 않았습니다.");
  }

  const response = await fetch(
    "https://api.heigit.org/openrouteservice/v2/directions/foot-walking/geojson",
    {
      method: "POST",
      headers: {
        Authorization: ORS_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        coordinates: [
          [Number(origin.x), Number(origin.y)],
          [Number(destination.x), Number(destination.y)],
        ],
        ...(avoidZones.length ? { options: { avoid_polygons: buildAvoidPolygons(avoidZones) } } : {}),
      }),
    }
  );

  const text = await response.text();

  if (!response.ok) {
    throw new Error(text);
  }

  return JSON.parse(text);
}

// ================= 배리어프리 키오스크 API =================

function makeOrsRoute(id, title, routeData, ctx) {
  const feature = routeData.features?.[0];
  const coords = feature?.geometry?.coordinates || [];
  const summary = feature?.properties?.summary || {};
  const dense = densifyRoutePath(coords.map(([lng, lat]) => ({ lat, lng })));
  const path = dense.map((point, index) => ({
    id: `ors-${index}`,
    name:
      index === 0
        ? ctx.startName || "출발지"
        : index === dense.length - 1
          ? ctx.destinationName || "목적지"
          : "도보 경로",
    lat: point.lat,
    lng: point.lng,
    type: "path",
  }));

  const featureNodes = ctx.graphData
    ? collectRouteFeatureNodes(path, ctx.graphData, ROUTE_FEATURE_RADIUS_M)
    : [];

  const route = {
    id,
    title,
    distance: Math.round(Number(summary.distance || 0)),
    duration: Math.max(1, Math.ceil(Number(summary.duration || 0) / 60)),
    features: countRouteFeatures(featureNodes),
    path,
  };

  return finalizeRoute(route, ctx.zones, featureNodes);
}

async function buildOrsAccessRoute(startName, destinationName, startPoint, destinationPoint) {
  const zones = normalizeDangerZones(await fetchApprovedDangerReports());
  let graphData = null;

  try {
    graphData = await loadMapServiceGraph();
  } catch (err) {
    console.warn("MapService 경로 시설 개수 조회 실패:", err.message);
  }

  const ctx = { startName, destinationName, graphData, zones };
  const origin = { x: startPoint.lng, y: startPoint.lat };
  const destination = { x: destinationPoint.lng, y: destinationPoint.lat };

  const baseData = await fetchWalkingRouteFromORS(origin, destination);
  const baseRoute = makeOrsRoute("walking", "도보 경로", baseData, ctx);
  let routes = [baseRoute];

  // 승인된 위험 제보 구역을 지나가면, 그 구역을 피하는 경로를 추천 경로로 먼저 보여준다.
  if (baseRoute.dangerZones.length) {
    const avoidZones = baseRoute.dangerZones.filter(
      (zone) =>
        getDistance(startPoint.lat, startPoint.lng, zone.lat, zone.lng) > zone.radius + 5 &&
        getDistance(destinationPoint.lat, destinationPoint.lng, zone.lat, zone.lng) > zone.radius + 5
    );

    if (avoidZones.length) {
      try {
        const avoidData = await fetchWalkingRouteFromORS(origin, destination, { avoidZones });
        const avoidRoute = makeOrsRoute("accessible", "추천 경로 (위험 구간 우회)", avoidData, ctx);
        const hitsFewer = avoidRoute.dangerZones.length < baseRoute.dangerZones.length;
        const notTooLong = avoidRoute.distance <= baseRoute.distance * 1.8 + 100;

        if (hitsFewer && notTooLong) {
          baseRoute.id = "shortest";
          baseRoute.title = "최단 경로";
          routes = [avoidRoute, baseRoute];
        }
      } catch (err) {
        console.warn("위험 구간 우회 경로 조회 실패:", err.message);
      }
    }
  }

  return {
    ok: true,
    source: "ors",
    start: {
      id: "ors-start",
      name: startName || "출발지",
      lat: startPoint.lat,
      lng: startPoint.lng,
    },
    destination: {
      id: "ors-destination",
      name: destinationName || "목적지",
      lat: destinationPoint.lat,
      lng: destinationPoint.lng,
    },
    routes,
  };
}


app.get("/api/barrier-free-kiosks", async (req, res) => {
  try {
    const apiUrl = process.env.KIOSK_API_URL;
    const apiKey = process.env.KIOSK_API_KEY;

    if (!apiUrl || !apiKey) {
      return res.status(500).json({
        ok: false,
        error: "KIOSK_API_URL 또는 KIOSK_API_KEY가 .env에 설정되지 않았습니다.",
      });
    }

    const url = new URL(apiUrl);
    url.searchParams.set("query", req.query.query || "서울특별시");
    url.searchParams.set("keyword", req.query.keyword || "");
    url.searchParams.set("page", req.query.page || "1");
    url.searchParams.set("size", req.query.size || "100");

    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json;charset=UTF-8",
      },
    });

    const text = await response.text();

    if (!response.ok) {
      return res.status(response.status).json({
        ok: false,
        error: text,
      });
    }

    const raw = JSON.parse(text);

    res.json({
      ok: true,
      totalCount: raw.kioskTotalCount || 0,
      items: normalizeKioskItems(raw.kioskList || []),
    });
  } catch (error) {
    console.error("배리어프리 키오스크 API 오류:", error);

    res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
});

function normalizeKioskItems(list) {
  return list
    .map((item) => ({
      name: item.kioskName || "배리어프리 키오스크",
      locationName: item.locationName || "",
      categoryMain: item.categoryMain || item.catergoryMain || "",
      categorySub: item.categorySub || "",
      address: item.roadFullAddr || "",
      lng: Number(item.xLong),
      lat: Number(item.yLat),
      accessType: item.accessType || "",
      raw: item,
    }))
    .filter((item) => !Number.isNaN(item.lat) && !Number.isNaN(item.lng));
}

// ================= 택시 승강장 API =================

app.get("/api/taxi-stands", async (req, res) => {
  try {
    const apiUrl = process.env.TAXI_STAND_API_URL;
    const serviceKey = process.env.DATA_GO_KR_SERVICE_KEY;

    if (!apiUrl || !serviceKey) {
      return res.status(500).json({
        ok: false,
        error: "TAXI_STAND_API_URL 또는 DATA_GO_KR_SERVICE_KEY가 .env에 없습니다.",
      });
    }

    const url = new URL(apiUrl);
    url.searchParams.set("serviceKey", serviceKey);
    url.searchParams.set("pageNo", req.query.pageNo || "1");
    url.searchParams.set("numOfRows", req.query.numOfRows || "100");
    url.searchParams.set("type", "json");

    if (req.query.ctpv) {
      url.searchParams.set("CTPV_NM", req.query.ctpv);
    }

    if (req.query.sgg) {
      url.searchParams.set("SGG_NM", req.query.sgg);
    }

    const response = await fetch(url);
    const text = await response.text();

    if (!response.ok) {
      return res.status(response.status).json({
        ok: false,
        error: text,
      });
    }

    const raw = JSON.parse(text);
    const items = raw.response?.body?.items?.item || [];

    res.json({
      ok: true,
      totalCount: raw.response?.body?.totalCount || 0,
      items: normalizeTaxiStandItems(Array.isArray(items) ? items : [items]),
    });
  } catch (error) {
    console.error("택시 승강장 API 오류:", error);

    res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
});

function normalizeTaxiStandItems(items) {
  return items.map((item) => ({
    id: item.MNG_NO || "",
    name: item.DTL_PSTN || "택시 승강장",
    sido: item.CTPV_NM || "",
    sigungu: item.SGG_NM || "",
    roadAddress: item.LCTN_ROAD_NM_ADDR || "",
    lotAddress: item.LCTN_LOTNO_ADDR || "",
    parkingCount: item.TAX_EXCLS_SCPLC_CNT || "",
    date: item.DATA_CRTR_YMD || "",
    raw: item,
  }));
}

// ================= 위험구간 옵션 기능 =================

const MAPSERVICE_BASE_URL =
  process.env.MAPSERVICE_BASE_URL || "http://localhost:8080";

const MAPSERVICE_REPORTS_ENDPOINT =
  process.env.MAPSERVICE_REPORTS_ENDPOINT || "/api/reports";

const MAPSERVICE_ACCESSIBILITY_REPORTS_ENDPOINT =
  process.env.MAPSERVICE_ACCESSIBILITY_REPORTS_ENDPOINT || "";

const MAPSERVICE_PLACE_ACCESSIBILITY_ENDPOINT =
  process.env.MAPSERVICE_PLACE_ACCESSIBILITY_ENDPOINT || "";

async function handlePlacePhoto(req, res) {
  try {
    const id = String(req.query.id || "").trim();
    const name = String(req.query.name || "").trim();
    const address = String(req.query.address || "").trim();
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const maxWidthPx = clampNumber(req.query.maxWidthPx, 160, 800, 360);

    if (!name) {
      return res.status(400).json({
        ok: false,
        error: "name is required.",
      });
    }

    const databasePhotos = await findMapServicePlacePhotos(id, name);
    // 팀이 MapService에 직접 수집한 사진이 있으면 그것만 대표 사진으로 쓰고,
    // Google 장소 사진은 수집한 사진이 하나도 없을 때만 대체용으로 불러온다.
    if (databasePhotos.length || !GOOGLE_PLACES_API_KEY) {
      return res.json({
        ok: true,
        photoUri: databasePhotos[0]?.photoUri || null,
        photos: databasePhotos,
        attributions: [],
      });
    }

    const cacheKey = [
      name,
      address,
      Number.isNaN(lat) ? "" : lat.toFixed(5),
      Number.isNaN(lng) ? "" : lng.toFixed(5),
      maxWidthPx,
    ].join("|");

    if (googlePhotoCache.has(cacheKey)) {
      const cached = googlePhotoCache.get(cacheKey);
      return res.json({
        ...cached,
        photoUri: cached.photoUri || databasePhotos[0]?.photoUri || null,
        photos: [...(cached.photos || []), ...databasePhotos],
      });
    }

    const textQuery = [name, address].filter(Boolean).join(" ");
    const searchBody = {
      textQuery,
      languageCode: "ko",
      maxResultCount: 1,
    };

    if (!Number.isNaN(lat) && !Number.isNaN(lng)) {
      searchBody.locationBias = {
        circle: {
          center: {
            latitude: lat,
            longitude: lng,
          },
          radius: 120,
        },
      };
    }

    const searchResponse = await fetch(
      "https://places.googleapis.com/v1/places:searchText",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": GOOGLE_PLACES_API_KEY,
          "X-Goog-FieldMask":
            "places.id,places.displayName,places.photos,places.formattedAddress",
        },
        body: JSON.stringify(searchBody),
      }
    );
    const searchText = await searchResponse.text();

    if (!searchResponse.ok) {
      return res.status(searchResponse.status).json({
        ok: false,
        error: searchText,
      });
    }

    const searchData = JSON.parse(searchText);
    const place = searchData.places?.[0];
    const googlePhotos = place?.photos?.slice(0, 5) || [];

    if (!googlePhotos.length) {
      const emptyResult = { ok: true, photoUri: null, photos: [], attributions: [] };
      googlePhotoCache.set(cacheKey, emptyResult);
      return res.json({
        ...emptyResult,
        photoUri: databasePhotos[0]?.photoUri || null,
        photos: databasePhotos,
      });
    }

    const resolvedGooglePhotos = (
      await Promise.all(googlePhotos.map(async (photo) => {
        const photoUrl = new URL(`https://places.googleapis.com/v1/${photo.name}/media`);
        photoUrl.searchParams.set("maxWidthPx", String(maxWidthPx));
        photoUrl.searchParams.set("skipHttpRedirect", "true");
        photoUrl.searchParams.set("key", GOOGLE_PLACES_API_KEY);
        const photoResponse = await fetch(photoUrl);
        if (!photoResponse.ok) return null;
        const photoData = await photoResponse.json();
        return {
          photoUri: photoData.photoUri || null,
          source: "google",
          label: "Google 장소 사진",
          attributions: photo.authorAttributions || [],
        };
      }))
    ).filter((photo) => photo?.photoUri);

    const result = {
      ok: true,
      photoUri: resolvedGooglePhotos[0]?.photoUri || null,
      photos: resolvedGooglePhotos,
      attributions: resolvedGooglePhotos[0]?.attributions || [],
      place: {
        id: place.id,
        name: place.displayName?.text || name,
        address: place.formattedAddress || address,
      },
    };

    googlePhotoCache.set(cacheKey, result);
    return res.json({
      ...result,
      photoUri: result.photoUri || databasePhotos[0]?.photoUri || null,
      photos: [...resolvedGooglePhotos, ...databasePhotos],
    });
  } catch (error) {
    console.error("Google place photo error:", error);
    return res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
}

async function findMapServicePlacePhotos(id, rawName) {
  try {
    const poiId = String(id || "").trim();
    const baseName = String(rawName || "")
      .split("_")[0]
      .replace(/한양여자대학교|한양여대/g, "")
      .trim();

    // 1) ID로 정확히 찾는다: 이 POI 자신 → 이 입구의 건물 / 이 건물의 입구들.
    // 2) 이름은 비어 있지 않을 때만 "건물명" 또는 "건물명_..." 으로 정확히 맞춘다.
    //    (예전에는 "한양여자대학교_정문"처럼 이름이 비게 되면 LIKE '%%'로 아무 POI 사진이나 가져왔다.)
    const conditions = [];
    const params = [];
    if (poiId) {
      conditions.push(
        "p.poi_id = ?",
        "p.poi_id COLLATE utf8mb4_unicode_ci IN (SELECT building_poi_id FROM building_entrance WHERE entrance_poi_id = ?)",
        "p.poi_id COLLATE utf8mb4_unicode_ci IN (SELECT entrance_poi_id FROM building_entrance WHERE building_poi_id = ?)"
      );
      params.push(poiId, poiId, poiId);
    }
    if (baseName) {
      conditions.push("p.poi_name = ?", "p.poi_name LIKE ?");
      params.push(baseName, `${baseName.replace(/[\\%_]/g, "\\$&")}\\_%`);
    }
    if (!conditions.length) return [];

    const [rows] = await mapServiceDb.execute(
      `
      SELECT DISTINCT p.poi_id, p.poi_name, p.poi_type, p.photo_url
      FROM poi p
      WHERE ${conditions.map((condition) => `(${condition})`).join(" OR ")}
      ORDER BY
        CASE WHEN p.poi_id = ? THEN 0 ELSE 1 END,
        CASE WHEN p.poi_type = 'building' THEN 0 WHEN p.poi_type = 'entrance' THEN 1 ELSE 2 END,
        p.poi_name
      LIMIT 12
      `,
      [...params, poiId]
    );

    const seen = new Set();
    const photos = await Promise.all(rows.map(async (row) => {
      let photoUri = normalizeMapServicePhotoUrl(row.photo_url);
      if (!photoUri) {
        const inferredName = `node_${row.poi_id}.jpg`;
        try {
          await fs.access(path.join(MAPSERVICE_PANORAMAS_DIR, inferredName));
          photoUri = `/panoramas/${inferredName}`;
        } catch {
          return null;
        }
      }
      return {
        photoUri,
        source: "mapservice",
        label: row.poi_type === "entrance" ? `${row.poi_name} 입구` : row.poi_name,
        attributions: [],
      };
    }));
    return photos.filter((photo) => {
      if (!photo || seen.has(photo.photoUri)) return false;
      seen.add(photo.photoUri);
      return true;
    });
  } catch (error) {
    console.warn("MapService place photo lookup failed:", error.message);
    return [];
  }
}

function normalizeMapServicePhotoUrl(value) {
  const photoUrl = String(value || "").trim().replaceAll("\\\\", "/");
  if (!photoUrl) return null;
  if (/^https?:\/\//i.test(photoUrl) || photoUrl.startsWith("data:")) return photoUrl;
  if (photoUrl.startsWith("/")) return photoUrl;
  if (photoUrl.startsWith("panoramas/") || photoUrl.startsWith("images/")) return `/${photoUrl}`;
  return `/panoramas/${path.basename(photoUrl)}`;
}

function clampNumber(value, min, max, fallback) {
  const parsed = Number(value);
  if (Number.isNaN(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function roundWeatherValue(value) {
  const parsed = Number(value);
  if (Number.isNaN(parsed)) return null;
  return Math.round(parsed * 10) / 10;
}

function weatherCodeLabel(code) {
  if (code === 0) return "맑음";
  if ([1, 2].includes(code)) return "구름 조금";
  if (code === 3) return "흐림";
  if ([45, 48].includes(code)) return "안개";
  if ([51, 53, 55, 56, 57].includes(code)) return "이슬비";
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return "비";
  if ([71, 73, 75, 77, 85, 86].includes(code)) return "눈";
  if ([95, 96, 99].includes(code)) return "뇌우";
  return "날씨";
}

function weatherCodeIcon(code) {
  if (code === 0) return "맑음";
  if ([1, 2, 3].includes(code)) return "구름";
  if ([45, 48].includes(code)) return "안개";
  if ([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82].includes(code)) {
    return "비";
  }
  if ([71, 73, 75, 77, 85, 86].includes(code)) return "눈";
  if ([95, 96, 99].includes(code)) return "번개";
  return "날씨";
}

async function readJsonFile(filePath, fallback) {
  try {
    const content = await fs.readFile(filePath, "utf8");
    return JSON.parse(content);
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

async function writeJsonFile(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), "utf8");
}

function normalizePlaceKeyPart(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function placeKeyFromPayload(payload = {}) {
  const name = normalizePlaceKeyPart(payload.placeName || payload.name);
  const address = normalizePlaceKeyPart(payload.address);

  if (name || address) {
    return `${name}|${address}`;
  }

  const lat = Number(payload.y ?? payload.lat);
  const lng = Number(payload.x ?? payload.lng);
  if (!Number.isNaN(lat) && !Number.isNaN(lng)) {
    return `coord:${lat.toFixed(5)},${lng.toFixed(5)}`;
  }

  return "";
}

function accessibilityLabelFromStatus(status) {
  if (status === "accessible") return "휠체어 진입 가능";
  if (status === "not_accessible") return "휠체어 진입 어려움";
  return "휠체어 진입 정보 확인 필요";
}

function normalizeAccessibilityStatus(status) {
  const value = String(status || "").trim();
  if (["accessible", "not_accessible", "unknown"].includes(value)) return value;
  return "unknown";
}

function mapServiceUrl(endpoint) {
  if (!endpoint) return null;
  return new URL(endpoint, MAPSERVICE_BASE_URL).toString();
}

async function fetchMapServiceJson(endpoint, options = {}) {
  const url = mapServiceUrl(endpoint);
  if (!url) return null;

  const response = await fetch(url, options);
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;

  if (!response.ok) {
    throw new Error(data?.error || data?.message || text || "MapService 요청에 실패했습니다.");
  }

  return data;
}

async function handlePlaceAccessibility(req, res) {
  try {
    const key = placeKeyFromPayload(req.query);
    if (!key) {
      return res.status(400).json({ ok: false, error: "place name or coordinate is required." });
    }

    if (!MAPSERVICE_PLACE_ACCESSIBILITY_ENDPOINT) {
      return res.status(503).json({
        ok: false,
        error: "MapService place accessibility endpoint is not configured.",
      });
    }

    if (MAPSERVICE_PLACE_ACCESSIBILITY_ENDPOINT) {
      const url = new URL(mapServiceUrl(MAPSERVICE_PLACE_ACCESSIBILITY_ENDPOINT));
      url.searchParams.set("name", req.query.name || req.query.placeName || "");
      url.searchParams.set("address", req.query.address || "");
      url.searchParams.set("lat", req.query.lat || req.query.y || "");
      url.searchParams.set("lng", req.query.lng || req.query.x || "");

      const response = await fetch(url);
      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || data.message || "MapService 접근성 조회에 실패했습니다.");
      }

      const status = normalizeAccessibilityStatus(data.status || data.wheelchairAccess);
      return res.json({
        ok: true,
        status,
        label: data.label || accessibilityLabelFromStatus(status),
        verified: Boolean(data.verified ?? data.record),
        record: data.record || data,
        source: "mapservice",
      });
    }

    const places = await readJsonFile(PLACE_ACCESSIBILITY_FILE, {});
    const record = places[key] || null;

    return res.json({
      ok: true,
      status: record?.status || "unknown",
      label: accessibilityLabelFromStatus(record?.status),
      verified: Boolean(record),
      record,
      source: "local",
    });
  } catch (error) {
    console.error("Accessibility lookup error:", error);
    return res.status(500).json({ ok: false, error: error.message });
  }
}

async function handleCreateAccessibilityReport(req, res) {
  try {
    const placeName = String(req.body.placeName || req.body.name || "").trim();
    const address = String(req.body.address || "").trim();
    const key = placeKeyFromPayload(req.body);

    if (!key) {
      return res.status(400).json({ ok: false, error: "placeName 또는 위치 정보가 필요합니다." });
    }

    const report = {
      id: randomUUID(),
      reporter_id: req.body.reporterId || null,
      reporter_name: req.body.reporterName || "익명",
      place_name: placeName,
      address,
      lat: req.body.y ?? req.body.lat ?? null,
      lng: req.body.x ?? req.body.lng ?? null,
      type: String(req.body.type || "").trim(),
      slope: req.body.slope || "",
      wheelchair_access: normalizeAccessibilityStatus(req.body.wheelchairAccess),
      detail: String(req.body.detail || "").trim(),
      image_data: typeof req.body.imageData === "string" ? req.body.imageData : "",
    };

    await db.execute(
      `INSERT INTO accessibility_reports
        (id, reporter_id, reporter_name, place_name, address, lat, lng, type, slope, wheelchair_access, detail, image_data, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      [
        report.id,
        report.reporter_id,
        report.reporter_name,
        report.place_name,
        report.address,
        report.lat,
        report.lng,
        report.type,
        report.slope,
        report.wheelchair_access,
        report.detail,
        report.image_data,
      ]
    );

    return res.status(201).json({
      ok: true,
      report: {
        id: report.id,
        placeName: report.place_name,
        address: report.address,
        status: "pending",
        createdAt: new Date().toISOString(),
      },
      source: "local",
    });
  } catch (error) {
    console.error("Accessibility report create error:", error);
    return res.status(500).json({ ok: false, error: error.message });
  }
}


// ================= 위험 구간(승인된 제보) 계산 =================
// 사용자가 제보하고 관리자가 승인한 accessibility_reports 를 위험 구역으로 사용한다.
// .env 에 DANGER_ROUTING=off 를 넣으면 승인된 제보를 경로 탐색(우회)에는 쓰지 않고 표시만 한다.
const DANGER_ROUTING_ENABLED = process.env.DANGER_ROUTING !== "off";
const DANGER_ZONE_RADIUS_M = 20; // 위험 구역 반경
const DANGER_ZONE_MERGE_M = 15; // 이 거리 안의 제보는 같은 구역으로 합친다
const STAIR_DANGER_RADIUS_M = 10; // 계단 노드 주변을 위험으로 칠하는 반경
const CAUTION_NODE_RADIUS_M = 8; // 횡단보도/경사로/엘리베이터 주변을 주의로 칠하는 반경
const ROUTE_FEATURE_RADIUS_M = 15; // 경로 주변 시설로 인정하는 거리
const ROUTE_POINT_SPACING_M = 8; // ORS 경로를 이 간격으로 촘촘하게 만든다
const FEATURE_NODE_KEYS = {
  stair: "stairs",
  ramp: "ramps",
  elevator: "elevators",
  crosswalk: "crosswalks",
};

async function fetchApprovedDangerReports() {
  try {
    const [rows] = await db.execute(
      `SELECT id, place_name, type, detail, lat, lng
       FROM accessibility_reports
       WHERE status = 'approved' AND lat IS NOT NULL AND lng IS NOT NULL`
    );
    return rows;
  } catch (error) {
    console.warn("승인된 위험 제보 조회 실패:", error.message);
    return [];
  }
}

function normalizeDangerZones(rows) {
  const zones = [];

  (rows || []).forEach((row) => {
    const rawLat = row.latitude ?? row.lat;
    const rawLng = row.longitude ?? row.lng;
    if (rawLat === null || rawLat === undefined || rawLng === null || rawLng === undefined) return;

    const lat = Number(rawLat);
    const lng = Number(rawLng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

    const type = String(row.type || "").trim();
    const detail = String(row.detail || "").trim();

    const sameSpot = zones.find(
      (zone) => getDistance(zone.lat, zone.lng, lat, lng) <= DANGER_ZONE_MERGE_M
    );
    if (sameSpot) {
      sameSpot.reportCount += 1;
      sameSpot.reasons.push({ type, detail });
      return;
    }

    zones.push({
      id: String(row.id ?? `${lat},${lng}`),
      name: row.place_name || row.placeName || "위험 구간",
      type,
      lat,
      lng,
      radius: DANGER_ZONE_RADIUS_M,
      reportCount: 1,
      // 지도에서 "왜 위험한지" 보여주기 위한 제보 내용
      reasons: [{ type, detail }],
      // 경로 탐색에서 이 구역을 지나는 간선에 더하는 가중치(미터 환산)
      penalty: type === "공사 통제" ? 400 : 150,
    });
  });

  return zones;
}

function findDangerZonesOnRoute(routePath, zones) {
  return zones.filter(
    (zone) => distanceFromPointToRoute(zone, routePath) <= zone.radius
  );
}

function densifyRoutePath(points, spacing = ROUTE_POINT_SPACING_M) {
  const dense = [];

  points.forEach((point, index) => {
    dense.push(point);
    const next = points[index + 1];
    if (!next) return;

    const gaps = Math.floor(getDistance(point.lat, point.lng, next.lat, next.lng) / spacing);
    for (let step = 1; step <= gaps; step += 1) {
      const ratio = step / (gaps + 1);
      dense.push({
        lat: point.lat + (next.lat - point.lat) * ratio,
        lng: point.lng + (next.lng - point.lng) * ratio,
      });
    }
  });

  return dense;
}

function collectRouteFeatureNodes(routePath, graphData, threshold = ROUTE_FEATURE_RADIUS_M) {
  if (!Array.isArray(routePath) || routePath.length < 2 || !graphData?.nodes?.length) {
    return [];
  }

  return graphData.nodes.filter(
    (node) =>
      FEATURE_NODE_KEYS[node.type] &&
      distanceFromPointToRoute(node, routePath) <= threshold
  );
}

function countRouteFeatures(nodes) {
  const features = { stairs: 0, ramps: 0, elevators: 0, crosswalks: 0 };
  nodes.forEach((node) => {
    const key = FEATURE_NODE_KEYS[node.type];
    if (key) features[key] += 1;
  });
  return features;
}

// 위험 구역 안을 지나는 구간의 양 끝 점을 danger 로, ORS 경로 주변 시설 노드는 해당 type 으로 표시한다.
function markRouteHazards(path, zones, featureNodes = []) {
  const marked = path.map((point) => ({ ...point }));

  zones.forEach((zone) => {
    for (let i = 0; i < marked.length - 1; i += 1) {
      if (distanceFromPointToSegment(zone, marked[i], marked[i + 1]) <= zone.radius) {
        marked[i].type = "danger";
        marked[i + 1].type = "danger";
      }
    }
  });

  featureNodes.forEach((node) => {
    const radius = node.type === "stair" ? STAIR_DANGER_RADIUS_M : CAUTION_NODE_RADIUS_M;
    marked.forEach((point) => {
      if (point.type === "danger") return;
      if (getDistance(point.lat, point.lng, node.lat, node.lng) <= radius) {
        point.type = node.type;
      }
    });
  });

  return marked;
}

function buildDangerSpots(hitZones, stairNodes) {
  const spots = hitZones.map((zone) => ({
    id: zone.id,
    name: zone.name,
    kind: "report",
    type: zone.type,
    lat: zone.lat,
    lng: zone.lng,
    radius: zone.radius,
    reportCount: zone.reportCount,
    reasons: zone.reasons,
  }));

  // 같은 계단의 위/아래 노드가 둘로 세어지지 않도록 8m 안은 한 곳으로 합친다.
  const stairSpots = [];
  stairNodes.forEach((node) => {
    if (hitZones.some((zone) => getDistance(zone.lat, zone.lng, node.lat, node.lng) <= zone.radius)) return;
    if (stairSpots.some((spot) => getDistance(spot.lat, spot.lng, node.lat, node.lng) <= 8)) return;
    stairSpots.push({
      id: String(node.id),
      name: node.name || "계단",
      kind: "stair",
      type: "stair",
      lat: node.lat,
      lng: node.lng,
      radius: 13,
      reasons: [{ type: "계단", detail: "계단이 있어 휠체어·유모차 이동이 어렵습니다." }],
    });
  });

  return [...spots, ...stairSpots];
}

function pathSegmentLevel(from, to) {
  const types = [from?.type, to?.type];
  if (types.includes("stair") || types.includes("danger")) return "danger";
  if (types.some((type) => ["crosswalk", "ramp", "elevator"].includes(type))) return "caution";
  return "safe";
}

// 경로 선 색(초록/노랑/빨강)과 같은 기준으로, 구간 길이 비율을 안전/주의/위험 %로 계산한다.
function computeRouteSafety(path) {
  const length = { safe: 0, caution: 0, danger: 0 };

  for (let i = 0; i < path.length - 1; i += 1) {
    const distance = getDistance(path[i].lat, path[i].lng, path[i + 1].lat, path[i + 1].lng);
    length[pathSegmentLevel(path[i], path[i + 1])] += distance;
  }

  const total = length.safe + length.caution + length.danger;
  if (!total) return { safe: 100, caution: 0, danger: 0 };

  const keys = ["safe", "caution", "danger"];
  const exact = keys.map((key) => (length[key] / total) * 100);
  const result = exact.map(Math.floor);
  let remainder = 100 - result.reduce((sum, value) => sum + value, 0);
  exact
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction)
    .forEach(({ index }) => {
      if (remainder > 0) {
        result[index] += 1;
        remainder -= 1;
      }
    });

  return { safe: result[0], caution: result[1], danger: result[2] };
}

// 경로에 위험 구역/시설 정보를 붙이고 위험 수와 안전도를 확정한다.
function finalizeRoute(route, zones, featureNodes = null) {
  const hitZones = findDangerZonesOnRoute(route.path, zones || []);
  const stairNodes = featureNodes
    ? featureNodes.filter((node) => node.type === "stair")
    : route.path.filter((node) => node.type === "stair");
  const spots = buildDangerSpots(hitZones, stairNodes);

  route.path = markRouteHazards(route.path, hitZones, featureNodes || []);
  route.dangerZones = hitZones;
  route.dangerSpots = spots;
  route.dangerCount = spots.length;
  route.safety = computeRouteSafety(route.path);
  return route;
}

function getDistance(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;

  return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

// ================= 정적 파일 제공 =================
// API 라우트들을 먼저 등록한 뒤 HTML/CSS/JS 파일을 제공함

app.use(express.static(__dirname));

// ================= API 404 처리 =================
// API 주소가 잘못됐을 때 HTML 대신 JSON으로 응답


// ================= AI Agent bridge =================
// The Agent runs as a separate FastAPI service; the browser calls this same-origin proxy.
app.post("/api/agent/chat", async (req, res) => {
  const message = String(req.body?.message || "").trim();
  const mobilityType = normalizeMobilityType(req.body?.mobilityType);
  if (!message) return res.status(400).json({ ok: false, error: "질문을 입력해주세요." });
  if (message.length > 200) return res.status(400).json({ ok: false, error: "질문은 200자 이내여야 합니다." });

  const agentBaseUrl = String(process.env.AGENT_BASE_URL || "http://127.0.0.1:8000").replace(/\/+$/, "");
  try {
    const agentResponse = await fetch(`${agentBaseUrl}/api/agent/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message,
        mobilityType,
        ...(Number.isFinite(Number(req.body?.currentLatitude)) ? { currentLatitude: Number(req.body.currentLatitude) } : {}),
        ...(Number.isFinite(Number(req.body?.currentLongitude)) ? { currentLongitude: Number(req.body.currentLongitude) } : {}),
      }),
      signal: AbortSignal.timeout(15000),
    });
    const payload = await agentResponse.json().catch(() => ({}));
    if (!agentResponse.ok) {
      return res.status(agentResponse.status).json({ ok: false, error: payload.detail || payload.error || "Agent 응답을 가져오지 못했습니다." });
    }
    return res.json(payload);
  } catch (error) {
    console.error("Agent bridge error:", error.message);
    return res.status(503).json({ ok: false, error: "AI Agent에 연결할 수 없습니다. Agent 서버가 실행 중인지 확인해주세요." });
  }
});

// Agent의 SSE 스트림(/api/agent/chat/stream)을 브라우저로 그대로 중계한다.
// 단계(step) 이벤트가 모이지 않고 즉시 전달되도록 응답을 버퍼링하지 않는다.
app.post("/api/agent/chat/stream", async (req, res) => {
  const message = String(req.body?.message || "").trim();
  const mobilityType = normalizeMobilityType(req.body?.mobilityType);
  if (!message) return res.status(400).json({ ok: false, error: "질문을 입력해주세요." });
  if (message.length > 200) return res.status(400).json({ ok: false, error: "질문은 200자 이내여야 합니다." });

  const agentBaseUrl = String(process.env.AGENT_BASE_URL || "http://127.0.0.1:8000").replace(/\/+$/, "");
  const controller = new AbortController();
  const timeoutTimer = setTimeout(() => controller.abort(), 60000);
  // 사용자가 창을 닫거나 새로고침하면 Agent로 가는 요청도 함께 끊는다.
  res.on("close", () => controller.abort());

  try {
    const upstream = await fetch(`${agentBaseUrl}/api/agent/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message,
        mobilityType,
        ...(Number.isFinite(Number(req.body?.currentLatitude)) ? { currentLatitude: Number(req.body.currentLatitude) } : {}),
        ...(Number.isFinite(Number(req.body?.currentLongitude)) ? { currentLongitude: Number(req.body.currentLongitude) } : {}),
      }),
      signal: controller.signal,
    });

    if (!upstream.ok || !upstream.body) {
      const payload = await upstream.json().catch(() => ({}));
      return res.status(upstream.status || 502).json({
        ok: false,
        error: payload.detail || payload.error || "Agent 응답을 가져오지 못했습니다.",
      });
    }

    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();

    for await (const chunk of upstream.body) {
      res.write(chunk);
    }
    return res.end();
  } catch (error) {
    // 클라이언트가 먼저 끊은 경우에는 더 보낼 것이 없다.
    if (res.writableEnded || res.destroyed) return undefined;
    console.error("Agent stream bridge error:", error.message);
    if (!res.headersSent) {
      return res.status(503).json({ ok: false, error: "AI Agent에 연결할 수 없습니다. Agent 서버가 실행 중인지 확인해주세요." });
    }
    res.write(`event: error\ndata: ${JSON.stringify({ message: "Agent 연결이 중간에 끊겼습니다." })}\n\n`);
    return res.end();
  } finally {
    clearTimeout(timeoutTimer);
  }
});

app.get("/api/access-routes", handleAccessRoutes);
app.get("/api/access-places", handleAccessPlaces);
app.get("/api/place-photo", handlePlacePhoto);
app.get("/api/place-accessibility", handlePlaceAccessibility);
app.post("/api/accessibility-reports", handleCreateAccessibilityReport);
app.get("/api/accessibility-reports", handleListAccessibilityReports);
app.post("/api/accessibility-reports/:id/approve", (req, res) =>
  handleReviewAccessibilityReport(req, res, "approved")
);
app.post("/api/accessibility-reports/:id/reject", (req, res) =>
  handleReviewAccessibilityReport(req, res, "rejected")
);

app.use("/api", (req, res) => {
  res.status(404).json({
    ok: false,
    error: `API 라우트를 찾을 수 없습니다: ${req.method} ${req.originalUrl}`,
  });
});

// ================= 서버 실행 =================

ensureEmergencyHelpTable()
  .then(() => console.log("emergency_help_requests 테이블 준비 완료"))
  .catch((error) => console.error("emergency_help_requests 테이블 생성 실패:", error));

ensureAccessibilityReportsTable()
  .then(() => console.log("accessibility_reports 테이블 준비 완료"))
  .catch((error) => console.error("accessibility_reports 테이블 생성 실패:", error));

httpServer.listen(PORT, () => {
  console.log("=== 새 서버 실행 성공 ===");
  console.log(`AccessNav backend running on http://localhost:${PORT}`);
  console.log("Socket.io 실시간 통신 준비 완료 (help:request / accept / cancel / location / message)");
  console.log("등록 확인: GET  /api/test");
  console.log("등록 확인: POST /api/test-users");
});

async function handleAccessRoutes(req, res) {
  const startName = req.query.startName || req.query.from || "";
  const destinationName = req.query.name || req.query.to || "";
  const startPoint = toPoint(req.query.startY, req.query.startX);
  const destinationPoint = toPoint(req.query.y, req.query.x);
  const mobilityType = normalizeMobilityType(req.query.mobilityType);

  try {
    if (
      startPoint &&
      destinationPoint &&
      ["현재위치", "내위치"].includes(normalizePlaceName(startName))
    ) {
      return res.json(
        await buildOrsAccessRoute(startName, destinationName, startPoint, destinationPoint)
      );
    }
    let graphData;
    try {
      graphData = await loadMapServiceGraph();
    } catch (databaseError) {
      console.error("MapService route database error:", databaseError);
      if (startPoint && destinationPoint) {
        return res.json(
          await buildOrsAccessRoute(
            startName,
            destinationName,
            startPoint,
            destinationPoint
          )
        );
      }
      return res.status(503).json({
        ok: false,
        error: "경로 정보를 불러오지 못했습니다. 잠시 후 다시 시도해주세요.",
      });
    }
    const startTarget = findRouteTarget(graphData, startName, startPoint);
    const destinationTarget = findRouteTarget(
      graphData,
      destinationName,
      destinationPoint
    );

    if (!startTarget || !destinationTarget) {
      if (startPoint && destinationPoint) {
        const orsRoute = await buildOrsAccessRoute(
          startName,
          destinationName,
          startPoint,
          destinationPoint
        );
        return res.json(orsRoute);
      }

      return res.status(404).json({
        ok: false,
        error: "출발지 또는 목적지를 MapService POI 데이터에서 찾을 수 없습니다.",
        candidates: [
          ...graphData.buildings.map((building) => building.name),
          ...graphData.nodes.map((node) => node.name),
        ],
      });
    }
    if (startTarget.id === destinationTarget.id) {
      if (
        startPoint &&
        destinationPoint &&
        getDistance(
          startPoint.lat,
          startPoint.lng,
          destinationPoint.lat,
          destinationPoint.lng
        ) > 15
      ) {
        const orsRoute = await buildOrsAccessRoute(
          startName,
          destinationName,
          startPoint,
          destinationPoint
        );
        return res.json(orsRoute);
      }

      return res.status(400).json({
        ok: false,
        error: "출발지와 목적지가 같습니다.",
      });
    }
    const dangerZones = normalizeDangerZones(await fetchApprovedDangerReports());
    const shortest = findTargetPath(
      startTarget,
      destinationTarget,
      graphData,
      { mobilityType, optimize: "distance" }
    );
    const accessible = findTargetPath(
      startTarget,
      destinationTarget,
      graphData,
      { mobilityType, optimize: "accessible", dangerZones: DANGER_ROUTING_ENABLED ? dangerZones : [] }
    );

    const routes = [
      formatAccessRoute("accessible", "추천 경로", accessible, graphData),
      formatAccessRoute("shortest", "조건 내 최단 경로", shortest, graphData),
    ].filter((route, index, items) =>
      route && items.findIndex((item) =>
        item?.path?.map((point) => point.id).join("|") ===
        route.path.map((point) => point.id).join("|")
      ) === index
    );

    if (!routes.length) {
      if (startPoint && destinationPoint) {
        return res.json(
          await buildOrsAccessRoute(
            startName,
            destinationName,
            startPoint,
            destinationPoint
          )
        );
      }
      return res.status(404).json({
        ok: false,
        error: "사용 가능한 도보 경로가 없습니다.",
      });
    }

    routes.forEach((route) => finalizeRoute(route, dangerZones));

    // 위험 제보 때문에 추천 경로가 달라졌는지 확인한다: 제보를 무시했을 때 지나가는 구역 중 피한 것을 기록
    const accessibleRoute = routes.find((route) => route.id === "accessible");
    if (accessibleRoute && dangerZones.length && DANGER_ROUTING_ENABLED) {
      const plain = formatAccessRoute(
        "plain",
        "plain",
        findTargetPath(startTarget, destinationTarget, graphData, { mobilityType, optimize: "accessible" }),
        graphData
      );
      const plainHits = plain ? findDangerZonesOnRoute(plain.path, dangerZones) : [];
      accessibleRoute.avoidedZones = plainHits
        .filter((zone) => !accessibleRoute.dangerZones.some((hit) => hit.id === zone.id))
        .map((zone) => ({ id: zone.id, name: zone.name, type: zone.type }));
    }
    console.log(
      `[access-routes] ${mobilityType} 승인된 위험 구역 ${dangerZones.length}곳` +
        routes
          .map((route) => ` | ${route.id}: ${route.distance}m, 위험 ${route.dangerCount}곳, 우회 ${route.avoidedZones?.length || 0}곳`)
          .join("")
    );

    res.json({
      ok: true,
      source: "mapservice",
      mobilityType,
      start: summarizeRouteTarget(startTarget, graphData),
      destination: summarizeRouteTarget(destinationTarget, graphData),
      routes,
    });
  } catch (error) {
    console.error("Access route error:", error);
    res.status(500).json({
      ok: false,
      error: "경로 정보를 불러오지 못했습니다. 잠시 후 다시 시도해주세요.",
    });
  }
}

async function handleAccessPlaces(req, res) {
  try {
    const query = normalizePlaceName(req.query.query || "");
    const searchPoint = toPoint(req.query.lat, req.query.lng);
    const entranceSearch = ["입구", "출입구", "정문", "후문", "쪽문"]
      .map(normalizePlaceName)
      .includes(query);
    if (!query) {
      return res.json({ ok: true, items: [] });
    }

    const graphData = await loadMapServiceGraph();
    const items = [
      ...graphData.buildings.map((building) => ({
        id: building.id,
        place_name: building.name,
        address_name: "MapService 건물",
        road_address_name: "",
        x: building.lng,
        y: building.lat,
        source: "mapservice",
      })),
      ...graphData.nodes.map((node) => ({
        id: node.id,
        place_name: node.name,
        address_name: `MapService POI · ${node.type}`,
        road_address_name: "",
        x: node.lng,
        y: node.lat,
        source: "mapservice",
        poi_type: node.type,
      })),
    ]
      .filter((item) => {
        return (
          placeMatchesQuery(item, query) ||
          (entranceSearch && item.poi_type === "entrance")
        );
      })
      .sort((a, b) => {
        if (entranceSearch && searchPoint) {
          return (
            getDistance(searchPoint.lat, searchPoint.lng, Number(a.y), Number(a.x)) -
            getDistance(searchPoint.lat, searchPoint.lng, Number(b.y), Number(b.x))
          );
        }
        return placeSearchScore(b, query) - placeSearchScore(a, query);
      });

    res.json({
      ok: true,
      items: items.slice(0, entranceSearch ? 100 : 20),
    });
  } catch (error) {
    console.error("Access places error:", error);
    res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
}

function placeSearchScore(item, query) {
  const names = searchNamesForPlace(item);
  let score = 0;

  if (names.some((name) => name === query)) score += 100;
  if (names.some((name) => name.startsWith(query))) score += 50;
  if (String(item.id).startsWith("virtual-building:") && names.some((name) => name === query)) {
    score += 40;
  }
  if (item.source === "mapservice" && !String(item.id).startsWith("virtual-building:")) {
    score += 20;
  }
  if (names.some((name) => name.includes(query))) score += 10;

  return score;
}

function placeMatchesQuery(item, query) {
  return searchNamesForPlace(item).some(
    (name) =>
      name.includes(query) || (!isGenericEntranceQuery(name) && query.includes(name))
  );
}

function isGenericEntranceQuery(value) {
  return ["정문", "쪽문", "후문", "입구", "출입구"].includes(
    String(value || "")
  );
}

function searchNamesForPlace(item) {
  const rawName = String(item.place_name || "");
  const baseName = rawName.split("_")[0];
  const names = new Set([
    normalizePlaceName(rawName),
    normalizePlaceName(baseName),
  ]);

  if (item.address_name?.includes("entrance") || /정문|쪽문|입구|출입구/.test(rawName)) {
    names.add(normalizePlaceName(`${baseName} 입구`));
    names.add(normalizePlaceName(`${baseName} 출입구`));
    names.add(normalizePlaceName(`한양여자대학교 ${baseName} 입구`));
    names.add(normalizePlaceName(`한양여대 ${baseName} 입구`));
  }

  return [...names].filter(Boolean);
}

async function loadMapServiceGraph() {
  const [nodes] = await mapServiceDb.execute(
    `
    SELECT poi_id as id, poi_name as name,
      latitude as lat, longitude as lng, poi_type as type,
      photo_url
    FROM poi
    WHERE poi_type != 'building'
    `
  );

  const [buildingRows] = await mapServiceDb.execute(
    `
    SELECT p.poi_id as id, p.poi_name as name,
      p.latitude as lat, p.longitude as lng, p.poi_type as type,
      be.entrance_poi_id
    FROM poi p
    JOIN building_entrance be
      ON p.poi_id COLLATE utf8mb4_unicode_ci = be.building_poi_id
    WHERE p.poi_type = 'building'
    `
  );

  const [edges] = await mapServiceDb.execute(
    `
    SELECT start_poi_id as \`from\`, end_poi_id as \`to\`,
      distance as weight, slope_degree as slope,
      effort_level as effort, path_width as pathWidth,
      is_active as isActive
    FROM path_connection
    `
  );

  const parsedNodes = nodes.map(parsePoiRow);

  // photo_url 이 비어 있어도 node_<poi_id>.jpg 파일이 있으면 파노라마로 연결
  let panoramaFiles = new Set();
  try {
    panoramaFiles = new Set(await fs.readdir(MAPSERVICE_PANORAMAS_DIR));
  } catch {
    // 파노라마 폴더가 없으면 사진 없는 노드로 처리
  }
  parsedNodes.forEach((node) => {
    const inferredName = `node_${node.id}.jpg`;
    if (!node.panorama_url && panoramaFiles.has(inferredName)) {
      node.panorama_url = `/panoramas/${inferredName}`;
    }
  });
  const nodeMap = Object.fromEntries(parsedNodes.map((node) => [node.id, node]));
  const buildingMap = {};

  buildingRows.forEach((row) => {
    const id = String(row.id);
    if (!buildingMap[id]) {
      buildingMap[id] = {
        id,
        name: row.name,
        lat: Number(row.lat),
        lng: Number(row.lng),
        type: row.type,
        entrances: [],
      };
    }
    buildingMap[id].entrances.push(String(row.entrance_poi_id));
  });

  if (!Object.keys(buildingMap).length) {
    parsedNodes
      .filter((node) => node.type === "entrance")
      .forEach((node) => {
        const name = node.name.split("_")[0];
        const id = `virtual-building:${name}`;

        if (!buildingMap[id]) {
          buildingMap[id] = {
            id,
            name,
            lat: node.lat,
            lng: node.lng,
            type: "building",
            entrances: [],
          };
        }

        buildingMap[id].entrances.push(node.id);
      });

    Object.values(buildingMap).forEach((building) => {
      const entrances = building.entrances
        .map((id) => nodeMap[id])
        .filter(Boolean);

      if (!entrances.length) return;

      building.lat =
        entrances.reduce((sum, node) => sum + node.lat, 0) / entrances.length;
      building.lng =
        entrances.reduce((sum, node) => sum + node.lng, 0) / entrances.length;
    });
  }

  return {
    nodes: parsedNodes,
    nodeMap,
    buildings: Object.values(buildingMap),
    edges: edges.map((edge) => ({
      from: String(edge.from),
      to: String(edge.to),
      weight: Number(edge.weight),
      slope: edge.slope === null ? null : Number(edge.slope),
      effort: edge.effort === null ? null : Number(edge.effort),
      pathWidth: edge.pathWidth === null ? null : Number(edge.pathWidth),
      isActive: edge.isActive === null ? true : Boolean(edge.isActive),
    })),
  };
}

function parsePoiRow(row) {
  return {
    id: String(row.id),
    name: row.name,
    lat: Number(row.lat),
    lng: Number(row.lng),
    type: row.type,
    panorama_url: normalizeMapServicePhotoUrl(row.photo_url),
  };
}

function findBuilding(buildings, rawName, point) {
  const name = normalizePlaceName(rawName);
  const byName = buildings.find((building) => {
    const buildingName = normalizePlaceName(building.name);
    return name.includes(buildingName) || buildingName.includes(name);
  });

  if (byName) return byName;
  if (!point) return null;

  const nearest = buildings
    .map((building) => ({
      building,
      distance: getDistance(point.lat, point.lng, building.lat, building.lng),
    }))
    .sort((a, b) => a.distance - b.distance)[0];

  if (!nearest || nearest.distance > MAX_NEARBY_ROUTE_TARGET_DISTANCE) {
    return null;
  }

  return nearest.building;
}

function findRouteTarget(graphData, rawName, point) {
  if (!hasEntranceQualifier(rawName)) {
    const building = findBuilding(graphData.buildings, rawName, point);
    if (building) {
      return {
        ...building,
        nodeIds: preferredBuildingEntrances(building, graphData),
        queryPoint: point,
        type: "building",
      };
    }
  }

  const exactPoi = findPoiNode(graphData.nodes, rawName);
  if (exactPoi) {
    return {
      id: exactPoi.id,
      name: exactPoi.name,
      lat: exactPoi.lat,
      lng: exactPoi.lng,
      nodeIds: [exactPoi.id],
      queryPoint: point,
      type: "poi",
    };
  }

  const building = findBuilding(graphData.buildings, rawName, point);
  if (!building) return null;

  return {
    ...building,
    nodeIds: preferredBuildingEntrances(building, graphData),
    queryPoint: point,
    type: "building",
  };
}

function preferredBuildingEntrances(building, graphData) {
  return (building.entrances || []).filter((id) => graphData.nodeMap[id]);
}

function normalizeMobilityType(value) {
  return ["walking", "wheelchair", "stroller", "senior"].includes(value)
    ? value
    : "walking";
}

function mobilityProfile(type) {
  return {
    walking: { blockStairs: false, maxSlope: Infinity, minWidth: 0, slopePenalty: 0, effortPenalty: 0 },
    wheelchair: { blockStairs: true, maxSlope: 8.3, minWidth: 0.8, slopePenalty: 5, effortPenalty: 12 },
    stroller: { blockStairs: true, maxSlope: 12, minWidth: 0.75, slopePenalty: 3, effortPenalty: 7 },
    senior: { blockStairs: true, maxSlope: 10, minWidth: 0.7, slopePenalty: 4, effortPenalty: 10 },
  }[normalizeMobilityType(type)];
}

function hasEntranceQualifier(value) {
  return /정문|쪽문|후문|입구|출입구|경사로|계단|엘리베이터|횡단보도/.test(
    String(value || "")
  );
}

function findPoiNode(nodes, rawName) {
  const name = normalizePlaceName(rawName);
  if (!name) return null;

  const exact = nodes.find((node) => normalizePlaceName(node.name) === name);
  if (exact) return exact;

  return (
    nodes
      .map((node) => {
        const item = {
          id: node.id,
          place_name: node.name,
          address_name: `MapService POI · ${node.type}`,
          source: "mapservice",
        };

        return {
          node,
          score: placeMatchesQuery(item, name) ? placeSearchScore(item, name) : 0,
        };
      })
      .filter((candidate) => candidate.score > 0)
      .sort((a, b) => b.score - a.score)[0]?.node || null
  );
}

function normalizePlaceName(value) {
  return String(value || "")
    .replace(/한양여자대학교|한양여대|서울특별시|성동구/g, "")
    .replace(/[\s_()\-]/g, "")
    .toLowerCase();
}

function toPoint(lat, lng) {
  const parsedLat = Number(lat);
  const parsedLng = Number(lng);
  if (Number.isNaN(parsedLat) || Number.isNaN(parsedLng)) return null;
  return { lat: parsedLat, lng: parsedLng };
}

function findTargetPath(startTarget, destinationTarget, graphData, options) {
  let best = null;

  startTarget.nodeIds.forEach((startId) => {
    destinationTarget.nodeIds.forEach((endId) => {
      const route = dijkstra(startId, endId, graphData, options);
      const approachDistance = route
        ? distanceToQueryPoint(startTarget.queryPoint, graphData.nodeMap[startId]) +
          distanceToQueryPoint(destinationTarget.queryPoint, graphData.nodeMap[endId])
        : Infinity;
      const candidateScore = route ? route.score + approachDistance : Infinity;
      if (route && (!best || candidateScore < best.score)) {
        best = {
          ...route,
          score: candidateScore,
          approachDistance,
          fromEntrance: startId,
          toEntrance: endId,
        };
      }
    });
  });

  return best;
}

function distanceToQueryPoint(point, node) {
  if (!point || !node) return 0;
  return getDistance(point.lat, point.lng, node.lat, node.lng);
}

function dijkstra(startId, endId, graphData, options = {}) {
  const graph = {};
  const profile = mobilityProfile(options.mobilityType);
  const isBlocked = (nodeId) =>
    profile.blockStairs && /stair|계단/i.test(graphData.nodeMap[nodeId]?.type || "");

  // 승인된 위험 제보 구역을 지나는 간선은 추천(accessible) 경로 탐색에서 비용을 높여 우회하게 한다.
  const dangerZones = options.optimize === "accessible" ? options.dangerZones || [] : [];
  const zonePenalty = (edge) => {
    if (!dangerZones.length) return 0;
    const a = graphData.nodeMap[edge.from];
    const b = graphData.nodeMap[edge.to];
    if (!a || !b) return 0;
    return dangerZones.reduce(
      (sum, zone) => sum + (distanceFromPointToSegment(zone, a, b) <= zone.radius ? zone.penalty : 0),
      0
    );
  };

  graphData.edges.forEach((edge) => {
    if (!edge.isActive || isBlocked(edge.from) || isBlocked(edge.to)) return;
    if (edge.slope !== null && Math.abs(edge.slope) > profile.maxSlope) return;
    if (edge.pathWidth !== null && edge.pathWidth > 0 && edge.pathWidth < profile.minWidth) return;
    if (!graph[edge.from]) graph[edge.from] = [];
    if (!graph[edge.to]) graph[edge.to] = [];
    const penalty =
      (options.optimize === "accessible"
        ? Math.abs(edge.slope || 0) * profile.slopePenalty +
          Math.max(0, (edge.effort || 1) - 1) * profile.effortPenalty
        : 0) + zonePenalty(edge);
    graph[edge.from].push({ node: edge.to, weight: edge.weight, cost: edge.weight + penalty });
    graph[edge.to].push({ node: edge.from, weight: edge.weight, cost: edge.weight + penalty });
  });

  const dist = {};
  const actualDistance = {};
  const prev = {};
  const visited = new Set();
  const queue = [[0, startId]];

  dist[startId] = 0;
  actualDistance[startId] = 0;

  while (queue.length) {
    queue.sort((a, b) => a[0] - b[0]);
    const [distance, current] = queue.shift();

    if (visited.has(current)) continue;
    visited.add(current);
    if (current === endId) break;

    (graph[current] || []).forEach(({ node, weight, cost }) => {
      const nextDistance = distance + cost;
      if (nextDistance < (dist[node] ?? Infinity)) {
        dist[node] = nextDistance;
        actualDistance[node] = actualDistance[current] + weight;
        prev[node] = current;
        queue.push([nextDistance, node]);
      }
    });
  }

  if (!Number.isFinite(dist[endId])) return null;

  const path = [];
  let current = endId;
  while (current !== undefined) {
    path.unshift(current);
    current = prev[current];
  }

  return {
    path,
    distance: Math.round(actualDistance[endId]),
    score: dist[endId],
  };
}

function formatAccessRoute(id, title, route, graphData) {
  if (!route) return null;

  const path = route.path
    .map((nodeId) => graphData.nodeMap[nodeId])
    .filter(Boolean);
  const stairCount = path.filter((node) => node.type === "stair").length;
  const rampCount = path.filter((node) => node.type === "ramp").length;
  const elevatorCount = path.filter((node) => node.type === "elevator").length;
  const crosswalkCount = path.filter((node) => node.type === "crosswalk").length;

  return {
    id,
    title,
    distance: route.distance,
    duration: Math.max(1, Math.ceil(route.distance / 60)),
    dangerCount: stairCount,
    features: {
      stairs: stairCount,
      ramps: rampCount,
      elevators: elevatorCount,
      crosswalks: crosswalkCount,
    },
    path,
  };
}

function estimateRouteFeaturesFromGraph(routePath, graphData, thresholdMeters = ROUTE_FEATURE_RADIUS_M) {
  return countRouteFeatures(collectRouteFeatureNodes(routePath, graphData, thresholdMeters));
}

function distanceFromPointToRoute(point, routePath) {
  let minDistance = Infinity;

  for (let i = 0; i < routePath.length - 1; i += 1) {
    const distance = distanceFromPointToSegment(point, routePath[i], routePath[i + 1]);
    if (distance < minDistance) {
      minDistance = distance;
    }
  }

  return minDistance;
}

function distanceFromPointToSegment(point, start, end) {
  const latScale = 111320;
  const lngScale = 111320 * Math.cos((point.lat * Math.PI) / 180);
  const px = point.lng * lngScale;
  const py = point.lat * latScale;
  const ax = start.lng * lngScale;
  const ay = start.lat * latScale;
  const bx = end.lng * lngScale;
  const by = end.lat * latScale;
  const dx = bx - ax;
  const dy = by - ay;

  if (dx === 0 && dy === 0) {
    return Math.hypot(px - ax, py - ay);
  }

  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  const closestX = ax + t * dx;
  const closestY = ay + t * dy;

  return Math.hypot(px - closestX, py - closestY);
}

function summarizeBuilding(building) {
  return {
    id: building.id,
    name: building.name,
    lat: building.lat,
    lng: building.lng,
  };
}

function summarizeRouteTarget(target, graphData) {
  if (target.type === "poi") {
    const node = graphData.nodeMap[target.id] || target;
    return {
      id: node.id,
      name: node.name,
      lat: node.lat,
      lng: node.lng,
      type: node.type,
    };
  }

  return summarizeBuilding(target);
}
