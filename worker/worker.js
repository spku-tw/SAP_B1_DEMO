/**
 * SAP B1 QA 補充說明 API(Cloudflare Worker)
 * ----------------------------------------------
 * 端點:
 *   GET  /health             → 服務狀態檢查
 *   GET  /comments?topic=t-… → 讀取某主題的補充說明(JSON)
 *   POST /comments           → 新增補充說明(JSON body,含每 IP 限速)
 *   DELETE /comments         → 刪除補充說明(需 X-Admin-Password 標頭,管理員用)
 *   POST /upload             → 上傳圖片(原始二進位 body,回傳 {url})
 *   GET  /img/<檔名>         → 讀取圖片(由 Worker 從 R2 串流,bucket 不需公開)
 *
 * 綁定(見 wrangler.toml):
 *   COMMENTS_KV      KV 命名空間 — 存評論文字
 *   BUCKET           R2 bucket — 存圖片
 *   ADMIN_PASSWORD   加密秘密 — 管理刪除密碼(用 wrangler secret put 設定,绝不寫在程式碼)
 *   ALLOWED_ORIGINS  變數 — 允許呼叫的來源清單(逗號分隔,结尾 * 表前綴匹配)
 */

var MAX_TEXT = 2000;                    // 每則文字上限(字元)
var MAX_AUTHOR = 30;                    // 暱稱上限(字元)
var MAX_IMAGES = 3;                     // 每則最多圖片數
var MAX_IMAGE_BYTES = 2 * 1024 * 1024;  // 單張圖片上限 2MB
var RATE_LIMIT_PER_HOUR = 5;            // 每 IP 每小時最多新增筆數(防洗版)
var IMAGE_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

// topic id 格式:小寫英數字與連字號,4-64 字元(由前端 comments.js 以標題雜湊產生,如 t-a1b2c3d4e5f60718)
var TOPIC_RE = /^[a-z0-9][a-z0-9-]{2,62}$/;

/* ---------- CORS 與回應小工具 ---------- */

// 判断请求来源是否允許;回傳要寫入回應標头的 origin,null 表拒绝,
// "" 表不需要 CORS 標头(同源请求或命令行工具,如 curl)
function checkOrigin(request, env) {
  var origin = request.headers.get("Origin") || "";
  if (!origin) return "";
  var list = (env.ALLOWED_ORIGINS || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
  for (var i = 0; i < list.length; i++) {
    var a = list[i];
    if (a.charAt(a.length - 1) === "*") {
      if (origin.indexOf(a.slice(0, -1)) === 0) return origin;
    } else if (origin === a) {
      return origin;
    }
  }
  return null;
}

function json(data, status, origin) {
  var headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, X-Admin-Password";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return new Response(JSON.stringify(data), { status: status, headers: headers });
}

/* ---------- 端點處理 ---------- */

// 讀取某主題的全部補充說明(最新在前)
async function listComments(url, env, origin) {
  var topic = url.searchParams.get("topic") || "";
  if (!TOPIC_RE.test(topic)) return json({ error: "bad-topic" }, 400, origin);
  var raw = await env.COMMENTS_KV.get("t:" + topic);
  var list = raw ? JSON.parse(raw) : [];
  return json({ topic: topic, comments: list }, 200, origin);
}

// 新增一則補充說明(含限速與欄位驗證)
async function addComment(request, env, origin) {
  // 限速:每 IP 每小時計數,7200 秒後自動過期
  var ip = request.headers.get("CF-Connecting-IP") || "unknown";
  var hourKey = new Date().toISOString().slice(0, 13); // 如 2026-12-28T09
  var rlKey = "rl:" + ip + ":" + hourKey;
  var count = parseInt((await env.COMMENTS_KV.get(rlKey)) || "0", 10);
  if (count >= RATE_LIMIT_PER_HOUR) {
    return json({ error: "rate-limited", message: "送出太频繁,每小時最多 " + RATE_LIMIT_PER_HOUR + " 則,請稍後再試" }, 429, origin);
  }

  var body;
  try { body = await request.json(); } catch (e) { return json({ error: "bad-json" }, 400, origin); }

  var topic = String(body.topic || "");
  var author = String(body.author || "").trim().slice(0, MAX_AUTHOR);
  var text = String(body.text || "").trim().slice(0, MAX_TEXT);
  var images = Array.isArray(body.images) ? body.images.slice(0, MAX_IMAGES) : [];

  if (!TOPIC_RE.test(topic)) return json({ error: "bad-topic" }, 400, origin);
  if (!text && images.length === 0) return json({ error: "empty", message: "請輸入文字或貼圖" }, 400, origin);

  // 圖片 URL 必須指向本 Worker 的 /img/ 路徑,防止夾帶外部圖床連結
  var selfPrefix = new URL(request.url).origin + "/img/";
  for (var i = 0; i < images.length; i++) {
    if (typeof images[i] !== "string" || images[i].indexOf(selfPrefix) !== 0) {
      return json({ error: "bad-image" }, 400, origin);
    }
  }

  var comment = {
    id: Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8),
    author: author,
    text: text,
    images: images,
    created_at: new Date().toISOString(),
  };

  // KV 結構:每個主題一個鍵 t:<topic>,值為 JSON 陣列(最新在前)
  var key = "t:" + topic;
  var raw = await env.COMMENTS_KV.get(key);
  var list = raw ? JSON.parse(raw) : [];
  list.unshift(comment);
  await env.COMMENTS_KV.put(key, JSON.stringify(list));
  await env.COMMENTS_KV.put(rlKey, String(count + 1), { expirationTtl: 7200 });

  return json({ ok: true, comment: comment }, 200, origin);
}

