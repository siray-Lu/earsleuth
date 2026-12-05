/* ===================== 音隙偵探 - 連線對戰後端（Cloudflare Workers + Durable Objects）=====================
   把 _serve.ps1 裡的房間邏輯（建立房間、加入、搶答、聊天室…）原封不動搬過來，
   每個房間用一個獨立的 Durable Object instance（用房號當 key）記住自己的狀態，
   這樣不管玩家連到哪個 Cloudflare 節點，同一個房號永遠會導到同一個 DO，狀態不會亂掉。
======================================================= */

// 歌庫。由根目錄的 songs.js 自動產生（npm run songs），伺服器要自己出題就得有這份。
import { SONGS } from "./songs.gen.js";

const MAX_PLAYERS = 8;
// 超過這個時間沒有來輪詢房間狀態，就當作那個人已經離開了。
// 抓 60 秒是因為瀏覽器把分頁切到背景時會把計時器降頻（Chrome 最慢到一分鐘一次），
// 抓太短會把還在玩、只是切到別的分頁的人踢掉。
const GHOST_MS = 60000;

// 一局最多幾題。最難的魔王模式是 8 題、隨機模式 4~8 題，抓 50 已經非常寬鬆。
// 不設限的話，房主可以送 20 萬題進來（實測過）把房間的儲存空間灌爆。
const MAX_QUESTIONS = 50;

// 同一個 IP 一小時最多建幾份個人檔案 / 幾間房。
// 每一份檔案、每一間房都是一個 Durable Object，不擋的話一支腳本就能把免費額度打爆。
// 抓這個數字是為了讓「一家人共用同一個對外 IP」還是夠用。
const CREATE_PROFILE_PER_HOUR = 20;
const CREATE_ROOM_PER_HOUR = 40;
// 好友邀請不擋的話，一支腳本就能把所有人的收件匣塞滿
const FRIEND_REQUEST_PER_HOUR = 60;

// 好友與待處理邀請的數量上限。兩個都存在玩家自己的 Durable Object 裡，
// 不設上限的話單筆會無限長大，最後寫不進去 —— 連改名字都會失敗。
const MAX_FRIENDS = 100;
const MAX_PENDING = 50;

// 一對好友留最近幾則訊息。不設上限的話，存訊息的那一筆會一直長大，
// 最後在「送出訊息」那一刻寫不進去 —— 壞在最不該壞的地方。
const MAX_CHAT = 200;
// 單則訊息的字數。跟暱稱一樣走 cleanText，順便擋掉看不見的字元與雙向控制碼。
const MAX_CHAT_LEN = 200;
// 同一個 IP 一小時最多送幾則。擋的是腳本洗頻，正常聊天碰不到。
const CHAT_SEND_PER_HOUR = 600;

/* 訊息送出後多久之內可以收回。沒有時限的話，等於可以在任何時候把一段
   早就被看過的對話改寫成別的樣子。24 小時跟 LINE 一樣，使用者最熟。 */
const CHAT_RECALL_WINDOW = 24 * 60 * 60 * 1000;

/* 待回應的邀請放多久。房間本來就不會一直開著 —— 過期的邀請留著只會讓人
   按下「同意」之後得到一句「找不到這個房號」。跟聊天室那張卡片同一個期限。 */
const INVITE_WINDOW = 15 * 60 * 1000;

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders() },
  });
}

// 六位數共 90 萬組。四位數只有 9000 組，用程式從頭掃到尾幾分鐘就跑完，
// 網站公開之後等於任何人都能掃到正在進行的房間再闖進去。
function randCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

// 房間裡的名字是其他玩家會看到的東西，長度一定要在伺服器這邊夾死。
// 前端的 maxlength="10" 只是裝飾 —— 直接打 API 就繞過了，
// 不夾的話有人可以送一個幾 MB 的名字，塞爆房間狀態並廣播給所有人。
function cleanRoomName(raw, fallback) {
  return cleanText(raw, 10) || fallback;
}

/* ---------- 個人檔案用的小工具 ---------- */

// 頭像不接受自由輸入，只能從這兩張表挑，前端的表要跟這裡一模一樣。
// 開放自由輸入的話，別人的暱稱旁邊就可能出現任何字元或超長字串。
const AVATAR_EMOJIS = [
  "🎤","🎧","🎸","🥁","🎹","🎷","🎺","🎻",
  "🕵️","🔍","🦉","🦊","🐼","🐧","🐸","🐱",
  "👑","⭐","🔥","💎","🌙","🍜","🎯","🛸",
];
const AVATAR_COLORS = [
  "#ff5fa2","#5fd0ff","#ffcf5c","#4ade80",
  "#f87171","#a78bfa","#fb923c",
];

/* 曾經開放過、現在從選單撤掉的值。只能停止提供，不能從驗證裡刪掉 ——
   cleanAvatar 認不得的值會被換成第一個選項，所以刪掉的那一刻，
   早就挑了這些的帳號下次存檔（改個名字就算）頭像會無聲無息變成 🎤 加粉紅。
   新的人挑不到，已經在用的人留著。 */
const LEGACY_EMOJIS = ["🤖"];
const LEGACY_COLORS = ["#2dd4bf"];

/* ---------- 名字唯一 ----------
   名字要當成找人的依據，就不能有兩個人同名。做法跟接回碼索引一樣：
   一個名字一個 Durable Object（"nick:<比較形式>"），誰先登記誰擁有。

   比較用的形式要比顯示用的更嚴格，不然「小明」「小 明」「ｓｍａｌｌ」
   都能各自註冊，看起來是同一個人卻是三個帳號 —— 那唯一性就沒有意義了。
   NFKC 會把全形拉成半形，再轉小寫、拿掉所有空白。 */
function nickKey(nick) {
  return String(nick == null ? "" : nick).normalize("NFKC").toLowerCase().replace(/s+/g, "");
}

function nickIndex(env, nick) {
  return env.PLAYERS.get(env.PLAYERS.idFromName("nick:" + nickKey(nick)));
}

// 登記成功回 true。已經是自己的也算成功（補登記時會重複呼叫）。
async function claimNick(env, nick, playerId) {
  if (!nickKey(nick)) return false;
  try {
    const r = await nickIndex(env, nick).fetch("https://do/idx/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ playerId }),
    });
    const d = await r.json().catch(() => ({ ok: false }));
    return !!d.ok;
  } catch (e) { return false; }
}

// 放掉名字。只有擁有者放得掉 —— 不然知道別人的名字就能把它洗掉。
async function releaseNick(env, nick, playerId) {
  if (!nickKey(nick)) return;
  try {
    await nickIndex(env, nick).fetch("https://do/idx/release", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ playerId }),
    });
  } catch (e) { /* 放不掉只是那個名字暫時佔著，不影響當下這次操作 */ }
}

async function lookupNick(env, nick) {
  if (!nickKey(nick)) return null;
  try {
    const r = await nickIndex(env, nick).fetch("https://do/idx/lookup");
    const d = await r.json().catch(() => ({ ok: false }));
    return d.ok ? d.playerId : null;
  } catch (e) { return null; }
}

// 拿某個人的公開檔案（頭像、暱稱、戰績）。查無此人回 null。
async function publicProfileOf(env, playerId) {
  if (!playerId) return null;
  try {
    const stub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + playerId));
    const r = await stub.fetch("https://do/api/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ playerId }),
    });
    const d = await r.json().catch(() => ({ ok: false }));
    return d.ok ? d.profile : null;
  } catch (e) { return null; }
}

// 驗身分，順便把自己的檔案拿回來。好友相關的端點都要先過這一關。
async function authProfile(env, playerId, token) {
  if (!playerId || !token) return null;
  try {
    const stub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + playerId));
    const r = await stub.fetch("https://do/api/profile/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ playerId, token }),
    });
    const d = await r.json().catch(() => ({ ok: false }));
    return d.ok ? d.profile : null;
  } catch (e) { return null; }
}

/* 一對好友的聊天室。兩個 id 一定要排序 —— 不排的話 A 算出 "chat:A_B"、
   B 算出 "chat:B_A"，兩個人會進到不同的聊天室，各說各話而且都看不到對方。 */
function chatRoom(env, a, b) {
  const 兩個 = [String(a), String(b)].sort();
  return env.PLAYERS.get(env.PLAYERS.idFromName("chat:" + 兩個[0] + "_" + 兩個[1]));
}

// 好友清單上只存這三個欄位的快照。存整份檔案的話，對方一改戰績就過期，
// 而且每個人的 DO 裡都躺著別人的完整資料。
function friendCard(p) {
  return p ? { id: p.id, nick: p.nick, avatar: p.avatar } : null;
}

// 接回碼刻意拿掉 0/O/1/I/L 這些看起來很像的字，不然使用者會抄錯然後怪遊戲壞掉
const RC_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function randomId(len) {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => "0123456789abcdef"[b % 16]).join("");
}

function randRecoveryCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const s = Array.from(bytes, (b) => RC_ALPHABET[b % RC_ALPHABET.length]).join("");
  return s.slice(0, 4) + "-" + s.slice(4);
}

// 使用者會怎麼抄這組碼完全不可控：小寫、沒有橫線、前後有空白都很常見，一律正規化
function normalizeRecoveryCode(raw) {
  const s = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (s.length !== 8) return null;
  for (const ch of s) if (!RC_ALPHABET.includes(ch)) return null;
  return s.slice(0, 4) + "-" + s.slice(4);
}

// 看不見或會搞亂版面的字元一律拿掉：
//   控制字元        —— 會弄髒日誌與終端輸出
//   零寬空格 200B   —— 可以做出「完全看不見」的名字
//   雙向控制碼      —— 202A~202E、2066~2069 會把它後面的畫面文字順序整個翻過來，
//                      一個人就能把整張排行榜看起來弄亂
// 刻意不碰 200C（ZWNJ）與 200D（ZWJ）：前者是波斯語等文字的正常用字，
// 後者是 emoji 組合用的（👨‍👩‍👦 少了它就會散成三個人），拿掉會破壞正常內容。
const INVISIBLE_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g;

function cleanText(raw, maxChars) {
  let s = String(raw == null ? "" : raw).replace(INVISIBLE_CHARS, "");
  s = s.replace(/\s+/g, " ").trim();

  // 一定要用碼點切，不能直接 slice —— emoji 佔兩個 UTF-16 單位，
  // 切在中間會產生半個字元，顯示成問號方塊。
  const cps = Array.from(s);
  if (cps.length > maxChars) s = cps.slice(0, maxChars).join("");

  // 只剩下組合用的不可見字元（例如整串都是 ZWJ）也算空白
  if (!s.replace(/[\u200C\u200D\uFE00-\uFE0F]/g, "").trim()) return "";
  return s;
}

function cleanNick(raw) {
  return cleanText(raw, 10) || "無名氏";
}

/* prev 是這個帳號目前存著的頭像。撤掉的值只有「本來就是這個值」才留得住 ——
   不帶 prev（例如新建帳號）就等於沒有這個資格，會被換成第一個選項。
   少了這個條件，撤掉就只是把按鈕藏起來，直接打 API 照樣拿得到。 */
function cleanAvatar(raw, prev) {
  const a = raw && typeof raw === "object" ? raw : {};
  const p = prev && typeof prev === "object" ? prev : {};
  const keepEmoji = LEGACY_EMOJIS.includes(a.emoji) && a.emoji === p.emoji;
  const keepColor = LEGACY_COLORS.includes(a.color) && a.color === p.color;
  return {
    emoji: AVATAR_EMOJIS.includes(a.emoji) || keepEmoji ? a.emoji : AVATAR_EMOJIS[0],
    color: AVATAR_COLORS.includes(a.color) || keepColor ? a.color : AVATAR_COLORS[0],
  };
}

/* 帳號沒了，就要從每個好友的清單上拿掉，不然對方會留著一張點進去
   顯示「查不到這個人的資料」的卡片，而且永遠不會自己消失。

   有上限：Cloudflare 一個請求最多 50 個子請求，而註銷本身已經用掉 18 個。
   抓 25 留餘裕 —— 好友超過 25 個的人會剩下幾張幽靈卡片，按一下「刪除」就沒了，
   比整個註銷請求爆掉好。 */
const PURGE_FRIEND_LIMIT = 25;

async function 從好友清單上移除(env, playerId, friendIds) {
  const 要處理 = (friendIds || []).slice(0, PURGE_FRIEND_LIMIT);
  let 處理了 = 0;
  for (const fid of 要處理) {
    try {
      await env.PLAYERS.get(env.PLAYERS.idFromName("player:" + fid)).fetch("https://do/internal/friend-remove", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ friendId: playerId }),
      });
      處理了++;
    } catch (e) { /* 單一個失敗不該讓整個註銷失敗 */ }
  }
  return 處理了;
}

// 給別人看的版本：token 是寫入權限，接回碼等於帳號救回權，兩個都不能外流。
// 排行榜、房間名單都會用到這個函式，漏一個地方就等於把別人的檔案送出去。
function publicProfile(p) {
  return {
    id: p.id,
    nick: p.nick,
    avatar: p.avatar,
    createdAt: p.createdAt,
    stats: p.stats,
  };
}


/* ---------- 排行榜用的小工具 ---------- */

// 計時挑戰的題數與年代都是固定幾種。不照白名單擋的話，
// 隨便打一組參數就會憑空生出一張新榜，榜單會被灌成一堆垃圾。
const TIMED_COUNTS = [10, 20, 30, 40];
const ERAS = ["pre90", "post90", "mixed"];

