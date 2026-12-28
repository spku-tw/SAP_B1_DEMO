/**
 * 補充說明元件(SAP B1 QA 頁面)
 * -------------------------------------------------
 * 功能:
 *  - 每張 QA 卡片下方自動注入「補充說明」區(列表 + 輸入表單)
 *  - 匿名輸入(暱稱可留白);支援 Ctrl+V 貼上截圖或選檔上傳
 *  - 送出後立即顯示;重新整理頁面可載入他人的補充
 *  - 主題 id 以「分類+提問人+標題」雜湊產生,卡片重新編號不影響既有評論
 *  - 整併卡可用 data-topics="t-…" 掛載歷史主題:一併顯示被整併原題的補充說明
 *    (歷史主題唯讀併入顯示;新留言仍發到卡片本身的主題)
 *  - 延遲載入:滾動到卡片附近才讀取該題評論,減少請求
 *
 * 部署:
 *  - 需先部署 worker/ 目錄的 API(步驟見 README.md),
 *    再將 HTML 中引入本檔案的 data-api 改成 Worker 網址,例如:
 *    <script src="comments.js" data-api="https://sap-b1-comments.xxx.workers.dev" defer></script>
 *  - data-api 留空時,僅顯示「待部署」提示,不发起任何網路請求
 *  - 網址加 ?admin=1 進入管理模式:每則顯示「刪除」按鈕(需管理密碼)
 */
