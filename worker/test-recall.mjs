/* 收回訊息的端對端測試。建出來的臨時帳號最後一定刪掉。 */
import { readFile } from "node:fs/promises";

const API = "https://earsleuth-api.siray.workers.dev";
const post = (p, b) =>
  fetch(API + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) })
    .then(async (r) => ({ status: r.status, ...(await r.json().catch(() => ({}))) }));

const 克 = JSON.parse(await readFile(process.env.TEMP + "/claude-acc.json", "utf8"));
const 建出來的 = [];
let 通過 = 0, 失敗 = 0;
const 驗 = (t, c, 附) => {
  if (c === true) { 通過++; console.log("  ✔ " + t + (附 ? "  （" + 附 + "）" : "")); }
  else { 失敗++; console.log("  ✘ " + t + (附 ? "  （" + 附 + "）" : "")); }
};

try {
  const r = await post("/api/profile/create", { nick: "收回測試", avatar: { emoji: "🐧", color: "#a78bfa" } });
  if (!r.ok) { console.log("建不出帳號：" + JSON.stringify(r)); throw new Error("stop"); }
  const 甲 = { id: r.profile.id, token: r.token, recoveryCode: r.recoveryCode, nick: r.profile.nick };
  建出來的.push(甲);
  await post("/api/friends/request", { playerId: 甲.id, token: 甲.token, targetId: 克.id });
  await post("/api/friends/respond", { playerId: 克.id, token: 克.token, fromId: 甲.id, accept: true });
  console.log("① 準備好了：" + 甲.nick + " 跟克耳朵是好友");

  console.log("② 收回自己的訊息");
  const m1 = await post("/api/chat/send", { playerId: 甲.id, token: 甲.token, friendId: 克.id, text: "這句話等一下要收回" });
  const m2 = await post("/api/chat/send", { playerId: 甲.id, token: 甲.token, friendId: 克.id, text: "這句話留著" });
  驗("送出兩則", m1.ok === true && m2.ok === true);
  const 版本前 = (await post("/api/chat/list", { playerId: 甲.id, token: 甲.token, friendId: 克.id })).rev;
  const 收 = await post("/api/chat/recall", { playerId: 甲.id, token: 甲.token, friendId: 克.id, seq: m1.msg.seq });
  驗("收回第一則", 收.ok === true);
  const 後 = await post("/api/chat/list", { playerId: 甲.id, token: 甲.token, friendId: 克.id });
  const 那則 = (後.msgs || []).find((m) => m.seq === m1.msg.seq);
  驗("那一則標成已收回", !!那則 && 那則.recalled === true);
  驗("內容真的被清掉（不是只加旗標）", !!那則 && 那則.text === "" && !("room" in 那則),
    JSON.stringify(那則));
  驗("另一則不受影響", (後.msgs || []).some((m) => m.seq === m2.msg.seq && m.text === "這句話留著"));
  驗("版本有往上跳（前端才知道要重抓）", 後.rev > 版本前, 版本前 + " → " + 後.rev);

  console.log("③ 對方那邊看到的也一樣");
  const 克看 = await post("/api/chat/list", { playerId: 克.id, token: 克.token, friendId: 甲.id });
  const 克那則 = (克看.msgs || []).find((m) => m.seq === m1.msg.seq);
  驗("對方也看到已收回", !!克那則 && 克那則.recalled === true);
  驗("對方拿不到原本的內容", !!克那則 && 克那則.text === "");

  console.log("④ 擋不該過的");
  const 別人的 = await post("/api/chat/recall", { playerId: 克.id, token: 克.token, friendId: 甲.id, seq: m2.msg.seq });
  驗("收不回別人的訊息", 別人的.ok === false && 別人的.error === "not yours", 別人的.error);
  const 還在 = await post("/api/chat/list", { playerId: 甲.id, token: 甲.token, friendId: 克.id });
  驗("被擋之後那則沒有被動到", (還在.msgs || []).some((m) => m.seq === m2.msg.seq && m.text === "這句話留著"));
  const 不存在 = await post("/api/chat/recall", { playerId: 甲.id, token: 甲.token, friendId: 克.id, seq: 9999 });
  驗("收回不存在的序號", 不存在.ok === false && 不存在.error === "not found");
  const 再收一次 = await post("/api/chat/recall", { playerId: 甲.id, token: 甲.token, friendId: 克.id, seq: m1.msg.seq });
  驗("已經收回的再收一次不會壞", 再收一次.ok === true);

  console.log("⑤ 邀請也收得回");
  const 房 = await post("/api/create-room", { name: 甲.nick });
  const 邀 = await post("/api/chat/send", { playerId: 甲.id, token: 甲.token, friendId: 克.id, kind: "invite", room: 房.code, text: "一起玩" });
  驗("送出一則邀請", 邀.ok === true && 邀.msg.room === 房.code);
  await post("/api/chat/recall", { playerId: 甲.id, token: 甲.token, friendId: 克.id, seq: 邀.msg.seq });
  const 邀後 = await post("/api/chat/list", { playerId: 克.id, token: 克.token, friendId: 甲.id });
  const 邀那則 = (邀後.msgs || []).find((m) => m.seq === 邀.msg.seq);
  驗("邀請變成已收回", !!邀那則 && 邀那則.recalled === true);
  驗("房號也一起拿掉了", !!邀那則 && !邀那則.room && !邀那則.kind, JSON.stringify(邀那則));
} catch (e) {
  if (String(e.message) !== "stop") { 失敗++; console.log("  ✘ 測試中途炸了：" + (e && e.stack || e)); }
} finally {
  console.log("");
  console.log("清掉測試帳號：");
  for (const a of 建出來的) {
    const d = await post("/api/profile/delete", { playerId: a.id, token: a.token, recoveryCode: a.recoveryCode });
    console.log("  " + (d.ok ? "✔" : "✘") + " " + a.nick + " (" + a.id + ")" + (d.ok ? "" : "  " + JSON.stringify(d)));
  }
  console.log("");
  console.log("通過 " + 通過 + " 項，失敗 " + 失敗 + " 項");
  process.exitCode = 失敗 ? 1 : 0;
}