// 刪除一則補充說明(僅限持有管理密碼者)
async function deleteComment(request, env, origin) {
  if (!env.ADMIN_PASSWORD) {
    return json({ error: "admin-not-configured", message: "管理密碼尚未設定(wrangler secret put ADMIN_PASSWORD)" }, 503, origin);
  }
  var pwd = request.headers.get("X-Admin-Password") || "";
  if (pwd !== env.ADMIN_PASSWORD) return json({ error: "bad-password" }, 401, origin);

  var body;
  try { body = await request.json(); } catch (e) { return json({ error: "bad-json" }, 400, origin); }
  var topic = String(body.topic || "");
  var id = String(body.id || "");
  if (!TOPIC_RE.test(topic) || !id) return json({ error: "bad-args" }, 400, origin);

  var key = "t:" + topic;
  var raw = await env.COMMENTS_KV.get(key);
  if (!raw) return json({ error: "not-found" }, 404, origin);
  var list = JSON.parse(raw);
  var next = list.filter(function (c) { return c.id !== id; });
  if (next.length === list.length) return json({ error: "not-found" }, 404, origin);
  await env.COMMENTS_KV.put(key, JSON.stringify(next));
  return json({ ok: true }, 200, origin);
}

// 上傳圖片:接受原始二進位(body 即圖片檔),存進 R2,回傳可公開讀取的 URL
async function uploadImage(request, env, origin) {
  var type = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (!IMAGE_TYPES[type]) return json({ error: "bad-type", message: "僅支持 PNG/JPEG/GIF/WebP" }, 415, origin);
  var buf = await request.arrayBuffer();
  if (buf.byteLength === 0) return json({ error: "empty-file" }, 400, origin);
  if (buf.byteLength > MAX_IMAGE_BYTES) return json({ error: "too-large", message: "圖片超過 2MB" }, 400, origin);

  var key = crypto.randomUUID() + "." + IMAGE_TYPES[type];
  await env.BUCKET.put(key, buf, { httpMetadata: { contentType: type } });

  var self = new URL(request.url).origin;
  return json({ url: self + "/img/" + key }, 200, origin);
}

// 讀取圖片:由 Worker 從 R2 串流回應,bucket 本身無需公開
async function serveImage(url, env, origin) {
  var name = decodeURIComponent(url.pathname.slice(5)); // 去掉 "/img/" 前綴
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return json({ error: "bad-key" }, 400, origin);
  var ext = (name.split(".").pop() || "").toLowerCase();
  if (["png", "jpg", "jpeg", "gif", "webp"].indexOf(ext) === -1) return json({ error: "bad-ext" }, 400, origin);
  var obj = await env.BUCKET.get(name);
  if (!obj) return json({ error: "not-found" }, 404, origin);
  return new Response(obj.body, {
    headers: {
      "Content-Type": obj.httpMetadata.contentType || "application/octet-stream",
      "Cache-Control": "public, max-age=31536000, immutable", // 檔名含 UUID,可 long cache
    },
  });
}

/* ---------- 入口 ---------- */

export default {
  async fetch(request, env) {
    var url = new URL(request.url);
    var origin = checkOrigin(request, env);
    if (origin === null) return json({ error: "origin-not-allowed" }, 403, "");

    // CORS 预检请求
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": origin || "*",
          "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Admin-Password",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    try {
      if (url.pathname === "/health") return json({ ok: true, service: "sap-b1-comments" }, 200, origin);
      if (url.pathname === "/comments" && request.method === "GET") return listComments(url, env, origin);
      if (url.pathname === "/comments" && request.method === "POST") return addComment(request, env, origin);
      if (url.pathname === "/comments" && request.method === "DELETE") return deleteComment(request, env, origin);
      if (url.pathname === "/upload" && request.method === "POST") return uploadImage(request, env, origin);
      if (url.pathname.indexOf("/img/") === 0) return serveImage(url, env, origin);
      return json({ error: "not-found" }, 404, origin);
    } catch (e) {
      return json({ error: "server-error", detail: String((e && e.message) || e) }, 500, origin);
    }
  },
};