// boardKey 反推回年代與題數。題數要從這裡拿，不能採信前端送的 count ——
// 那是防機器人下限（一題至少 0.8 秒）的唯一依據，被歸零就形同沒有。
function parseBoardKey(key) {
  const i = String(key == null ? "" : key).lastIndexOf("_");
  if (i < 0) return null;
  const era = key.slice(0, i);
  const n = Math.floor(Number(key.slice(i + 1)));
  if (!ERAS.includes(era) || !TIMED_COUNTS.includes(n)) return null;
  return { era, count: n };
}

function boardKey(era, count) {
  if (!ERAS.includes(era)) return null;
  const n = Math.floor(Number(count));
  if (!TIMED_COUNTS.includes(n)) return null;
  return era + "_" + n;
}

// 回傳 true 代表「還在額度內、可以放行」。
// 計數器本身壞掉時一律放行 —— 寧可少擋一些，也不要因為附屬機制故障就讓人玩不了。
async function withinRate(env, request, bucket, limit) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  try {
    const stub = env.PLAYERS.get(env.PLAYERS.idFromName("ip:" + bucket + ":" + ip));
    const res = await stub.fetch("https://do/idx/rate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit }),
    });
    const d = await res.json();
    return d && d.ok !== false;
  } catch (e) {
    return true;
  }
}

/* ---------- 從舊後端搬家 ---------- */

// 2026-09-19 這個 Worker 從 sound-gap-detective-api 改名成 earsleuth-api。
// Cloudflare 把改名當成全新的 Worker，舊的 Durable Object 資料完全接不回來，
// 於是有人的檔案還留在那邊。這裡留一條路：拿著舊接回碼來接回時，
// 我們自己去舊後端撈，撈到就整份搬過來。
//
// 2026-09-20 舊後端已經停用，wrangler.toml 裡的 LEGACY service binding 也拿掉了，
// 所以 env.LEGACY 不存在、這段自動失效。程式留著是因為哪天再搬一次就用得上 ——
// 把 binding 加回去就會重新運作。注意同帳號的 Worker 不能直接 fetch，一定要走 binding。

// 從別處匯入的統計不能照單全收 —— 萬一舊資料壞了或被動過手腳，
// 直接寫進來就等於把髒資料帶進新後端，排行榜會被污染。
function sanitizeStats(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const num = (v, max) => Math.max(0, Math.min(max, Math.floor(Number(v) || 0)));
  const out = {
    games: num(s.games, 100000),
    correct: num(s.correct, 1000000),
    total: num(s.total, 1000000),
    timedBest: {},
  };
  if (out.correct > out.total) out.correct = out.total;

  // 計時挑戰的最佳紀錄只收認得的榜別
  const tb = s.timedBest && typeof s.timedBest === "object" ? s.timedBest : {};
  for (const era of ERAS) {
    for (const count of TIMED_COUNTS) {
      const key = era + "_" + count;
      const ms = Math.floor(Number(tb[key]) || 0);
      if (ms > count * 800 && ms < 3 * 3600 * 1000) out.timedBest[key] = ms;
    }
  }

  const live = s.live && typeof s.live === "object" ? s.live : null;
  if (live) {
    out.live = {
      total: num(live.total, 100000000),
      bestStreak: num(live.bestStreak, 100000),
      rounds: num(live.rounds, 1000000),
      correct: num(live.correct, 1000000),
    };
    if (out.live.correct > out.live.rounds) out.live.correct = out.live.rounds;
  }
  return out;
}