(function () {
  "use strict";

  var script = document.currentScript;
  var API_BASE = ((script && script.getAttribute("data-api")) || "").replace(/\/+$/, "");
  var ADMIN_MODE = /[?&]admin=1(&|$)/.test(location.search);
  var MAX_IMAGES = 3;                    // 每則最多圖片數(與 Worker 一致)
  var MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 單張圖片上限 2MB
  var VERSION = "20261228";              // 腳本版本:HTML 以 ?v= 參數引用以繞過瀏覽器/CDN 快取;
                                         // 更新本檔時需同步抬版本號,並改 HTML 的 ?v= 值
  try { window.QA_COMMENTS_VERSION = VERSION; console.info("comments.js v" + VERSION); } catch (e) {}

  /* ---------- 小工具 ---------- */

  // 建立元素;文字一律走 textContent,防止 XSS 注入
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function fmtTime(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return iso || "";
    return d.toLocaleString("zh-TW", { hour12: false });
  }

  // crypto.subtle 不可用时的备用哈希(如以 file:// 直接开启页面)
  function fallbackHash(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ("00000000" + h.toString(16)).slice(-8);
  }

  // 卡片 → 稳定 topic id(t- 加 16 位十六进制);与 Worker 的 TOPIC_RE 对应
  function topicId(article) {
    var cat = article.getAttribute("data-cat") || "";
    var person = article.getAttribute("data-person") || "";
    var h2 = article.querySelector("h2");
    var title = h2 ? h2.textContent.trim() : "";
    var raw = cat + "|" + person + "|" + title;
    if (window.crypto && crypto.subtle && crypto.subtle.digest) {
      return crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw)).then(function (buf) {
        var bytes = new Uint8Array(buf, 0, 8), hex = "";
        for (var i = 0; i < bytes.length; i++) hex += ("0" + bytes[i].toString(16)).slice(-2);
        return "t-" + hex;
      });
    }
    return Promise.resolve("t-" + fallbackHash(raw) + fallbackHash(raw.split("").reverse().join("")));
  }

  // 整併卡的歷史主題(被整併原題的主題 id),來自 data-topics 屬性(空格分隔)
  function extraTopics(article) {
    var raw = article.getAttribute("data-topics") || "";
    var out = [];
    raw.split(/\s+/).forEach(function (t) {
      if (/^t-[0-9a-f]{16}$/.test(t) && out.indexOf(t) === -1) out.push(t);
    });
    return out;
  }

  /* ---------- 单则评论渲染 ---------- */

  function renderComment(c, topic, onChanged) {
    var box = el("div", "qc-item");
    var meta = el("div", "qc-meta");
    meta.appendChild(el("span", "qc-author", c.author || "匿名"));
    meta.appendChild(el("span", "qc-time", fmtTime(c.created_at)));
    box.appendChild(meta);
    if (c.text) box.appendChild(el("div", "qc-body", c.text));

    // 只渲染来自本站 API 的图片,防止外部图床追踪
    (c.images || []).forEach(function (u) {
      if (API_BASE && typeof u === "string" && u.indexOf(API_BASE + "/img/") === 0) {
        var img = el("img", "qc-img");
        img.src = u;
        img.loading = "lazy";
        img.alt = "補充圖片";
        img.onclick = function () { window.open(u, "_blank"); };
        box.appendChild(img);
      }
    });

    if (ADMIN_MODE && c.id) {
      var del = el("button", "qc-del", "刪除");
      del.type = "button";
      del.onclick = function () {
        var pwd = window.prompt("請輸入管理密碼:");
        if (!pwd) return;
        fetch(API_BASE + "/comments", {
          method: "DELETE",
          headers: { "Content-Type": "application/json", "X-Admin-Password": pwd },
          body: JSON.stringify({ topic: topic, id: c.id }),
        }).then(function (r) {
          if (r.ok) { box.remove(); if (onChanged) onChanged(); }
          else window.alert("刪除失敗(密碼錯誤或服務錯誤)");
        }).catch(function () { window.alert("無法連接伺服器"); });
      };
      box.appendChild(del);
    }
    return box;
  }

  /* ---------- 为一张卡片建立评论区块 ---------- */

  function buildSection(article) {
    var section = el("section", "qa-comments");

    var head = el("div", "qc-head");
    head.appendChild(el("span", "qc-title", "補充說明"));
    var count = el("span", "qc-count", "");
    head.appendChild(count);
    section.appendChild(head);

    var list = el("div", "qc-list");
    section.appendChild(list);

    var form = el("form", "qc-form");
    var nick = el("input", "qc-nick");
    nick.type = "text";
    nick.placeholder = "暱稱(可留白,匿名發表)";
    nick.maxLength = 30;
    // 记住暱稱(localStorage 只存在自己浏览器,不上传)
    try { nick.value = window.localStorage.getItem("qa-nick") || ""; } catch (e) {}

    var text = el("textarea", "qc-text");
    text.rows = 3;
    text.placeholder = "輸入補充說明…可直接 Ctrl+V 貼上截圖";

    var previews = el("div", "qc-previews");

    var actions = el("div", "qc-actions");
    var pick = el("label", "qc-pick", "附加圖片");
    var file = el("input");
    file.type = "file";
    file.accept = "image/png,image/jpeg,image/gif,image/webp";
    file.multiple = true;
    pick.appendChild(file);
    var submit = el("button", "qc-submit", "送出");
    submit.type = "submit";
    var msg = el("span", "qc-msg", "");
    actions.appendChild(pick);
    actions.appendChild(submit);
    actions.appendChild(msg);

    form.appendChild(nick);
    form.appendChild(text);
    form.appendChild(previews);
    form.appendChild(actions);
    section.appendChild(form);

    var state = { topic: null, images: [], loaded: false };

    function setMsg(t) { msg.textContent = t || ""; }
    function updateCount() {
      var n = list.querySelectorAll(".qc-item").length;
      count.textContent = n > 0 ? "(" + n + ")" : "";
    }

    // 上传一张图片 → 缩图预览(可移除)
    function uploadOne(f) {
      if (!f || f.type.indexOf("image/") !== 0) return;
      if (state.images.length >= MAX_IMAGES) { setMsg("每則最多 " + MAX_IMAGES + " 張圖"); return; }
      if (f.size > MAX_IMAGE_BYTES) { setMsg("圖片超過 2MB,請縮小後再試"); return; }
      setMsg("");
      var ph = el("div", "qc-thumb", "上傳中…");
      previews.appendChild(ph);
      fetch(API_BASE + "/upload", { method: "POST", body: f })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
        .then(function (res) {
          ph.remove();
          if (!res.ok || !res.j || !res.j.url) { setMsg("圖片上傳失敗"); return; }
          state.images.push(res.j.url);
          var thumb = el("div", "qc-thumb");
          var img = el("img");
          img.src = res.j.url;
          img.alt = "待傳圖片";
          var rm = el("button", "qc-thumb-rm", "×");
          rm.type = "button";
          rm.title = "移除";
          rm.onclick = function () {
            thumb.remove();
            state.images = state.images.filter(function (u) { return u !== res.j.url; });
          };
          thumb.appendChild(img);
          thumb.appendChild(rm);
          previews.appendChild(thumb);
        })
        .catch(function () { ph.remove(); setMsg("無法連接伺服器"); });
    }

    // Ctrl+V 贴图:剪贴板里有图片时直接上传
    text.addEventListener("paste", function (e) {
      var items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (var i = 0; i < items.length; i++) {
        if (items[i].type && items[i].type.indexOf("image/") === 0) {
          e.preventDefault();
          uploadOne(items[i].getAsFile());
          return;
        }
      }
    });

    // 选档上传
    file.addEventListener("change", function () {
      for (var i = 0; i < file.files.length; i++) uploadOne(file.files[i]);
      file.value = "";
    });

    // 送出评论
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (!state.topic) return;
      var payload = {
        topic: state.topic,
        author: nick.value.trim(),
        text: text.value.trim(),
        images: state.images.slice(),
      };
      if (!payload.text && !payload.images.length) { setMsg("請輸入文字或貼圖"); return; }
      submit.disabled = true;
      setMsg("送出中…");
      fetch(API_BASE + "/comments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
        .then(function (res) {
          submit.disabled = false;
          if (res.ok && res.j && res.j.comment) {
            try { window.localStorage.setItem("qa-nick", payload.author); } catch (err) {}
            list.insertBefore(renderComment(res.j.comment, state.topic, updateCount), list.firstChild);
            updateCount();
            text.value = "";
            state.images = [];
            previews.innerHTML = "";
            setMsg("已送出 ✓");
            setTimeout(function () { setMsg(""); }, 3000);
          } else {
            setMsg((res.j && res.j.message) || "送出失敗,請稍後再試");
          }
        })
        .catch(function () { submit.disabled = false; setMsg("無法連接伺服器"); });
    });

    // 載入評論(延遲到滾近時才執行):卡片本身主題 + data-topics 歷史主題,合併依時間排序
    function load() {
      if (state.loaded) return;
      state.loaded = true;
      var extras = extraTopics(article);
      topicId(article).then(function (tid) {
        state.topic = tid;
        if (!API_BASE) {
          setMsg("補充說明功能待部署(見 README.md)");
          nick.disabled = true;
          text.disabled = true;
          submit.disabled = true;
          return;
        }
        var topics = [tid];
        extras.forEach(function (t) { if (topics.indexOf(t) === -1) topics.push(t); });
        var failed = false;
        return Promise.all(topics.map(function (t) {
          return fetch(API_BASE + "/comments?topic=" + encodeURIComponent(t))
            .then(function (r) { return r.json(); })
            .then(function (j) { return { topic: t, comments: j.comments || [] }; })
            .catch(function () { failed = true; return { topic: t, comments: [] }; });
        })).then(function (results) {
          var all = [];
          results.forEach(function (res) {
            res.comments.forEach(function (c) { all.push({ c: c, topic: res.topic }); });
          });
          all.sort(function (a, b) {
            return String(b.c.created_at || "").localeCompare(String(a.c.created_at || ""));
          });
          all.forEach(function (it) { list.appendChild(renderComment(it.c, it.topic, updateCount)); });
          updateCount();
          if (failed) setMsg("部分補充說明載入失敗");
        });
      });
    }

    // 延遲載入触发器:进入视口附近 300px 才读评论
    if ("IntersectionObserver" in window) {
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
          if (en.isIntersecting) {
            io.unobserve(en.target);
            load();
          }
        });
      }, { rootMargin: "300px" });
      io.observe(section);
    } else {
      load();
    }

    article.appendChild(section);
  }

  /* ---------- 入口 ---------- */

  function init() {
    var articles = document.querySelectorAll("article.qa");
    for (var i = 0; i < articles.length; i++) buildSection(articles[i]);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();