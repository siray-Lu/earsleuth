/* 連線對戰的計分規則：每人每題一次機會，分數給最先答對的那一個。
   用兩個模擬玩家對正式 Worker 跑一整回合。不需要個人檔案，所以不會留下帳號。 */
const API = "https://earsleuth-api.siray.workers.dev";
const post = (p, b) =>
  fetch(API + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) })
    .then(async (r) => ({ status: r.status, ...(await r.json().catch(() => ({}))) }));
const state = (code) => fetch(API + "/api/room-state?code=" + code).then((r) => r.json());
const 睡 = (ms) => new Promise((r) => setTimeout(r, ms));

let 通過 = 0, 失敗 = 0;
const 驗 = (t, c, 附) => {
  if (c === true) { 通過++; console.log("  ✔ " + t + (附 ? "  （" + 附 + "）" : "")); }
  else { 失敗++; console.log("  ✘ " + t + (附 ? "  （" + 附 + "）" : "")); }
};

// 開一間房，兩個人進來並按準備
const 甲 = await post("/api/create-room", { name: "甲" });
const 乙 = await post("/api/join-room", { code: 甲.code, name: "乙" });
console.log("房號 " + 甲.code + "：甲（房主）、乙");
await post("/api/set-ready", { code: 甲.code, playerId: 甲.playerId, secret: 甲.secret, ready: true });
await post("/api/set-ready", { code: 甲.code, playerId: 乙.playerId, secret: 乙.secret, ready: true });

// 兩題，每題片段 5 秒（所以超時是 5+3=8 秒）
const 歌 = [101, 202];
await post("/api/start-game", {
  code: 甲.code, playerId: 甲.playerId, secret: 甲.secret,
  diffKey: "easy", songIds: 歌, clipSeconds: [5, 5], starts: [0, 0],
});
// 等倒數結束進到 playing
for (let i = 0; i < 20; i++) { const s = await state(甲.code); if (s.phase === "playing") break; await 睡(500); }
let s = await state(甲.code);
驗("開局之後進到作答階段", s.phase === "playing", "phase=" + s.phase);

console.log("");
console.log("① 第一個人答對，不該馬上公布（要等另一個人也答）");
await post("/api/submit-answer", { code: 甲.code, playerId: 甲.playerId, secret: 甲.secret, songId: 歌[0] });
await 睡(400);
s = await state(甲.code);
驗("甲答對了，但還在作答階段", s.phase === "playing", "phase=" + s.phase);
驗("這時候還沒有人加分", (s.players || []).every((p) => p.score === 0), JSON.stringify((s.players || []).map((p) => p.name + ":" + p.score)));

console.log("");
console.log("② 同一題再送一次，不該被接受");
await post("/api/submit-answer", { code: 甲.code, playerId: 甲.playerId, secret: 甲.secret, songId: 999 });
await 睡(300);
s = await state(甲.code);
驗("甲改答案無效，仍在作答階段", s.phase === "playing");

console.log("");
console.log("③ 第二個人也答完，這時才公布，分數給最先答對的");
await post("/api/submit-answer", { code: 甲.code, playerId: 乙.playerId, secret: 乙.secret, songId: 歌[0] });
await 睡(500);
s = await state(甲.code);
驗("兩個人都答完就公布", s.phase === "revealed", "phase=" + s.phase);
const 甲分 = (s.players || []).find((p) => p.name === "甲");
const 乙分 = (s.players || []).find((p) => p.name === "乙");
驗("兩個都答對，分數給先答的甲", 甲分.score === 1 && 乙分.score === 0, "甲 " + 甲分.score + " / 乙 " + 乙分.score);
驗("這一題的贏家記成甲", s.lastRoundWinnerName === "甲", String(s.lastRoundWinnerName));

console.log("");
console.log("④ 第二題：只有一個人答，另一個不答 —— 要等片段放完才公布");
for (let i = 0; i < 30; i++) { const t = await state(甲.code); if (t.phase === "playing" && t.index === 1) break; await 睡(500); }
s = await state(甲.code);
驗("進到第二題的作答階段", s.phase === "playing" && s.index === 1, "phase=" + s.phase + " index=" + s.index);
await post("/api/submit-answer", { code: 甲.code, playerId: 乙.playerId, secret: 乙.secret, songId: 歌[1] });
await 睡(1500);
s = await state(甲.code);
驗("只有乙答完時還不公布（在等甲）", s.phase === "playing", "phase=" + s.phase);
console.log("     等片段放完（5+3 秒）…");
await 睡(9000);
s = await state(甲.code);
驗("超時之後自動公布", s.phase !== "playing", "phase=" + s.phase);
const 乙分2 = (s.players || []).find((p) => p.name === "乙");
驗("沒人跟他搶，乙拿到這一分", 乙分2.score === 1, "乙 " + 乙分2.score);

console.log("");
console.log("通過 " + 通過 + " 項，失敗 " + 失敗 + " 項");
process.exitCode = 失敗 ? 1 : 0;