// 拿接回碼去舊後端問，問到就搬過來。回傳的格式跟一般的 restore 一樣。
async function migrateFromLegacy(env, rc) {
  if (!env.LEGACY) return { ok: false, error: "not found" };

  let legacy = null;
  try {
    const res = await env.LEGACY.fetch("https://legacy/api/profile/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recoveryCode: rc }),
    });
    legacy = await res.json();
  } catch (e) {
    // 舊後端連不上就當作沒這組碼，不要把使用者卡在這裡
    console.error("legacy fetch threw:", String(e && e.message || e));
    return { ok: false, error: "not found" };
  }
  if (!legacy || !legacy.ok || !legacy.profile || !legacy.profile.id) {
    console.error("legacy said:", JSON.stringify(legacy));
    return { ok: false, error: "not found" };
  }

  const playerId = legacy.profile.id;

  // 先把接回碼的索引搶下來。搶不到代表已經有人搬過了，那就照一般流程走。
  const idx = env.PLAYERS.get(env.PLAYERS.idFromName("rc:" + rc));
  await idx.fetch("https://do/idx/claim", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ playerId }),
  });

  const stub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + playerId));
  const res = await stub.fetch("https://do/internal/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      profile: Object.assign({}, legacy.profile, {
        recoveryCode: rc,
        token: legacy.token,
      }),
    }),
  });
  return await res.json().catch(() => ({ ok: false, error: "import failed" }));
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders() });
    }

    if (path === "/api/create-room" && request.method === "POST") {
      if (!(await withinRate(env, request, "room", CREATE_ROOM_PER_HOUR))) {
        return json({ ok: false, error: "too many rooms" }, 429);
      }
      const body = await request.json().catch(() => ({}));
      // 隨機挑一個 4 位數房號；萬一撞到別的還在跑的房間（機率很低）就重試
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = randCode();
        const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        const res = await stub.fetch("https://do/init", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: body.name, code }),
        });
        const data = await res.json();
        if (data.ok) return json(data);
      }
      return json({ ok: false, error: "could not allocate room code" }, 500);
    }

    // 這個要擺在通用的 /api/ 分支前面，否則會被當成「沒帶房號」直接回 400。
    // 雲端版沒有區網 IP 可以分享，回 null 讓前端改用目前網址當分享連結。
    if (path === "/api/server-info") {
      return json({ ok: true, lanIp: null, port: null, cloud: true });
    }

    // ---------- 個人檔案 ----------
    // 這一段也要擺在通用的 /api/ 轉送前面：個人檔案跟房間無關，沒有房號，
    // 掉到下面那段會直接被當成「missing code」回 400。
    if (path.startsWith("/api/profile")) {
      const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};

      // 建檔：先搶一組沒人用過的接回碼，搶到了才真的把玩家檔案寫下去。
      // 順序反過來的話，接回碼萬一撞號就會有兩個人指到同一份檔案。
      if (path === "/api/profile/create" && request.method === "POST") {
        if (!(await withinRate(env, request, "profile", CREATE_PROFILE_PER_HOUR))) {
          return json({ ok: false, error: "too many profiles" }, 429);
        }
        const playerId = randomId(12);

        /* 名字要唯一，所以先登記再建檔。反過來的話，兩個人同時用同一個名字送出，
           兩份檔案都會存下去，等發現撞名已經來不及拆了。 */
        const nick = cleanNick(body.nick);
        if (!(await claimNick(env, nick, playerId))) {
          return json({ ok: false, error: "nick taken" }, 409);
        }

        let recoveryCode = null;
        for (let attempt = 0; attempt < 5; attempt++) {
          const cand = randRecoveryCode();
          const idx = env.PLAYERS.get(env.PLAYERS.idFromName("rc:" + cand));
          const r = await idx.fetch("https://do/idx/claim", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ playerId }),
          });
          const d = await r.json();
          if (d.ok) { recoveryCode = cand; break; }
        }
        if (!recoveryCode) {
          // 檔案沒建成，名字就不能留著佔位，不然那個名字永遠沒人用得到
          await releaseNick(env, nick, playerId);
          return json({ ok: false, error: "could not allocate recovery code" }, 500);
        }

        const stub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + playerId));
        const res = await stub.fetch("https://do/api/profile/create", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ playerId, recoveryCode, nick, avatar: body.avatar, nameOwned: true }),
        });
        const created = await res.json().catch(() => ({ ok: false }));
        if (!created.ok) await releaseNick(env, nick, playerId);
        return json(created, res.status);
      }

      /* 註銷帳號。要跨三個 Durable Object，所以不能走下面那條「原封不動轉給
         玩家自己的 DO」的通道，得在這裡自己串。 */
      if (path === "/api/profile/delete" && request.method === "POST") {
        const pid = body.playerId;
        if (!pid || !body.token) return json({ ok: false, error: "missing playerId" }, 400);
        const pStub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + pid));

        // ① 先驗身分，順便拿接回碼
        const preRes = await pStub.fetch("https://do/internal/pre-delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: body.token }),
        });
        const pre = await preRes.json().catch(() => ({ ok: false }));
        if (!pre.ok) return json(pre, preRes.status);

        // ② 刪檔案。先刪這個 —— 檔案一不在，任何端點都回 404，
        //    就算下面兩步失敗，也不會留下半個還能用的帳號。
        const delRes = await pStub.fetch("https://do/api/profile/delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: body.token }),
        });
        const del = await delRes.json().catch(() => ({ ok: false }));
        if (!del.ok) return json(del, delRes.status);

        // ③ 名字放回去，不然帳號沒了那個名字卻永遠佔著沒人用得到
        if (pre.nick) await releaseNick(env, pre.nick, pid);

        // ④ 從每個好友的清單上拿掉，不然對方會留著一張查不到資料的幽靈卡片
        const 清掉好友 = await 從好友清單上移除(env, pid, pre.friendIds);

        // ⑤ 釋放接回碼，讓那串碼可以重新發給別人
        if (pre.recoveryCode) {
          try {
            const idx = env.PLAYERS.get(env.PLAYERS.idFromName("rc:" + pre.recoveryCode));
            await idx.fetch("https://do/idx/release", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ playerId: pid }),
            });
          } catch (e) { console.error("release rc failed:", String(e && e.message || e)); }
        }

        // ⑥ 從所有排行榜上撤下來。不清的話，帳號沒了但暱稱和成績還掛在榜上。
        const 榜 = [];
        for (const era of ERAS) for (const n of TIMED_COUNTS) 榜.push(era + "_" + n);
        榜.push("live_total", "live_streak");
        let 清掉幾張 = 0;
        for (const name of 榜) {
          try {
            const stub = env.BOARDS.get(env.BOARDS.idFromName("lb:" + name));
            const r = await stub.fetch("https://do/forget", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ playerId: pid }),
            });
            const d = await r.json().catch(() => ({}));
            if (d && d.removed) 清掉幾張++;
          } catch (e) { console.error("forget " + name + " failed:", String(e && e.message || e)); }
        }

        return json({ ok: true, deleted: true, boardsCleared: 清掉幾張, friendsCleared: 清掉好友 });
      }

      // 接回：拿接回碼去索引 DO 換回 playerId，再照一般流程往那個人的 DO 打
      let playerId = body.playerId || url.searchParams.get("playerId") || null;
      if (path === "/api/profile/restore" && request.method === "POST") {
        const rc = normalizeRecoveryCode(body.recoveryCode);
        if (!rc) return json({ ok: false, error: "bad recovery code" }, 400);
        const idx = env.PLAYERS.get(env.PLAYERS.idFromName("rc:" + rc));
        const r = await idx.fetch("https://do/idx/lookup");
        const d = await r.json().catch(() => ({ ok: false }));
        if (d.ok) {
          playerId = d.playerId;
        } else {
          // 這個後端沒有這組碼，去舊後端撈撈看。撈到就整份搬過來，
          // 使用者不需要知道發生過搬家這件事，輸入舊碼照樣接得回來。
          const migrated = await migrateFromLegacy(env, rc);
          if (!migrated.ok) return json({ ok: false, error: "not found" }, 404);
          return json(migrated);
        }
      }

      /* 改名字。名字唯一，所以不能直接轉給玩家自己的 DO —— 要先去索引登記新的，
         登記成功才真的改，改完再把舊的放掉。順序反過來（先改再登記）的話，
         登記失敗就會留下一個「畫面上叫 A、索引裡還是 B」的帳號。 */
      if (path === "/api/profile/update" && body.nick != null) {
        const me = await authProfile(env, playerId, body.token);
        if (!me) return json({ ok: false, error: "bad token" }, 403);
        const 新名字 = cleanNick(body.nick);
        if (nickKey(新名字) !== nickKey(me.nick)) {
          if (!(await claimNick(env, 新名字, playerId))) {
            return json({ ok: false, error: "nick taken" }, 409);
          }
          const stub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + playerId));
          const res = await stub.fetch("https://do/api/profile/update", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...body, playerId, nick: 新名字, nameOwned: true }),
          });
          const d = await res.json().catch(() => ({ ok: false }));
          // 改成功才放掉舊名字；改失敗就把剛登記的新名字還回去
          if (d.ok) await releaseNick(env, me.nick, playerId);
          else await releaseNick(env, 新名字, playerId);
          return json(d, res.status);
        }
      }

      if (!playerId) return json({ ok: false, error: "missing playerId" }, 400);
      const stub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + playerId));
      const res = await stub.fetch("https://do" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, playerId }),
      });
      return json(await res.json().catch(() => ({ ok: false, error: "bad upstream response" })), res.status);
    }

    /* ---------- 管理用：清掉一個帳號 ----------
       不需要那個帳號的 token，所以一定要 ADMIN_KEY。
       清的順序跟本人註銷一樣：先拿資料 → 刪檔案 → 放掉名字與接回碼 → 清榜。
       先刪檔案是因為檔案一不在，任何端點都回 404，就算後面幾步失敗，
       也不會留下一個還能用的帳號。 */
    if (path === "/api/admin/profile-purge" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (!env.ADMIN_KEY || body.key !== env.ADMIN_KEY) {
        return json({ ok: false, error: "forbidden" }, 403);
      }
      const pid = String(body.playerId || "");
      if (!pid) return json({ ok: false, error: "missing playerId" }, 400);

      const pStub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + pid));
      const infoRes = await pStub.fetch("https://do/internal/admin-purge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const info = await infoRes.json().catch(() => ({ ok: false }));
      if (!info.ok) return json(info, infoRes.status);

      const 清掉好友 = await 從好友清單上移除(env, pid, info.friendIds);
      if (info.nick) await releaseNick(env, info.nick, pid);
      if (info.recoveryCode) {
        try {
          await env.PLAYERS.get(env.PLAYERS.idFromName("rc:" + info.recoveryCode))
            .fetch("https://do/idx/release", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ playerId: pid }),
            });
        } catch (e) { console.error("purge: release rc failed", String(e)); }
      }

      const 榜 = [];
      for (const era of ERAS) for (const n of TIMED_COUNTS) 榜.push(era + "_" + n);
      榜.push("live_total", "live_streak");
      let 清掉幾張 = 0;
      for (const name of 榜) {
        try {
          const r = await env.BOARDS.get(env.BOARDS.idFromName("lb:" + name)).fetch("https://do/forget", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ playerId: pid }),
          });
          const d = await r.json().catch(() => ({}));
          if (d && d.removed) 清掉幾張++;
        } catch (e) { /* 單張清不掉不該讓整個清除失敗 */ }
      }
      return json({ ok: true, purged: pid, nick: info.nick || null, boardsCleared: 清掉幾張, friendsCleared: 清掉好友 });
    }

    // ---------- 管理用 ----------
    // 把某一筆成績從榜上移除。公開排行榜本來就需要這個 —— 有人灌不實成績時
    // 總得有辦法拿掉，不然那一筆會永遠卡在第一名打擊真正的玩家。
    // 需要 ADMIN_KEY，那是 Cloudflare 的 secret，不在程式碼裡也不會進版控
    // （設定方式：wrangler secret put ADMIN_KEY）。
    // 跟 /api/leaderboard/forget 不同：那支是玩家撤下自己的紀錄、要本人的 token，
    // 這支是管理者移除別人的。
    if (path === "/api/admin/board-remove" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (!env.ADMIN_KEY || body.key !== env.ADMIN_KEY) {
        return json({ ok: false, error: "forbidden" }, 403);
      }
      // 計時挑戰的榜是 era_count，競速的兩張是 live_total / live_streak
      const name = body.kind
        ? "live_" + (body.kind === "streak" ? "streak" : "total")
        : boardKey(body.era, body.count);
      if (!name) return json({ ok: false, error: "bad board" }, 400);
      if (!body.playerId) return json({ ok: false, error: "missing playerId" }, 400);

      const stub = env.BOARDS.get(env.BOARDS.idFromName("lb:" + name));
      const res = await stub.fetch("https://do/forget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ playerId: body.playerId }),
      });
      return json(await res.json().catch(() => ({ ok: false })), res.status);
    }

    /* ---------- 聊天 ----------
       只有好友聊得起來。讀訊息不另外查好友關係 —— 聊天室的位址是用
       「自己的 id」算出來的，而 id 已經被 token 驗過，所以誰都只讀得到
       自己有份的對話。刪好友時會把整間聊天室清掉，所以不是好友就是空的。

       送訊息就一定要查：不查的話，任何人知道你的 id 就能丟訊息給你。 */
    if (path.startsWith("/api/chat/") && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const me = await authProfile(env, body.playerId, body.token);
      if (!me) return json({ ok: false, error: "bad token" }, 403);
      const friendId = String(body.friendId || "");
      if (!friendId) return json({ ok: false, error: "missing friend" }, 400);
      const myStub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + me.id));
      const 打 = (stub, p, b) => stub.fetch("https://do" + p, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(b || {}),
      }).then((r) => r.json().catch(() => ({ ok: false })));

      // 讀。前端帶上次看到的 seq，只拿新的 —— 輪詢時不用每次搬整份紀錄回去。
      if (path === "/api/chat/list") {
        const r = await chatRoom(env, me.id, friendId).fetch("https://do/chat/list", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ since: body.since }),
        }).then((r) => r.json().catch(() => ({ ok: false })));
        return json(r);
      }

      /* 收回自己送出的訊息。是不是本人由聊天室那邊比對 from 決定 ——
         這裡的 me.id 已經被 token 驗過，傳進去就是可信的。 */
      if (path === "/api/chat/recall") {
        const r = await chatRoom(env, me.id, friendId).fetch("https://do/chat/recall", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ from: me.id, seq: body.seq }),
        }).then((r) => r.json().catch(() => ({ ok: false })));
        if (!r.ok) return json(r, r.error === "too late" || r.error === "not yours" ? 403 : 404);
        /* 收回的如果就是那張邀請，對方畫面上那個「同意／拒絕」也要跟著消失 ——
           不然按下去會進到一間已經被收回的房。 */
        const themStub2 = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + friendId));
        await 打(themStub2, "/internal/invite-clear", { fromId: me.id, seq: body.seq });
        /* 刻意不去扣對方的未讀。未讀是一個計數，不是逐則的已讀狀態 ——
           聊天室不知道對方讀過哪幾則，所以對方早就讀過那一則的時候，
           這一扣扣掉的會是另一則還沒讀的：
             A 送 msg1 → B 讀了（歸零）→ A 送 msg2（未讀 1）
             → A 收回 msg1 → 變成 0，但 msg2 其實還沒讀。
           紅點少算比多算危險：多算只是點進去看到一塊「訊息已收回」，
           少算會讓真正的新訊息完全不出現。 */
        return json(r);
      }

      // 把跟這個人的未讀歸零。前端只在真的有未讀時才打，不然輪詢會白跑一趟。
      if (path === "/api/chat/mark-read") {
        return json(await 打(myStub, "/internal/chat-read", { friendId }));
      }

      if (path === "/api/chat/send") {
        if (!(await withinRate(env, request, "chat", CHAT_SEND_PER_HOUR))) {
          return json({ ok: false, error: "too many messages" }, 429);
        }
        /* 邀請是一則帶著房號的訊息。房號一定要照格式擋 —— 不擋的話，
           這個欄位會變成一個「可以塞任意字串、而且會顯示在對方畫面上」的洞。
           仍然接受 4 位：加長房號之前開的房間可能還在跑。 */
        const kind = body.kind === "invite" ? "invite" : "text";
        const room = kind === "invite" ? String(body.room || "").trim() : "";
        if (kind === "invite" && !/^\d{4,6}$/.test(room)) {
          return json({ ok: false, error: "bad room" }, 400);
        }
        // 邀請的文字是前端給的固定句子，就算是空的也還有房號可以顯示
        const text = cleanText(body.text, MAX_CHAT_LEN);
        if (!text && kind !== "invite") return json({ ok: false, error: "empty" }, 400);

        // 送訊息一定要確認是好友。少了這一關，知道你 id 的人就能丟訊息給你。
        const 我的 = await 打(myStub, "/api/friends/list", { playerId: me.id, token: body.token });
        if (!(我的.friends || []).some((f) => f.id === friendId)) {
          return json({ ok: false, error: "not friends" }, 403);
        }

        const r = await chatRoom(env, me.id, friendId).fetch("https://do/chat/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ from: me.id, text, kind, room }),
        }).then((r) => r.json().catch(() => ({ ok: false })));
        if (!r.ok) return json(r, 500);

        /* 未讀記在收訊者自己的檔案上，不是記在聊天室裡。
           記在聊天室的話，好友清單上那一排紅點要一間一間翻過去才算得出來。 */
        const themStub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + friendId));
        await 打(themStub, "/internal/chat-unread", { fromId: me.id });
        /* 邀請另外在對方的檔案上放一份。只放在聊天室的話，要對方剛好打開
           那個聊天室才看得到；放在檔案上，輪詢就能讓它在任何一頁跳出來。 */
        if (kind === "invite") {
          await 打(themStub, "/internal/invite-set", {
            invite: { fromId: me.id, nick: me.nick, avatar: me.avatar, room, seq: r.msg.seq, at: Date.now() },
          });
        }
        return json(r);
      }

      return json({ ok: false, error: "not found" }, 404);
    }

    /* ---------- 好友 ----------
       擺在通用 /api/ 轉送前面（好友沒有房號）。

       每一支都先驗 token，搜尋也不例外 —— 不驗的話這支就是一個
       「餵名字進去就吐出別人戰績」的公開端點，誰都能拿去掃整個遊戲。 */
    if (path.startsWith("/api/friends/") && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const me = await authProfile(env, body.playerId, body.token);
      if (!me) return json({ ok: false, error: "bad token" }, 403);
      const myStub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + me.id));
      const 打 = (stub, p, b) => stub.fetch("https://do" + p, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(b || {}),
      }).then((r) => r.json().catch(() => ({ ok: false })));

      /* 給輪詢用的小回應：只回「有沒有東西要我處理」。
         前端每幾秒打一次，所以刻意不帶好友清單那一大包。 */
      if (path === "/api/friends/ping") {
        return json(await 打(myStub, "/internal/ping", {}));
      }

      /* 同意或拒絕一個邀請。兩種都會把待回應那一格清掉；
         順便把聊天室裡那張卡片標起來，邀請的人回頭看才知道結果 —— 那是
         兩邊都看得到、而且本來就會同步（靠 rev）的地方。 */
      if (path === "/api/friends/invite-respond") {
        const 這份 = await 打(myStub, "/internal/invite-take", {});
        const inv = 這份.invite;
        if (!inv) return json({ ok: true, gone: true });
        const accept = body.accept === true;
        await chatRoom(env, me.id, inv.fromId).fetch("https://do/chat/answer-invite", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ seq: inv.seq, answer: accept ? "accept" : "decline" }),
        }).catch(() => {});
        return json({ ok: true, accepted: accept, room: inv.room });
      }

      // 三份清單一起回。前端靠它判斷每個人該顯示「加好友」還是「已送出」，
      // 所以不需要另外有一支「我跟這個人是什麼關係」的端點。
      if (path === "/api/friends/list") {
        return json(await 打(myStub, "/api/friends/list", { playerId: me.id, token: body.token }));
      }

      // 用名字找人。名字是唯一的，所以這是精準查找，不是模糊搜尋。
      if (path === "/api/friends/search") {
        const id = await lookupNick(env, body.nick);
        const found = id ? await publicProfileOf(env, id) : null;
        return json({ ok: true, found: found || null, self: !!found && found.id === me.id });
      }

      if (path === "/api/friends/request") {
        if (!(await withinRate(env, request, "friendreq", FRIEND_REQUEST_PER_HOUR))) {
          return json({ ok: false, error: "too many requests" }, 429);
        }
        const targetId = String(body.targetId || "");
        if (!targetId) return json({ ok: false, error: "missing target" }, 400);
        if (targetId === me.id) return json({ ok: false, error: "self" }, 400);
        const them = await publicProfileOf(env, targetId);
        if (!them) return json({ ok: false, error: "not found" }, 404);

        /* 對方剛好也寄了一封給我 —— 那兩邊的意思已經一致，沒必要讓誰再按一次確認。
           直接當成接受，不然會變成兩個人互相盯著對方的邀請，等對方先動。 */
        const 我的 = await 打(myStub, "/api/friends/list", { playerId: me.id, token: body.token });
        const themStub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + targetId));
        if ((我的.incoming || []).some((f) => f.id === targetId)) {
          await 打(myStub, "/internal/friend-respond", { fromId: targetId, accept: true, card: friendCard(them) });
          await 打(themStub, "/internal/friend-resolved", { byId: me.id, accept: true, card: friendCard(me) });
          return json({ ok: true, becameFriends: true });
        }
        if ((我的.friends || []).some((f) => f.id === targetId)) return json({ ok: true, already: true });

        // 先寫對方的收件匣，寫成功了才記在自己的寄件匣 —— 反過來的話，
        // 對方那邊失敗時我會看到一封「已送出」但對方永遠收不到的邀請。
        const r = await 打(themStub, "/internal/friend-incoming", { from: friendCard(me) });
        if (!r.ok) return json(r, 409);
        await 打(myStub, "/internal/friend-outgoing", { to: friendCard(them) });
        return json({ ok: true });
      }

      if (path === "/api/friends/respond") {
        const fromId = String(body.fromId || "");
        if (!fromId) return json({ ok: false, error: "missing from" }, 400);
        const accept = body.accept === true;
        const them = await publicProfileOf(env, fromId);
        const themStub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + fromId));
        // 先處理自己這邊 —— 對方的檔案就算已經不在了（註銷掉了），
        // 我的收件匣也該清掉，不然那封邀請會永遠卡在那裡按不掉。
        const mine = await 打(myStub, "/internal/friend-respond", { fromId, accept, card: friendCard(them) });
        if (them) await 打(themStub, "/internal/friend-resolved", { byId: me.id, accept, card: friendCard(me) });
        return json(mine);
      }

      if (path === "/api/friends/remove") {
        const friendId = String(body.friendId || "");
        if (!friendId) return json({ ok: false, error: "missing friend" }, 400);
        await 打(myStub, "/internal/friend-remove", { friendId });
        // 單方面刪會留下一邊看得到、一邊看不到的狀態，所以兩邊都拿掉
        const themStub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + friendId));
        await 打(themStub, "/internal/friend-remove", { friendId: me.id });
        /* 聊天紀錄不用在這裡清 —— 上面兩次 friend-remove 各自會清一次
           （同一間，刪兩次無害）。這樣註銷帳號那條路也跟著一起處理掉了。 */
        return json({ ok: true });
      }

      return json({ ok: false, error: "not found" }, 404);
    }

    // ---------- 排行榜 ----------
    // 同樣要擺在通用 /api/ 轉送前面（排行榜沒有房號）
    if (path.startsWith("/api/leaderboard")) {
      const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};

      // 讀榜：公開資料，不需要身分。帶 playerId 的話會順便算出「我第幾名」。
      if (path === "/api/leaderboard") {
        const key = boardKey(
          url.searchParams.get("era") || body.era,
          url.searchParams.get("count") || body.count
        );
        if (!key) return json({ ok: false, error: "bad board" }, 400);
        const me = body.playerId || url.searchParams.get("playerId") || "";
        const stub = env.BOARDS.get(env.BOARDS.idFromName("lb:" + key));
        const res = await stub.fetch("https://do/list?playerId=" + encodeURIComponent(me));
        return json(await res.json().catch(() => ({ ok: false })), res.status);
      }

      // 全場競速的長期榜。這兩張榜沒有對外的寫入路徑，只有 LiveDO 在每回合結算後寫進去，
      // 所以這裡只需要讀。
      if (path === "/api/leaderboard/live") {
        const kind = url.searchParams.get("kind") || body.kind;
        if (kind !== "total" && kind !== "streak") return json({ ok: false, error: "bad kind" }, 400);
        const me = body.playerId || url.searchParams.get("playerId") || "";
        const stub = env.BOARDS.get(env.BOARDS.idFromName("lb:live_" + kind));
        const res = await stub.fetch("https://do/list?playerId=" + encodeURIComponent(me));
        return json(await res.json().catch(() => ({ ok: false })), res.status);
      }

      // 上傳成績：先跟玩家自己的 DO 驗 token，驗過了才准動榜單。
      // 少了這一步，任何人知道別人的 playerId 就能替他灌一筆假成績。
      if (path === "/api/leaderboard/submit" && request.method === "POST") {
        const key = boardKey(body.era, body.count);
        if (!key) return json({ ok: false, error: "bad board" }, 400);

        // 這裡刻意不看 body.ms。時間由玩家自己的 DO 依據開跑時的時間戳算出來，
        // 前端連「我花了幾秒」這件事都沒有發言權。
        const pStub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + body.playerId));
        const vRes = await pStub.fetch("https://do/api/profile/timed", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: body.token, boardKey: key, runId: body.runId }),
        });
        const v = await vRes.json().catch(() => ({ ok: false, error: "bad upstream response" }));
        if (!v.ok) return json(v, vRes.status);
        const ms = v.ms;

        // 榜單上存的是當下的暱稱與頭像。之後改名不會回頭改已經上榜的那一筆，
        // 但下次再破自己的紀錄時就會一起更新。
        const stub = env.BOARDS.get(env.BOARDS.idFromName("lb:" + key));
        const res = await stub.fetch("https://do/submit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ playerId: body.playerId, nick: v.profile.nick, avatar: v.profile.avatar, ms }),
        });
        const d = await res.json().catch(() => ({ ok: false, error: "bad upstream response" }));
        return json(Object.assign({}, d, { isPersonalBest: v.isBest, ms }), res.status);
      }

      // 把自己從某張榜上撤下來。要帶 token，所以只動得了自己那一筆。
      if (path === "/api/leaderboard/forget" && request.method === "POST") {
        const key = boardKey(body.era, body.count);
        if (!key) return json({ ok: false, error: "bad board" }, 400);

        const pStub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + body.playerId));
        const vRes = await pStub.fetch("https://do/api/profile/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: body.token }),
        });
        const v = await vRes.json().catch(() => ({ ok: false, error: "bad upstream response" }));
        if (!v.ok) return json(v, vRes.status);

        const stub = env.BOARDS.get(env.BOARDS.idFromName("lb:" + key));
        const res = await stub.fetch("https://do/forget", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ playerId: body.playerId }),
        });
        return json(await res.json().catch(() => ({ ok: false, error: "bad upstream response" })), res.status);
      }

      return json({ ok: false, error: "not found" }, 404);
    }

    // ---------- 全場同題即時競速 ----------
    // 全站只有一個場次（idFromName 固定用 live:main）。分年代開三個頻道的話，
    // 本來人就不多還被拆三份，每個頻道都只剩自己一個人在跑。
    if (path.startsWith("/api/live/")) {
      const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
      if (!body.playerId) return json({ ok: false, error: "missing playerId" }, 400);

      // 進場、作答、離場都要驗身分。playerId 會出現在即時排行榜的資料裡，
      // 任何同場玩家都拿得到 —— 不驗的話，知道 id 就能替別人送錯答案，
      // 或是直接把他踢出比賽讓分數歸零。
      // 查詢狀態不驗，那隻是唯讀的。
      let nick = null;
      let avatar = null;
      if (path === "/api/live/join" || path === "/api/live/answer" || path === "/api/live/leave") {
        const pStub = env.PLAYERS.get(env.PLAYERS.idFromName("player:" + body.playerId));
        const vRes = await pStub.fetch("https://do/api/profile/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: body.token }),
        });
        const v = await vRes.json().catch(() => ({ ok: false, error: "bad upstream response" }));
        if (!v.ok) return json(v, vRes.status);
        // 暱稱與頭像一律以伺服器上的為準，不採信前端送來的，免得有人冒名
        nick = v.profile.nick;
        avatar = v.profile.avatar;
      }

      const stub = env.LIVE.get(env.LIVE.idFromName("live:main"));
      const res = await stub.fetch("https://do" + path.replace("/api", ""), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.assign({}, body, { nick, avatar })),
      });
      return json(await res.json().catch(() => ({ ok: false, error: "bad upstream response" })), res.status);
    }

    if (path.startsWith("/api/")) {
      let code = url.searchParams.get("code");
      let bodyText = null;
      if (request.method === "POST") {
        bodyText = await request.text();
        try {
          const parsed = JSON.parse(bodyText);
          if (parsed && parsed.code) code = parsed.code;
        } catch (e) {}
      }
      if (!code) return json({ ok: false, error: "missing code" }, 400);

      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      const forwardInit = { method: request.method, headers: { "Content-Type": "application/json" } };
      if (bodyText !== null) forwardInit.body = bodyText;
      const res = await stub.fetch("https://do" + path + url.search, forwardInit);
      const data = await res.json().catch(() => ({ ok: false, error: "bad upstream response" }));
      return json(data, res.status);
    }

    return json({ ok: false, error: "not found" }, 404);
  },
};

export class RoomDO {
  constructor(state, env) {
    this.state = state;
    this.room = null;
    this.state.blockConcurrencyWhile(async () => {
      this.room = (await this.state.storage.get("room")) || null;
    });
  }

  now() {
    return Date.now();
  }

  async save() {
    if (this.room) await this.state.storage.put("room", this.room);
  }

  newPlayerId() {
    return crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  }

  // 房間專用的密鑰。playerId 會隨房間狀態廣播給全房（名單上要顯示誰是誰），
  // 所以它不能兼任「證明我是我」的憑證 —— 不然同房任何人都能用你的 id
  // 替你作答、用你的名義發言、甚至把你踢出房間。
  // 密鑰只在加入的當下回給本人，之後每一次寫入都要帶上。
  newSecret() {
    return crypto.randomUUID().replace(/-/g, "");
  }

  // 所有會改動房間狀態的請求都要先過這裡。通過回傳 playerId，不通過回 null。
  authed(body) {
    const pid = body && body.playerId && String(body.playerId);
    if (!pid) return null;
    const p = this.room.players[pid];
    if (!p) return null;
    // 這個機制上線前建立的舊房間沒有密鑰，一律當作驗不過，讓他們重新加入拿一組。
    // 留一條「沒有密鑰就放行」的相容路徑等於留後門，攻擊者只要不帶密鑰即可。
    if (!p.secret || body.secret !== p.secret) return null;
    return pid;
  }

  // 把「早就離線但沒送出 leave-room」的人清掉（例如瀏覽器當掉、斷網）。
  // 不清的話，那個人重新加入就會在名單裡出現兩次。
  pruneGhosts() {
    const room = this.room;
    if (!room) return;
    const now = this.now();
    const ids = Object.keys(room.players);
    if (ids.length <= 1) return; // 只剩一個人就別踢了，不然房間會直接空掉
    let removed = false;
    for (const id of ids) {
      const p = room.players[id];
      if (p.lastSeen && now - p.lastSeen > GHOST_MS) {
        delete room.players[id];
        delete room.answers[id];
        removed = true;
      }
    }
    if (removed && !room.players[room.hostPlayerId]) {
      room.hostPlayerId = Object.keys(room.players)[0] || room.hostPlayerId;
    }
  }

  // 房主不用按準備（他按難度開始就等於準備好了），只看其他人。
  everyoneReady() {
    const room = this.room;
    if (!room) return false;
    const others = Object.keys(room.players).filter((id) => id !== room.hostPlayerId);
    if (others.length === 0) return false;
    return others.every((id) => room.players[id].ready);
  }

  clearReady() {
    if (!this.room) return;
    for (const id of Object.keys(this.room.players)) this.room.players[id].ready = false;
  }

  touch(playerId) {
    if (this.room && playerId && this.room.players[playerId]) {
      this.room.players[playerId].lastSeen = this.now();
    }
  }

  advancePhase() {
    const room = this.room;
    if (!room) return;
    const now = this.now();
    const elapsed = now - room.phaseStartedAt;

    if (room.phase === "countdown") {
      if (elapsed >= 3000) {
        room.phase = "playing";
        room.phaseStartedAt = now;
        room.answers = {};
      }
      return;
    }

    if (room.phase === "playing") {
      /* 每個人一題只能答一次（submit-answer 那邊用 !room.answers[playerId] 擋著），
         等所有人都答完、或片段放完，才公布答案。

         原本是「只要有人答對就立刻公布」，結果第一個答對的人會直接把那一題
         結束掉，其他人連按都還沒按到 —— 兩個人反應差一秒，慢的那個整局
         可能一題都答不到。得分規則沒變：答對而且最快的那一個，
         所以「最先答對的人得分」照樣成立，只是大家都真的有機會按。 */
      const keys = Object.keys(room.answers);
      const allAnswered = keys.length >= Object.keys(room.players).length;
      const clipMs = (Number(room.clipSeconds[room.index]) || 0) * 1000 + 3000;
      if (allAnswered || elapsed >= clipMs) {
        let winnerId = null;
        let bestMs = Infinity;
        for (const k of keys) {
          const a = room.answers[k];
          if (a.correct && a.atMs < bestMs) {
            bestMs = a.atMs;
            winnerId = k;
          }
        }
        if (winnerId && room.players[winnerId]) room.players[winnerId].score++;
        room.lastRoundWinnerId = winnerId;
        room.phase = "revealed";
        room.phaseStartedAt = now;
      }
      return;
    }

    if (room.phase === "revealed") {
      if (elapsed >= 4000) {
        if (room.index >= room.songIds.length - 1) {
          room.phase = "finished";
        } else {
          room.index++;
          room.phase = "countdown";
          room.phaseStartedAt = now;
          room.answers = {};
        }
      }
    }
  }

  /* 一題的四個選項（含正確答案），順序也在這裡定好。
     干擾選項從同年代的歌裡抽：跨年代抽的話難度會飄，而且同年代比較像真的在考人。
     用歌名排除重複 —— 同一首歌在歌庫裡可能有不同版本，兩個一樣的選項會很蠢。 */
  buildRoomOptions(songId) {
    const song = SONGS.find((x) => x.id === songId);
    if (!song) return null;   // 歌庫對不上就讓前端自己處理，不要整局開不起來
    const pool = SONGS.filter((x) => x.era === song.era);
    const ids = [song.id];
    const usedTitles = new Set([song.title]);
    let guard = 0;
    while (ids.length < 4 && guard++ < 400) {
      const cand = pool[Math.floor(Math.random() * pool.length)];
      if (!cand || usedTitles.has(cand.title)) continue;
      usedTitles.add(cand.title);
      ids.push(cand.id);
    }
    // 同年代的歌不夠四首（極端情況）就從全庫補，不然選項會少於四個
    guard = 0;
    while (ids.length < 4 && guard++ < 400) {
      const cand = SONGS[Math.floor(Math.random() * SONGS.length)];
      if (!cand || usedTitles.has(cand.title)) continue;
      usedTitles.add(cand.title);
      ids.push(cand.id);
    }
    for (let i = ids.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    return ids;
  }

  publicState() {
    const room = this.room;
    const currentSongId = room.songIds[room.index];
    const currentSong = currentSongId == null ? null : SONGS.find((x) => x.id === currentSongId);
    // 結算畫面也要看得到最後一題的答案，所以 finished 一起算揭曉
    const revealing = room.phase === "revealed" || room.phase === "finished";
    const players = Object.keys(room.players).map((id) => ({
      id,
      name: room.players[id].name,
      score: room.players[id].score,
      ready: !!room.players[id].ready,
      answered: Object.prototype.hasOwnProperty.call(room.answers, id),
    }));
    const winnerName =
      room.lastRoundWinnerId && room.players[room.lastRoundWinnerId]
        ? room.players[room.lastRoundWinnerId].name
        : null;
    return {
      ok: true,
      code: room.code,
      phase: room.phase,
      index: room.index,
      total: room.songIds.length,
      correctSongId: room.songIds[room.index] ?? null,
      // 這一題要播哪支影片，由伺服器告訴前端。
      // 前端自己查本機歌庫的話，版本比伺服器舊就查不到這首歌 ——
      // 封面變成 .../undefined/hqdefault.jpg、放不出聲音，揭曉時還會拋錯把對局凍住。
      videoId: currentSong ? currentSong.videoId : null,
      // 歌名與歌手只在揭曉後才送。作答階段送出去等於直接公布答案。
      correctTitle: revealing && currentSong ? currentSong.title : null,
      correctArtist: revealing && currentSong ? currentSong.artist : null,
      // 只送當前這一題的選項。整局 50 題全送會讓每 0.7 秒一次的輪詢白白變肥，
      // 而且提前把後面的答案送到前端等於可以偷看。
      optionIds: (room.optionIds && room.optionIds[room.index]) || null,
      optionTitles: (room.optionIds && room.optionIds[room.index])
        ? room.optionIds[room.index].map((id) => {
            const s = SONGS.find((x) => x.id === id);
            return s ? s.title : "";
          })
        : null,
      clipSeconds: room.clipSeconds[room.index] ?? null,
      start: room.starts[room.index] ?? null,
      phaseStartedAt: room.phaseStartedAt,
      serverNow: this.now(),
      hostPlayerId: room.hostPlayerId,
      allReady: this.everyoneReady(),
      players,
      lastRoundWinnerId: room.lastRoundWinnerId,
      lastRoundWinnerName: winnerName,
      chat: room.chat,
    };
  }

  json(obj, status = 200) {
    return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    let body = {};
    if (request.method === "POST") body = await request.json().catch(() => ({}));

    if (path === "/init") {
      if (this.room) return this.json({ ok: false, error: "exists" });
      const playerId = this.newPlayerId();
      const hostSecret = this.newSecret();
      const name = cleanRoomName(body.name, "Player1");
      this.room = {
        code: body.code,
        hostPlayerId: playerId,
        players: { [playerId]: { name, secret: hostSecret, score: 0, ready: false, lastSeen: this.now() } },
        nextPlayerNum: 2,
        diffKey: null,
        songIds: [],
        optionIds: [],
        clipSeconds: [],
        starts: [],
        index: 0,
        phase: "lobby",
        phaseStartedAt: this.now(),
        answers: {},
        lastRoundWinnerId: null,
        chat: [],
        chatSeq: 0,
      };
      await this.save();
      return this.json({ ok: true, code: this.room.code, playerId, name, secret: hostSecret });
    }

    if (!this.room) return this.json({ ok: false, error: "room not found" }, 404);
    const room = this.room;

    if (path === "/api/join-room") {
      this.pruneGhosts();
      // 同一個人重新連上來（重新整理、不小心關掉分頁又回來）就沿用原本的位子，
      // 不要再開一個新的，否則名單上會出現兩個同樣的人。
      const rejoinId = body.rejoinId && String(body.rejoinId);
      // 重連也要證明是本人。不驗的話，別人從名單抄走你的 id 就能接管你的位子與分數。
      if (rejoinId && room.players[rejoinId] && this.authed({ playerId: rejoinId, secret: body.secret })) {
        const nm = cleanRoomName(body.name, "");
        if (nm) room.players[rejoinId].name = nm;
        room.players[rejoinId].lastSeen = this.now();
        await this.save();
        return this.json({
          ok: true, playerId: rejoinId, name: room.players[rejoinId].name,
          secret: room.players[rejoinId].secret, rejoined: true,
        });
      }
      if (room.phase !== "lobby") return this.json({ ok: false, error: "already started" }, 409);
      if (Object.keys(room.players).length >= MAX_PLAYERS)
        return this.json({ ok: false, error: "room full" }, 409);
      const playerId = this.newPlayerId();
      const secret = this.newSecret();
      const name = cleanRoomName(body.name, "Player" + room.nextPlayerNum);
      room.nextPlayerNum++;
      room.players[playerId] = { name, secret, score: 0, ready: false, lastSeen: this.now() };
      await this.save();
      return this.json({ ok: true, playerId, name, secret });
    }

    if (path === "/api/start-game") {
      const me = this.authed(body);
      if (!me) return this.json({ ok: false, error: "bad secret" }, 403);
      if (me !== room.hostPlayerId) return this.json({ ok: false, error: "only host can start" }, 403);
      if (Object.keys(room.players).length < 2)
        return this.json({ ok: false, error: "need at least 2 players" }, 409);
      if (!this.everyoneReady())
        return this.json({ ok: false, error: "not everyone is ready" }, 409);
      if (room.phase !== "lobby") {
        return this.json(this.publicState());
      }
      room.diffKey = body.diffKey;
      // 只收前 MAX_QUESTIONS 題，而且一律轉成數字。
      // 原本是整包存下來，型別也不檢查 —— 送什麼進來就存什麼。
      const takeNums = (arr) =>
        (Array.isArray(arr) ? arr : []).slice(0, MAX_QUESTIONS).map((v) => Math.floor(Number(v)) || 0);
      room.songIds = takeNums(body.songIds);
      room.clipSeconds = takeNums(body.clipSeconds);
      room.starts = takeNums(body.starts);
      // 每一題的選項在這裡一次定好。開局才算，之後不會再變 ——
      // 每次輪詢現抽的話同一個人重整畫面後選項就不一樣了。
      room.optionIds = room.songIds.map((id) => this.buildRoomOptions(id));
      room.index = 0;
      room.phase = "countdown";
      room.phaseStartedAt = this.now();
      room.answers = {};
      await this.save();
      return this.json(this.publicState());
    }

    if (path === "/api/set-ready") {
      const pid = this.authed(body);
      if (!pid) return this.json({ ok: false, error: "bad secret" }, 403);
      room.players[pid].ready = !!body.ready;
      room.players[pid].lastSeen = this.now();
      await this.save();
      return this.json(this.publicState());
    }

    if (path === "/api/room-state") {
      // 每次輪詢都當成一次「我還在」的心跳
      this.touch(url.searchParams.get("playerId"));
      this.pruneGhosts();
      this.advancePhase();
      await this.save();
      return this.json(this.publicState());
    }

    if (path === "/api/submit-answer") {
      const playerId = this.authed(body);
      if (!playerId) return this.json({ ok: false, error: "bad secret" }, 403);
      this.touch(playerId);
      this.advancePhase();
      // 一題只收這個人的第一次作答。已經答過就直接忽略，不覆蓋也不報錯 ——
      // 連點兩下不該變成「改答案」，也不該跳出錯誤嚇人。
      if (room.phase === "playing" && !room.answers[playerId]) {
        const atMs = this.now() - room.phaseStartedAt;
        const correct = String(body.songId) === String(room.songIds[room.index]);
        room.answers[playerId] = { songId: body.songId, atMs, correct };
        this.advancePhase();
      }
      await this.save();
      return this.json(this.publicState());
    }

    if (path === "/api/return-to-lobby") {
      if (!this.authed(body)) return this.json({ ok: false, error: "bad secret" }, 403);
      // 只有在上一局已經結束時才能重置房間。
      // 否則上一局卡在結算畫面的人按下「回到房間」，會把別人正在玩的這一局整個洗掉。
      if (room.phase !== "finished") {
        return this.json(this.publicState());
      }
      room.phase = "lobby";
      room.phaseStartedAt = this.now();
      room.index = 0;
      room.songIds = [];
      room.optionIds = [];
      room.clipSeconds = [];
      room.starts = [];
      room.answers = {};
      room.lastRoundWinnerId = null;
      for (const pid of Object.keys(room.players)) room.players[pid].score = 0;
      this.clearReady(); // 下一局要重新按準備
      await this.save();
      return this.json(this.publicState());
    }

    if (path === "/api/leave-room") {
      const playerId = this.authed(body);
      if (!playerId) return this.json({ ok: false, error: "bad secret" }, 403);
      delete room.players[playerId];
      // 連他這一輪的作答一起清掉，否則「是不是大家都答完了」會多算一票
      delete room.answers[playerId];
      if (Object.keys(room.players).length === 0) {
        this.room = null;
        await this.state.storage.deleteAll();
        return this.json({ ok: true });
      }
      if (room.hostPlayerId === playerId) room.hostPlayerId = Object.keys(room.players)[0];
      await this.save();
      return this.json({ ok: true });
    }

    if (path === "/api/send-chat") {
      const playerId = this.authed(body);
      if (!playerId) return this.json({ ok: false, error: "bad secret" }, 403);
      // 聊天訊息一樣會出現在別人畫面上，同樣要擋掉看不見的字元與雙向控制碼
      const text = cleanText(body.text, 200);
      if (text.length > 0) {
        room.chatSeq++;
        room.chat.push({ id: room.chatSeq, playerId, name: room.players[playerId].name, text, ts: this.now() });
        if (room.chat.length > 50) room.chat = room.chat.slice(room.chat.length - 50);
      }
      await this.save();
      return this.json({ ok: true });
    }

    return this.json({ ok: false, error: "not found" }, 404);
  }
}

/* ===================== 個人檔案的 Durable Object =====================
   同一個 class 被拿來當兩種東西用，靠 key 的前綴分辨：
     player:<playerId>  → 真正的玩家檔案
     rc:<接回碼>         → 只存一個指標，把接回碼對回 playerId
   會這樣設計是因為 DO 只能用 key 直接定位，沒有「查詢」這種操作，
   想用接回碼找人就得自己做一層索引。
======================================================= */
export class PlayerDO {
  // env 是給名字索引用的：補登記名字時要去打另一個 Durable Object。
  // 少收這個參數的話 this.env 會是 undefined，而且是在 try 裡面爆掉，
  // 看起來就只是「登記失敗」，不會有任何錯誤訊息。
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    const body = await request.json().catch(() => ({}));

    /* ---- 接回碼索引 ---- */
    if (path === "/idx/claim") {
      // 已經被佔走就回 false，讓上層換一組再試，絕對不能覆蓋。
      // 但本來就是自己的要算成功 —— 舊帳號補登記名字時會重複呼叫到這裡，
      // 回 taken 的話它會以為自己的名字被別人搶走了。
      const owner = await this.state.storage.get("owner");
      if (owner) return owner === body.playerId ? json({ ok: true, already: true }) : json({ ok: false, error: "taken" });
      await this.state.storage.put("owner", body.playerId);
      return json({ ok: true });
    }
    // 頻率計數器。借用 PlayerDO 這個 class，用 "ip:<位址>" 當 key，
    // 跟玩家檔案（"player:<id>"）、接回碼索引（"rc:<碼>"）各走各的命名空間。
    if (path === "/idx/rate") {
      const now = Date.now();
      const windowMs = 60 * 60 * 1000;
      const limit = Math.max(1, Math.min(10000, Math.floor(Number(body.limit)) || 20));
      let rec = (await this.state.storage.get("rate")) || { count: 0, windowStart: 0 };
      // 整點式的視窗：過了一小時就重新計數。比滑動視窗粗糙，
      // 但不需要存每一次請求的時間戳，對這個規模夠用了。
      if (now - rec.windowStart > windowMs) rec = { count: 0, windowStart: now };
      rec.count += 1;
      await this.state.storage.put("rate", rec);
      return json({ ok: rec.count <= limit, count: rec.count, limit });
    }

    if (path === "/idx/lookup") {
      const owner = await this.state.storage.get("owner");
      return owner ? json({ ok: true, playerId: owner }) : json({ ok: false, error: "not found" }, 404);
    }

    // 註銷帳號時把這組接回碼釋放掉，之後可以重新發給別人。
    // 只認得出是哪個玩家的才放行 —— 不然知道別人的碼就能把它作廢。
    if (path === "/idx/release") {
      const owner = await this.state.storage.get("owner");
      if (owner && body.playerId && owner !== body.playerId) {
        return json({ ok: false, error: "not owner" }, 403);
      }
      await this.state.storage.deleteAll();
      return json({ ok: true });
    }

    /* ---- 聊天室 ----
       這幾條要擺在下面「找不到檔案就回 404」之前 —— 聊天室這個 instance
       本來就沒有玩家檔案，照那條規則會被一律擋掉。
       跟 rc: / nick: / ip: 一樣，是借用這個 class 的另一個命名空間。 */
    if (path === "/chat/list") {
      const msgs = (await this.state.storage.get("msgs")) || [];
      const since = Math.floor(Number(body.since)) || 0;
      return json({
        ok: true,
        msgs: since > 0 ? msgs.filter((m) => m.seq > since) : msgs,
        seq: msgs.length ? msgs[msgs.length - 1].seq : 0,
        /* 收回改動的是一則舊訊息，而前端是靠「序號比上次大」抓增量的，
           永遠抓不到。rev 一變前端就知道要整份重抓。 */
        rev: (await this.state.storage.get("rev")) || 0,
      });
    }

    if (path === "/chat/recall") {
      const msgs = (await this.state.storage.get("msgs")) || [];
      const seq = Math.floor(Number(body.seq)) || 0;
      const i = msgs.findIndex((m) => m.seq === seq);
      if (i < 0) return json({ ok: false, error: "not found" });
      const m = msgs[i];
      if (m.from !== body.from) return json({ ok: false, error: "not yours" });
      if (m.recalled) return json({ ok: true, already: true });
      if (Date.now() - m.at > CHAT_RECALL_WINDOW) return json({ ok: false, error: "too late" });

      /* 內容要真的拿掉，不是只加個旗標 —— 留著的話那句話還躺在伺服器上，
         而且下一次誰讀這間聊天室都還拿得到。邀請的房號同理。 */
      msgs[i] = { seq: m.seq, from: m.from, at: m.at, recalled: true, text: "" };
      await this.state.storage.put("msgs", msgs);
      const rev = ((await this.state.storage.get("rev")) || 0) + 1;
      await this.state.storage.put("rev", rev);
      return json({ ok: true, seq, rev });
    }

    if (path === "/chat/send") {
      // 邀請可以沒有文字（還有房號可以顯示），一般訊息不行
      if (!body.from || (!body.text && body.kind !== "invite")) {
        return json({ ok: false, error: "bad message" }, 400);
      }
      const msgs = (await this.state.storage.get("msgs")) || [];
      /* seq 用遞增的序號而不是時間戳：同一毫秒送兩則會撞在一起，
         而前端是靠「比上次大的就是新的」在抓增量的。 */
      const seq = ((await this.state.storage.get("seq")) || 0) + 1;
      const msg = { seq, from: body.from, text: body.text || "", at: Date.now() };
      // 只有邀請才帶這兩個欄位，一般訊息不要多塞用不到的東西進儲存
      if (body.kind === "invite") { msg.kind = "invite"; msg.room = body.room; }
      msgs.push(msg);
      // 只留最近這幾則。超過就從最舊的開始丟。
      if (msgs.length > MAX_CHAT) msgs.splice(0, msgs.length - MAX_CHAT);
      await this.state.storage.put("msgs", msgs);
      await this.state.storage.put("seq", seq);
      return json({ ok: true, msg });
    }

    /* 標上同意／拒絕。rev 跟著加一，邀請的人那邊就會重抓並看到結果。
       找不到那一則（例如已經被收回）就當作沒事，不要讓回應整個失敗。 */
    if (path === "/chat/answer-invite") {
      const msgs = (await this.state.storage.get("msgs")) || [];
      const i = msgs.findIndex((m) => m.seq === (Math.floor(Number(body.seq)) || 0));
      if (i < 0 || msgs[i].recalled) return json({ ok: true, gone: true });
      msgs[i] = { ...msgs[i], answer: body.answer === "accept" ? "accept" : "decline" };
      await this.state.storage.put("msgs", msgs);
      const rev = ((await this.state.storage.get("rev")) || 0) + 1;
      await this.state.storage.put("rev", rev);
      return json({ ok: true, rev });
    }

    if (path === "/chat/clear") {
      await this.state.storage.deleteAll();
      return json({ ok: true });
    }

    /* ---- 玩家檔案 ---- */
    if (path === "/api/profile/create") {
      const profile = {
        id: body.playerId,
        nick: cleanNick(body.nick),
        avatar: cleanAvatar(body.avatar),
        recoveryCode: body.recoveryCode,
        // 名字索引登記成功才會帶這個進來。沒有的話下次驗身分會再補登記一次。
        nameOwned: body.nameOwned === true,
        token: randomId(32),
        createdAt: Date.now(),
        stats: { games: 0, correct: 0, total: 0, timedBest: {} },
      };
      await this.state.storage.put("profile", profile);
      // 建檔這一次才會把 token 跟接回碼一起交出去，之後任何查詢都不會再送
      return json({ ok: true, profile: publicProfile(profile), token: profile.token, recoveryCode: profile.recoveryCode });
    }

    // 從舊後端搬過來的檔案。這個分支一定要放在下面「找不到檔案就回 404」之前，
    // 因為搬家的當下這個 DO 本來就是空的。
    // 跟 /internal/live-result 一樣，只有 Worker 內部叫得到，對外沒有路徑打得進來。
    if (path === "/internal/import") {
      const existing = await this.state.storage.get("profile");
      // 已經搬過就直接把現有的交出去，不要覆蓋 —— 重複搬會把搬家之後的新進度洗掉
      if (existing) {
        return json({
          ok: true, migrated: false,
          profile: publicProfile(existing),
          token: existing.token,
          recoveryCode: existing.recoveryCode,
        });
      }

      const inc = body.profile || {};
      if (!inc.id || !inc.recoveryCode) return json({ ok: false, error: "bad import" }, 400);

      const imported = {
        id: inc.id,
        nick: cleanNick(inc.nick),
        // 搬裝置是同一個帳號換機器，不是新帳號 —— 它原本挑到的頭像照樣算數，
        // 所以拿它自己的值當作「原本就是這個」的依據。
        avatar: cleanAvatar(inc.avatar, inc.avatar),
        recoveryCode: inc.recoveryCode,
        // token 沿用舊的，這樣舊裝置上已經存著的那組 token 搬完還能繼續用
        token: inc.token || randomId(32),
        createdAt: inc.createdAt || Date.now(),
        stats: sanitizeStats(inc.stats),
      };
      await this.state.storage.put("profile", imported);
      return json({
        ok: true, migrated: true,
        profile: publicProfile(imported),
        token: imported.token,
        recoveryCode: imported.recoveryCode,
      });
    }

    const profile = await this.state.storage.get("profile");
    if (!profile) return json({ ok: false, error: "no profile" }, 404);

    if (path === "/api/profile") {
      return json({ ok: true, profile: publicProfile(profile) });
    }

    /* ---- 好友 ----
       三份清單都在玩家自己的 Durable Object 裡：
         friends   已經成立的好友
         incoming  別人寄來、還沒處理的邀請
         outgoing  自己寄出去、還沒有回音的邀請
       每一筆只存 id／暱稱／頭像的快照。存整份檔案的話，對方一打完一場就過期，
       而且每個人的 DO 裡都會躺著一堆別人的完整資料。
       快照在對方改名字之後會過期，所以點進對方的檔案時是現查的。 */
    const 清單 = async (k) => (await this.state.storage.get(k)) || [];
    const 存清單 = (k, v) => this.state.storage.put(k, v);

    if (path === "/api/friends/list") {
      if (body.token !== profile.token) return json({ ok: false, error: "bad token" }, 403);
      return json({
        ok: true,
        friends: await 清單("friends"),
        incoming: await 清單("incoming"),
        outgoing: await 清單("outgoing"),
        // 未讀跟著好友清單一起回去，前端就不用為了幾顆紅點再跑一趟
        unread: (await this.state.storage.get("unread")) || {},
      });
    }

    /* 待回應的「一起玩」邀請。只留一格 —— 新的直接蓋掉舊的。
       留一串的話，同時被三個人邀就要排隊顯示，而且舊的那幾間房早就沒人了。 */
    const 讀邀請 = async () => {
      const inv = await this.state.storage.get("invite");
      // 過期的當作沒有。房間不會一直開著，留著只會換來一句「找不到這個房號」。
      if (!inv || Date.now() - inv.at > INVITE_WINDOW) return null;
      return inv;
    };

    if (path === "/internal/invite-set") {
      await this.state.storage.put("invite", body.invite);
      return json({ ok: true });
    }

    // 只清掉指定那一封（收回邀請時用）。不指定就清掉現在這一封。
    if (path === "/internal/invite-clear") {
      const inv = await this.state.storage.get("invite");
      if (inv && (!body.seq || inv.seq === body.seq) && (!body.fromId || inv.fromId === body.fromId)) {
        await this.state.storage.delete("invite");
      }
      return json({ ok: true });
    }

    // 拿走並清掉。同意／拒絕都走這裡，所以同一封不會被回應兩次。
    if (path === "/internal/invite-take") {
      const inv = await 讀邀請();
      await this.state.storage.delete("invite");
      return json({ ok: true, invite: inv });
    }

    /* 前端每幾秒打一次的那一支。刻意只回「有沒有事情要處理」的最小集合，
       不回好友清單那一大包 —— 那是進好友頁時才需要的。 */
    if (path === "/internal/ping") {
      // 不自己驗 token：/internal/ 開頭的路徑對外沒有路由打得進來，
      // 而外層那支端點已經驗過了。其他 internal 端點也是這樣。
      const unread = (await this.state.storage.get("unread")) || {};
      let 未讀 = 0;
      for (const k in unread) 未讀 += Number(unread[k]) || 0;
      return json({
        ok: true,
        invite: await 讀邀請(),
        requests: ((await this.state.storage.get("incoming")) || []).length,
        unread: 未讀,
      });
    }

    // 別人寄邀請給我。只有 Worker 內部叫得到，對外沒有路徑打得進來。
    if (path === "/internal/friend-incoming") {
      const from = body.from;
      if (!from || !from.id) return json({ ok: false, error: "bad request" }, 400);
      const friends = await 清單("friends");
      // 已經是好友、或同一封已經躺在收件匣裡，都當成成功 —— 重送不該變成錯誤
      if (friends.some((f) => f.id === from.id)) return json({ ok: true, already: true });
      const incoming = await 清單("incoming");
      if (incoming.some((f) => f.id === from.id)) return json({ ok: true, already: true });
      if (friends.length >= MAX_FRIENDS) return json({ ok: false, error: "friends full" });
      if (incoming.length >= MAX_PENDING) return json({ ok: false, error: "inbox full" });
      incoming.push({ ...from, at: Date.now() });
      await 存清單("incoming", incoming);
      return json({ ok: true });
    }

    if (path === "/internal/friend-outgoing") {
      const to = body.to;
      if (!to || !to.id) return json({ ok: false, error: "bad request" }, 400);
      const outgoing = await 清單("outgoing");
      if (outgoing.some((f) => f.id === to.id)) return json({ ok: true, already: true });
      if (outgoing.length >= MAX_PENDING) return json({ ok: false, error: "outbox full" });
      outgoing.push({ ...to, at: Date.now() });
      await 存清單("outgoing", outgoing);
      return json({ ok: true });
    }

    // 我回覆了一封邀請（接受或拒絕）
    if (path === "/internal/friend-respond") {
      const fromId = body.fromId;
      await 存清單("incoming", (await 清單("incoming")).filter((f) => f.id !== fromId));
      if (body.accept === true && body.card && body.card.id) {
        const friends = await 清單("friends");
        if (friends.length >= MAX_FRIENDS) return json({ ok: false, error: "friends full" });
        if (!friends.some((f) => f.id === fromId)) {
          friends.push({ ...body.card, since: Date.now() });
          await 存清單("friends", friends);
        }
      }
      return json({ ok: true, accepted: body.accept === true });
    }

    // 對方回覆了我寄出去的那封邀請
    if (path === "/internal/friend-resolved") {
      const byId = body.byId;
      await 存清單("outgoing", (await 清單("outgoing")).filter((f) => f.id !== byId));
      if (body.accept === true && body.card && body.card.id) {
        const friends = await 清單("friends");
        if (!friends.some((f) => f.id === byId) && friends.length < MAX_FRIENDS) {
          friends.push({ ...body.card, since: Date.now() });
          await 存清單("friends", friends);
        }
      }
      return json({ ok: true });
    }

    /* 未讀數記在收訊者自己的檔案上。{ 對方的id: 幾則 }。
       上限擋著：被洗頻的時候，數字本身不該變成另一個會無限長大的東西。 */
    if (path === "/internal/chat-unread") {
      const fromId = body.fromId;
      if (!fromId) return json({ ok: false, error: "bad request" }, 400);
      const unread = (await this.state.storage.get("unread")) || {};
      unread[fromId] = Math.min((unread[fromId] || 0) + 1, 999);
      await this.state.storage.put("unread", unread);
      return json({ ok: true });
    }

    if (path === "/internal/chat-read") {
      const unread = (await this.state.storage.get("unread")) || {};
      if (unread[body.friendId]) {
        delete unread[body.friendId];
        await this.state.storage.put("unread", unread);
      }
      return json({ ok: true });
    }

    if (path === "/internal/friend-remove") {
      const id = body.friendId;
      await 存清單("friends", (await 清單("friends")).filter((f) => f.id !== id));
      // 順手把待處理的邀請也清掉，不然刪完好友還會留著一封按不掉的幽靈邀請
      await 存清單("incoming", (await 清單("incoming")).filter((f) => f.id !== id));
      await 存清單("outgoing", (await 清單("outgoing")).filter((f) => f.id !== id));
      // 未讀也要歸零，不然好友都刪了，紅點還掛著而且永遠點不掉
      const unread = (await this.state.storage.get("unread")) || {};
      if (unread[id] != null) { delete unread[id]; await this.state.storage.put("unread", unread); }
      // 待回應的邀請如果是這個人寄來的，也要拿掉
      const inv = await this.state.storage.get("invite");
      if (inv && inv.fromId === id) await this.state.storage.delete("invite");

      /* 聊天紀錄也一起清。刻意放在這裡而不是外層 —— 註銷帳號時外層要對
         每個好友各打一次，再加上清聊天室就會超過 Cloudflare 一個請求 50 個
         子請求的上限。每個 Durable Object 的呼叫有自己的額度，放進來就不算在那 50 裡。 */
      try {
        await chatRoom(this.env, profile.id, id).fetch("https://do/chat/clear", { method: "POST" });
      } catch (e) { /* 清不掉只是留下一間沒人看得到的聊天室，不該讓刪好友失敗 */ }
      return json({ ok: true });
    }

    if (path === "/api/profile/restore") {
      // 拿得出接回碼就等於證明是本人，這時要把 token 一起給回去，新裝置才寫得動
      return json({ ok: true, profile: publicProfile(profile), token: profile.token, recoveryCode: profile.recoveryCode });
    }

    // 一場遊戲打完之後累加統計。這裡刻意不接受前端直接送「總場次／總答對數」，
    // 只收單場結果再自己加，不然改個數字就能把統計灌成任何值。
    // （單場的上限也擋一下，計時挑戰最多 40 題，抓 200 已經很寬鬆了）
    if (path === "/api/profile/stats") {
      if (body.token !== profile.token) return json({ ok: false, error: "bad token" }, 403);
      const total = Math.floor(Number(body.total) || 0);
      const correct = Math.floor(Number(body.correct) || 0);
      if (total < 0 || total > 200 || correct < 0 || correct > total) {
        return json({ ok: false, error: "bad result" }, 400);
      }

      // 同一場只能算一次。前端送不出去時會重試，而「請求其實成功了、
      // 只是回應掉在路上」這種狀況重試就會重複計算。帶著單場編號來，
      // 認過的就直接回現況，不要再加一次。
      const resultId = body.resultId && String(body.resultId).slice(0, 40);
      if (resultId) {
        if (!Array.isArray(profile.recentResultIds)) profile.recentResultIds = [];
        if (profile.recentResultIds.includes(resultId)) {
          return json({ ok: true, duplicate: true, profile: publicProfile(profile) });
        }
        profile.recentResultIds.push(resultId);
        // 只記最近這些就夠了 —— 重試都發生在短時間內，記太多只是白佔空間
        if (profile.recentResultIds.length > 50) {
          profile.recentResultIds = profile.recentResultIds.slice(-50);
        }
      }

      profile.stats.games += 1;
      profile.stats.correct += correct;
      profile.stats.total += total;
      await this.state.storage.put("profile", profile);
      return json({ ok: true, profile: publicProfile(profile) });
    }

    // 計時挑戰成績。先在玩家自己的 DO 判斷「是不是個人新猷」，
    // 是的話才讓上層去動榜單；順便這一步也等於驗過 token 了。
    // 只驗身分、不改任何東西。給「撤下排行榜紀錄」這種需要確認是本人的操作用。
    // 全場競速的長期戰績。這條路徑刻意不驗 token —— 它只有 LiveDO 內部叫得到，
    // 對外的轉送只會把 /api/... 打進這個 DO，碰不到 /internal/ 開頭的路徑。
    if (path === "/internal/live-result") {
      if (!profile.stats.live) profile.stats.live = { total: 0, bestStreak: 0, rounds: 0, correct: 0 };
      const L = profile.stats.live;
      // 就算是內部呼叫也夾一下範圍。哪天這個邏輯被改壞，
      // 至少不會把某個人的總分寫成天文數字，整張榜就廢了。
      const gained = Math.max(0, Math.min(2000, Math.floor(Number(body.gained) || 0)));
      const streak = Math.max(0, Math.min(9999, Math.floor(Number(body.streak) || 0)));
      L.total += gained;
      L.rounds += 1;
      if (body.correct) L.correct += 1;
      const streakImproved = streak > L.bestStreak;
      if (streakImproved) L.bestStreak = streak;
      await this.state.storage.put("profile", profile);
      return json({ ok: true, live: L, streakImproved, profile: publicProfile(profile) });
    }

    if (path === "/api/profile/verify") {
      if (body.token !== profile.token) return json({ ok: false, error: "bad token" }, 403);

      /* 名字唯一是後來才加的，舊檔案從來沒登記過，而伺服器又沒有「列出所有玩家」
         的端點，沒辦法一次補完。所以改成每次驗身分順手登記一次：
         搶到就是它的，搶不到（同名的人先登記了）就維持現狀 —— 名字照樣用，
         只是不擁有它，也就改不回來。現在那三個「123」就是這樣共存的。
         登記成功之後就記在檔案裡，之後不會再多打這一次。 */
      /* 搶不到的那些（現在有兩個帳號叫「123」但不擁有這個名字）永遠搶不到，
         所以不能每次開遊戲都重試一次 —— 那是每次都白打一個 Durable Object。
         失敗就記下時間，隔一天再試。隔一天還是有意義的：原本的擁有者
         可能改名字或註銷，那個名字就空出來了。 */
      const 一天 = 24 * 60 * 60 * 1000;
      if (!profile.nameOwned && Date.now() - (profile.nameTriedAt || 0) > 一天) {
        const 搶到了 = await claimNick(this.env, profile.nick, profile.id);
        profile.nameOwned = 搶到了;
        profile.nameTriedAt = Date.now();
        await this.state.storage.put("profile", profile);
      }
      return json({ ok: true, profile: publicProfile(profile), nameOwned: profile.nameOwned === true });
    }

    /* 管理者清除。刻意不驗 token —— 會用到這支就是因為 token 已經沒了。
       能擋住別人的是它的路徑：/internal/ 開頭的路徑只有 Worker 內部叫得到，
       對外沒有任何路由打得進來，而那條路由本身要 ADMIN_KEY。 */
    if (path === "/internal/admin-purge") {
      const 好友 = (await this.state.storage.get("friends")) || [];
      const 資料 = {
        ok: true,
        nick: profile.nick || null,
        recoveryCode: profile.recoveryCode || null,
        friendIds: 好友.map((f) => f.id).filter(Boolean),
      };
      await this.state.storage.deleteAll();
      return json(資料);
    }

    // 註銷前先驗身分、並把接回碼交出去（上層要用它去清索引）。這裡還不刪。
    if (path === "/internal/pre-delete") {
      if (body.token !== profile.token) return json({ ok: false, error: "bad token" }, 403);
      // 好友清單也要趁現在拿 —— 檔案刪掉之後這個 DO 就空了，讀不出它有哪些好友
      const 好友 = (await this.state.storage.get("friends")) || [];
      return json({
        ok: true,
        recoveryCode: profile.recoveryCode || null,
        nick: profile.nick || null,
        friendIds: 好友.map((f) => f.id).filter(Boolean),
      });
    }

    // 真的刪。deleteAll 之後這個 Durable Object 就是空的，
    // 上面那行 if (!profile) 會讓所有端點一律回 404 no profile —— 接回碼也救不回來。
    if (path === "/api/profile/delete") {
      if (body.token !== profile.token) return json({ ok: false, error: "bad token" }, 403);
      await this.state.storage.deleteAll();
      return json({ ok: true, deleted: true });
    }

    // 計時挑戰開始。伺服器自己記下起跑時間 —— 秒數絕對不能讓前端自己報，
    // 不然送一個請求就能宣稱 40 題用 32 秒跑完，整張排行榜變成榮譽制。
    if (path === "/api/profile/timed-start") {
      if (body.token !== profile.token) return json({ ok: false, error: "bad token" }, 403);
      // boardKey 要真的是一張存在的榜，不能只檢查非空：
      // 題數是防機器人下限的依據，讓前端自由指定就等於讓它自己決定下限。
      const parsed = parseBoardKey(body.boardKey);
      if (!parsed) return json({ ok: false, error: "bad board" }, 400);
      // 題目由伺服器發。這不只是為了公平 —— 前端要拿到題目才能開始玩，
      // 所以「發出題目的這一刻」就是無法造假的起跑點。
      // 只做伺服器計時而讓前端自己出題的話，前端可以先玩完再來報到。
      const era = ERAS.includes(body.era) ? body.era : "mixed";
      const pool = SONGS.filter((s) => era === "mixed" || s.era === era);
      const ids = pool.map((s) => s.id);
      for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
      // 答錯不算進度，所以要備足題目；抽完了前端才會自己補。
      const songIds = ids.slice(0, 300);

      const runId = randomId(16);
      profile.timedRun = {
        runId,
        boardKey: body.boardKey,
        count: parsed.count,   // 從 boardKey 推出來的，不是前端送的
        startedAt: Date.now(),
      };
      await this.state.storage.put("profile", profile);
      return json({ ok: true, runId, songIds });
    }

    // 計時挑戰結束。時間由伺服器兩個時間戳相減得出，前端送什麼秒數都不採信。
    if (path === "/api/profile/timed") {
      if (body.token !== profile.token) return json({ ok: false, error: "bad token" }, 403);

      const run = profile.timedRun;
      if (!run || !body.runId || run.runId !== body.runId) {
        return json({ ok: false, error: "no run" }, 409);
      }
      if (run.boardKey !== body.boardKey) {
        return json({ ok: false, error: "run mismatch" }, 409);
      }

      const ms = Date.now() - run.startedAt;
      // 一次有效。用完立刻作廢，否則同一場可以重複上傳，或是開一次跑很多次。
      profile.timedRun = null;

      // 就算時間是伺服器算的，還是要擋機器人：腳本可以真的跑完流程但每題只花
      // 幾十毫秒。一題至少要聽、要想、要按，平均 0.8 秒以內不是人做得到的。
      if (!(ms > run.count * 800) || ms > 3 * 3600 * 1000) {
        await this.state.storage.put("profile", profile);
        return json({ ok: false, error: "implausible time" }, 400);
      }

      if (!profile.stats.timedBest) profile.stats.timedBest = {};
      const prev = profile.stats.timedBest[body.boardKey];
      const isBest = !prev || ms < prev;
      if (isBest) profile.stats.timedBest[body.boardKey] = ms;
      await this.state.storage.put("profile", profile);
      return json({ ok: true, isBest, ms, profile: publicProfile(profile) });
    }

    if (path === "/api/profile/update") {
      if (body.token !== profile.token) return json({ ok: false, error: "bad token" }, 403);
      if (body.nick != null) {
        profile.nick = cleanNick(body.nick);
        // 上層登記成功才會帶 nameOwned 進來（改名字一定會走那條路）
        if (body.nameOwned === true) profile.nameOwned = true;
      }
      if (body.avatar != null) profile.avatar = cleanAvatar(body.avatar, profile.avatar);
      await this.state.storage.put("profile", profile);
      return json({ ok: true, profile: publicProfile(profile) });
    }

    return json({ ok: false, error: "not found" }, 404);
  }
}

/* ===================== 排行榜的 Durable Object =====================
   一張榜一個 instance，key 是「年代_題數」，例如 lb:mixed_10。
   分開存而不是全部塞一顆，是因為每次上傳都要重排整張榜，
   擠在一起會讓所有年代的玩家互相排隊等同一個物件。
======================================================= */

// 榜單留這麼多筆，但只回傳前面這些。留多一點是為了讓排在中段的人
// 還看得到自己第幾名，不然一破 50 名就變成「查無名次」。
const BOARD_KEEP = 200;
const BOARD_SHOW = 50;

export class LeaderboardDO {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const entries = (await this.state.storage.get("entries")) || [];

    if (path === "/list") {
      const playerId = url.searchParams.get("playerId") || "";
      const i = playerId ? entries.findIndex((e) => e.playerId === playerId) : -1;
      return json({
        ok: true,
        top: entries.slice(0, BOARD_SHOW),
        myRank: i >= 0 ? i + 1 : null,
        myEntry: i >= 0 ? entries[i] : null,
        total: entries.length,
      });
    }

    if (path === "/forget") {
      const body = await request.json().catch(() => ({}));
      const i = entries.findIndex((e) => e.playerId === body.playerId);
      if (i < 0) return json({ ok: true, removed: false, total: entries.length });
      entries.splice(i, 1);
      await this.state.storage.put("entries", entries);
      return json({ ok: true, removed: true, total: entries.length });
    }

    // 全場競速的長期榜（總分、最高連對）。跟計時挑戰榜相反，這裡是數字越大越好。
    // 一樣只有 LiveDO 內部叫得到，對外沒有可以寫進來的路徑。
    if (path === "/internal/live-submit") {
      const body = await request.json().catch(() => ({}));
      const value = Math.floor(Number(body.value) || 0);
      const i = entries.findIndex((e) => e.playerId === body.playerId);
      if (i >= 0) {
        if ((entries[i].value || 0) >= value) {
          return json({ ok: true, improved: false, rank: i + 1 });
        }
        entries.splice(i, 1);
      }
      entries.push({
        playerId: body.playerId, nick: body.nick, avatar: body.avatar,
        value, at: Date.now(),
      });
      entries.sort((a, b) => b.value - a.value);
      if (entries.length > BOARD_KEEP) entries.length = BOARD_KEEP;
      await this.state.storage.put("entries", entries);
      return json({
        ok: true, improved: true,
        rank: entries.findIndex((e) => e.playerId === body.playerId) + 1,
      });
    }

    if (path === "/submit") {
      const body = await request.json().catch(() => ({}));
      const i = entries.findIndex((e) => e.playerId === body.playerId);

      // 一個人只留最好的一筆。不去重的話，常玩的人會把整張榜洗成自己的名字，
      // 榜單就失去意義了。
      if (i >= 0) {
        if (entries[i].ms <= body.ms) {
          return json({
            ok: true, improved: false, rank: i + 1, myRank: i + 1,
            top: entries.slice(0, BOARD_SHOW), total: entries.length,
          });
        }
        entries.splice(i, 1);
      }

      entries.push({
        playerId: body.playerId,
        nick: body.nick,
        avatar: body.avatar,
        ms: body.ms,
        at: Date.now(),
      });
      entries.sort((a, b) => a.ms - b.ms);
      if (entries.length > BOARD_KEEP) entries.length = BOARD_KEEP;
      await this.state.storage.put("entries", entries);

      const rank = entries.findIndex((e) => e.playerId === body.playerId) + 1;
      return json({
        ok: true, improved: true, rank: rank || null, myRank: rank || null,
        top: entries.slice(0, BOARD_SHOW), total: entries.length,
      });
    }

    return json({ ok: false, error: "not found" }, 404);
  }
}

/* ===================== 全場同題即時競速的 Durable Object =====================
   跟房間模式最大的不同：沒有房主。題目由伺服器自己出、自己判卷，
   前端只能回報「我選了第幾個選項」，分數算在伺服器這邊。

   回合是用時間戳推進的，不靠 alarm：每次有人來輪詢就把「該過去的階段」補跑完。
   這樣沒人在線時整個物件是完全靜止的，不會空燒。

   一個誠實的但書：前端本來就有完整歌庫（要有 videoId 才播得動），
   所以打開開發者工具的人查得到答案。伺服器判卷擋得住「直接 POST 假分數」，
   擋不住「自己查答案再按下去」。要真的擋住得走串流代理，那是另一個等級的工程。
======================================================= */

const LIVE_COUNTDOWN_MS = 2000;   // 準備
const LIVE_PLAY_MS = 10000;       // 播放 + 作答窗的上限（片段 8 秒，播完再留 2 秒）
                                  // 場內所有人都答完的話會提早結束，不用等滿
const LIVE_REVEAL_MS = 3000;      // 揭曉 + 看排行
const LIVE_CLIP_SECONDS = 8;

// 競速固定用「困難」的片段起點。這段公式前端也有一份（segmentStartFor），
// 移到伺服器算是為了只留一份實作 —— 兩邊各算一次，公式改了就會不一致。
function liveSegmentStart(song) {
  return Math.max(10, Math.round(song.start * 0.6));
}
const LIVE_TIER = "hard";

// 超過這個時間沒來輪詢就當作離開了。Chrome 會把背景分頁的計時器降頻到約一分鐘一次，
// 抓太短會把「只是切到別的 App」的人踢掉，連帶清掉他的分數。
const LIVE_GHOST_MS = 90000;

/* 判斷「現在還在場內」用的時間窗。前端每 700 毫秒輪詢一次，
   給到 4 秒等於容許連掉五次 —— 比幽靈判定的 90 秒嚴格得多，
   這樣有人關掉分頁時不會卡著其他人等滿整個作答窗。 */
const LIVE_ACTIVE_MS = 4000;
const LIVE_BOARD_SHOW = 20;

// 全場沒人的時候不需要繼續跑回合。超過這個時間才有人回來，
// 就當作重新開賽，而不是把中間幾百回合補跑完。
const LIVE_IDLE_MS = 5 * 60 * 1000;

function livePhaseDuration(phase) {
  if (phase === "countdown") return LIVE_COUNTDOWN_MS;
  if (phase === "play") return LIVE_PLAY_MS;
  return LIVE_REVEAL_MS;
}

export class LiveDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.s = null;
    // 正在送的旗標。佇列本身存在持久化狀態裡（this.s.pending），
    // 放記憶體的話 Durable Object 被回收就整個不見了。
    this.flushing = false;
    this.state.blockConcurrencyWhile(async () => {
      this.s = (await this.state.storage.get("live")) || null;
    });
  }

  now() {
    return Date.now();
  }

  async save() {
    if (this.s) await this.state.storage.put("live", this.s);
  }

  fresh() {
    return {
      roundNo: 0,
      phase: "reveal",
      phaseStartedAt: 0,
      q: null,
      players: {},
      answers: {},
      lastResults: [],
      eligible: [],
      pending: [],
    };
  }

  // 伺服器自己出題。選項也在這裡定好順序，全場看到的是同一份，
  // 交給前端各自洗牌的話每個人選項位置不同，答題速度就沒有可比性了。
  newQuestion() {
    const song = SONGS[Math.floor(Math.random() * SONGS.length)];
    const others = [];
    const used = new Set([song.title]);
    let guard = 0;
    while (others.length < 3 && guard++ < 200) {
      const cand = SONGS[Math.floor(Math.random() * SONGS.length)];
      if (used.has(cand.title)) continue;
      used.add(cand.title);
      others.push(cand.title);
    }

    const options = [song.title, ...others];
    for (let i = options.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [options[i], options[j]] = [options[j], options[i]];
    }

    return {
      songId: song.id,
      tier: LIVE_TIER,
      clipSeconds: LIVE_CLIP_SECONDS,
      // 影片與片段起點由伺服器給。前端自己查歌庫的話，版本比伺服器舊就查不到，
      // 那一回合會變成沒聲音、選項全灰，而且畫面不會說為什麼。
      videoId: song.videoId,
      start: liveSegmentStart(song),
      options,
      answerPos: options.indexOf(song.title),
      correctTitle: song.title,
      correctArtist: song.artist,
    };
  }

  advance() {
    if (!this.s) this.s = this.fresh();
    const s = this.s;

    // 久無人跡：直接開新的一回合，不要把空窗期的回合全部補跑
    if (s.phaseStartedAt && this.now() - s.phaseStartedAt > LIVE_IDLE_MS) {
      s.roundNo += 1;
      s.q = this.newQuestion();
      s.answers = {};
      s.lastResults = [];
      s.phase = "countdown";
      s.phaseStartedAt = this.now();
      this.pruneGhosts();
      return;
    }

    let guard = 0;
    while (guard++ < 60) {
      if (this.now() - s.phaseStartedAt < livePhaseDuration(s.phase)) break;
      this.nextPhase();
    }
    // 全員都答完就不用等音樂播完
    if (this.allAnswered()) this.nextPhase();
    this.pruneGhosts();
  }

  nextPhase() {
    const s = this.s;
    if (s.phase === "countdown") {
      s.phase = "play";
      /* 這一刻在場的人就是這一回合的參賽名單。
         之後才加入的人不列入 —— 他們這回合本來就不能作答，
         算進來的話「全員答完」永遠不會成立。 */
      const now = this.now();
      s.eligible = Object.keys(s.players)
        .filter((pid) => now - (s.players[pid].lastSeen || 0) <= LIVE_ACTIVE_MS);
    } else if (s.phase === "play") {
      this.settle();
      s.phase = "reveal";
    } else {
      s.roundNo += 1;
      s.q = this.newQuestion();
      s.answers = {};
      s.phase = "countdown";
    }
    s.phaseStartedAt = this.now();
  }

  /* 參賽名單裡「現在還在輪詢」的人是不是都答完了。
     離開的、關掉分頁的不算，不然一個人跑掉就會卡住全場。 */
  allAnswered() {
    const s = this.s;
    if (!s || s.phase !== "play" || !s.q) return false;
    const now = this.now();
    const 在場 = (Array.isArray(s.eligible) ? s.eligible : []).filter(
      (pid) => s.players[pid] && now - (s.players[pid].lastSeen || 0) <= LIVE_ACTIVE_MS
    );
    if (!在場.length) return false;   // 一個人都不在就讓計時器跑完
    return 在場.every((pid) => s.answers[pid]);
  }

  // 作答窗結束，把這一回合結清
  settle() {
    const s = this.s;
    if (!s.q) return;
    if (!Array.isArray(s.pending)) s.pending = [];
    const results = [];
    for (const pid of Object.keys(s.players)) {
      const p = s.players[pid];
      const a = s.answers[pid];
      if (a && a.correct) {
        // 基礎分 + 速度分：越早按分數越高。再加連對獎勵（每連一題 +20，最多 400），
        // 連對權重刻意壓過速度，讓「一路穩穩答對」比「偶爾手快」更有價值。
        const speedRatio = Math.max(0, 1 - a.ms / LIVE_PLAY_MS);
        const bonus = Math.min(400, p.streak * 20);
        const gained = 100 + Math.round(100 * speedRatio) + bonus;
        p.score += gained;
        p.streak += 1;
        p.best = Math.max(p.best || 0, gained);
        results.push({ playerId: pid, nick: p.nick, avatar: p.avatar, correct: true, ms: a.ms, gained });
        // 只有真的有得分才回報。全部都報的話，一整排掛著發呆的人
        // 每一回合就會產生一輪無意義的寫入。
        s.pending.push({ playerId: pid, gained, streak: p.streak, correct: true });
      } else {
        p.streak = 0;
        results.push({ playerId: pid, nick: p.nick, avatar: p.avatar, correct: false, ms: a ? a.ms : null, gained: 0 });
        if (a) s.pending.push({ playerId: pid, gained: 0, streak: 0, correct: false });
      }
    }
    // 答對的排前面、快的排前面，這樣揭曉時第一行就是本回合最快的人
    results.sort((x, y) => (y.correct - x.correct) || ((x.ms ?? 1e9) - (y.ms ?? 1e9)));
    s.lastResults = results.slice(0, LIVE_BOARD_SHOW);
  }

  // 把結算結果寫進玩家檔案與長期榜單。
  // 免費方案一個請求最多 50 個 subrequest，所以一次只處理固定筆數，
  // 剩下的留到下一次輪詢再送 —— 寧可統計慢幾秒，也不要把額度用光害正常請求失敗。
  async flushReports() {
    // 同時只跑一份。waitUntil 是每個請求都會排一次的，不擋的話
    // 人多時會有好幾份同時在送同一批，分數就會被重複累加。
    if (this.flushing) return;
    this.flushing = true;
    try {
      // 一次最多處理這些筆。免費方案一個請求最多 50 個 subrequest，
      // 一筆最多會用掉 3 個，剩下的留到下一次輪詢再送。
      for (let n = 0; n < 8; n++) {
        const s = this.s;
        if (!s || !Array.isArray(s.pending) || !s.pending.length) break;
        const r = s.pending[0];
        try {
          const pStub = this.env.PLAYERS.get(this.env.PLAYERS.idFromName("player:" + r.playerId));
          const res = await pStub.fetch("https://do/internal/live-result", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(r),
          });
          const d = await res.json().catch(() => ({ ok: false }));
          if (!d.ok) break; // 對方有問題就先停，這一筆留著下次再送

          // 總分只有得分時才需要重寫；連對紀錄只有破自己紀錄時才動榜
          if (r.gained > 0) await this.submitLiveBoard("live_total", r.playerId, d.profile, d.live.total);
          if (d.streakImproved) await this.submitLiveBoard("live_streak", r.playerId, d.profile, d.live.bestStreak);
        } catch (e) {
          break; // 網路或下游出錯，留著下次再送，不要把這一筆丟掉
        }
        // 確定送成功才移除。先移除再送的話，失敗那一筆就永遠消失了。
        s.pending.shift();
        await this.save();
      }
    } finally {
      this.flushing = false;
    }
  }

  async submitLiveBoard(name, playerId, profile, value) {
    const stub = this.env.BOARDS.get(this.env.BOARDS.idFromName("lb:" + name));
    await stub.fetch("https://do/internal/live-submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ playerId, nick: profile.nick, avatar: profile.avatar, value }),
    });
  }

  pruneGhosts() {
    const s = this.s;
    const now = this.now();
    for (const pid of Object.keys(s.players)) {
      if (now - (s.players[pid].lastSeen || 0) > LIVE_GHOST_MS) delete s.players[pid];
    }
  }

  scoreboard() {
    const s = this.s;
    return Object.keys(s.players)
      .map((pid) => ({
        playerId: pid,
        nick: s.players[pid].nick,
        avatar: s.players[pid].avatar,
        score: s.players[pid].score,
        streak: s.players[pid].streak,
      }))
      .sort((a, b) => b.score - a.score);
  }

  publicState(pid) {
    const s = this.s;
    const revealing = s.phase === "reveal";
    const msLeft = Math.max(0, livePhaseDuration(s.phase) - (this.now() - s.phaseStartedAt));
    const board = this.scoreboard();
    const myIndex = board.findIndex((e) => e.playerId === pid);

    let question = null;
    if (s.q) {
      question = {
        songId: s.q.songId,
        tier: s.q.tier,
        clipSeconds: s.q.clipSeconds,
        videoId: s.q.videoId || null,
        start: s.q.start == null ? null : s.q.start,
        options: s.q.options,
      };
      // answerPos 在作答階段絕對不能送出去，送了等於直接公布答案
      if (revealing) {
        question.answerPos = s.q.answerPos;
        question.correctTitle = s.q.correctTitle;
        question.correctArtist = s.q.correctArtist;
      }
    }

    const myAnswer = s.answers[pid] || null;

    return {
      ok: true,
      roundNo: s.roundNo,
      phase: s.phase,
      msLeft,
      question,
      online: board.length,
      board: board.slice(0, LIVE_BOARD_SHOW),
      myRank: myIndex >= 0 ? myIndex + 1 : null,
      me: myIndex >= 0 ? board[myIndex] : null,
      myAnswer: myAnswer ? { pos: myAnswer.pos, correct: revealing ? myAnswer.correct : null } : null,
      lastResults: revealing ? s.lastResults : [],
      answered: Object.keys(s.answers).length,
    };
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    const body = await request.json().catch(() => ({}));
    const pid = body.playerId;

    // 先幫呼叫者蓋時間戳，再推進回合。順序反過來的話，advance() 裡的
    // pruneGhosts 會把「剛回來、正在發這個請求的人」自己清掉 ——
    // 手機切到別的 App 再切回來就會發生，分數直接歸零。
    if (this.s && this.s.players[pid]) this.s.players[pid].lastSeen = this.now();

    this.advance();

    // 回應先送出去，統計在背景慢慢寫。玩家不該為了我們更新排行榜而多等一輪。
    if (this.s && Array.isArray(this.s.pending) && this.s.pending.length) {
      this.state.waitUntil(this.flushReports());
    }

    if (path === "/live/join") {
      if (!this.s.players[pid]) {
        this.s.players[pid] = {
          nick: body.nick, avatar: body.avatar,
          score: 0, streak: 0, best: 0, lastSeen: this.now(),
        };
      } else {
        // 重新加入時順便更新名字與頭像（中途改過的話）
        this.s.players[pid].nick = body.nick;
        this.s.players[pid].avatar = body.avatar;
        this.s.players[pid].lastSeen = this.now();
      }
      await this.save();
      return json(this.publicState(pid));
    }

    if (path === "/live/state") {
      if (this.s.players[pid]) this.s.players[pid].lastSeen = this.now();
      await this.save();
      return json(this.publicState(pid));
    }

    if (path === "/live/answer") {
      const s = this.s;
      if (!s.players[pid]) return json({ ok: false, error: "not joined" }, 403);
      s.players[pid].lastSeen = this.now();

      // 只有作答階段、當前回合、還沒答過的才算。
      // 少了回合檢查的話，延遲的封包會把上一題的答案記到這一題頭上。
      if (s.phase !== "play") return json({ ok: false, error: "not answering" }, 409);
      if (Number(body.roundNo) !== s.roundNo) return json({ ok: false, error: "stale round" }, 409);
      if (s.answers[pid]) return json({ ok: false, error: "already answered" }, 409);

      const pos = Math.floor(Number(body.pos));
      if (!(pos >= 0 && pos <= 3)) return json({ ok: false, error: "bad option" }, 400);

      // 用時間來算速度，不採信前端送的秒數
      const ms = this.now() - s.phaseStartedAt;
      s.answers[pid] = { pos, ms, correct: pos === s.q.answerPos };
      // 這裡也要檢查一次。只靠 advance() 的話，最後一個作答的人要等到
      // 下一次輪詢（最多 700 毫秒）才看到揭曉，按下去會有一拍遲滯。
      if (this.allAnswered()) this.nextPhase();
      await this.save();
      // 作答當下不回傳對錯，不然按一下就知道答案，等揭曉才公布
      return json({ ok: true, recorded: true });
    }

    if (path === "/live/leave") {
      delete this.s.players[pid];
      delete this.s.answers[pid];
      await this.save();
      return json({ ok: true });
    }

    return json({ ok: false, error: "not found" }, 404);
  }
}
