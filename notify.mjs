// Envoi des notifications du Carnet (lancé toutes les 15 min par GitHub Actions).
import { initializeApp, applicationDefault } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import { readFileSync } from "node:fs";

const sa = JSON.parse(readFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS, "utf8"));
initializeApp({ credential: applicationDefault(), projectId: sa.project_id });
const db = getFirestore(), fcm = getMessaging();
const URL = "https://carnet-camilli.web.app/";
const USERS = { chloe: "Chloé", claude: "Claude", robin: "Robin" };
const PREF0 = { matin: true, hMatin: "08:30", tache: true, retrait: true, mRetrait: 30, aprem: false, hAprem: "16:00", activite: true, calme: false, calmeDe: "22:00", calmeA: "07:00" };
const HOURS = { 2: 1, 3: 1, 4: 1, 5: 1, 6: 1 };
const TYPES = { raclette: "raclette", coffret: "coffret", plateau: "plateau", special: "commande spéciale" };

// Heure de Paris
const parts = Object.fromEntries(new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((p) => [p.type, p.value]));
const TODAY = `${parts.year}-${parts.month}-${parts.day}`;
const NOW = `${parts.hour}:${parts.minute}`;
const mins = (t) => { const [h, m] = (t || "0:0").split(":").map(Number); return h * 60 + m; };
const pd = (s) => { const [a, b, c] = s.split("-").map(Number); return new Date(Date.UTC(a, b - 1, c)); };
const ds = (d) => d.toISOString().slice(0, 10);
const add = (s, n) => { const d = pd(s); d.setUTCDate(d.getUTCDate() + n); return ds(d); };
const open = (s) => !!HOURS[pd(s).getUTCDay()];
const prevOpen = (s) => { let d = add(s, -1); while (!open(d)) d = add(d, -1); return d; };
const fkg = (n) => (Math.round(n * 100) / 100).toLocaleString("fr-FR") + " kg";
const hh = (t) => (t || "").replace(":", "h");

const [ordersS, tasksS, tokensS, prefsS, eventsS, stateD] = await Promise.all([
  db.collection("orders").get(), db.collection("tasks").get(), db.collection("tokens").get(),
  db.collection("prefs").get(), db.collection("events").get(), db.doc("notifstate/sent").get(),
]);
const orders = ordersS.docs.map((d) => d.data()), tasks = tasksS.docs.map((d) => d.data());
const prefs = {}; for (const u in USERS) prefs[u] = { ...PREF0 };
prefsS.docs.forEach((d) => { if (prefs[d.id]) prefs[d.id] = { ...PREF0, ...d.data() }; });
const tokens = {}; tokensS.docs.forEach((d) => { const u = d.data().user; (tokens[u] = tokens[u] || []).push(d.id); });
const sent = stateD.exists ? stateD.data().k || {} : {};
const pending = stateD.exists ? stateD.data().p || {} : {};
for (const k in sent) if (sent[k] < add(TODAY, -3)) delete sent[k];

console.log(`Heure de Paris : ${TODAY} ${NOW}`);
for (const u in USERS) console.log(`- ${USERS[u]}${quiet(u) ? " (heures calmes)" : ""} : ${(tokens[u] || []).length} appareil(s) · réglages ${JSON.stringify(prefs[u])}`);
console.log(`Événements en attente : ${eventsS.size}`);
let count = 0;
// Heures de réception : en dehors, on garde la notification pour l'envoyer à la reprise
function quiet(u) {
  const p = prefs[u]; if (!p.calme) return false;
  const n = mins(NOW), a = mins(p.calmeDe), b = mins(p.calmeA);
  return a <= b ? n >= a && n < b : n >= a || n < b;
}
async function send(user, title, body, key, drop) {
  if (key) { if (sent[key]) return; sent[key] = TODAY; }
  if (quiet(user)) { if (!drop) (pending[user] = pending[user] || []).push({ title, body }); return; }
  await push(user, title, body);
}
async function push(user, title, body) {
  for (const tok of tokens[user] || []) {
    try {
      await fcm.send({ token: tok, webpush: { notification: { title, body, icon: URL + "icon-192.png", badge: URL + "icon-192.png" }, fcmOptions: { link: URL + "#today" } } });
      count++;
    } catch (e) {
      const c = e.code || "";
      if (/registration-token-not-registered|invalid-registration-token|invalid-argument/.test(c)) await db.doc("tokens/" + tok).delete().catch(() => {});
      else console.error("Envoi impossible", user, c, e.message);
    }
  }
}

const total = (o) => (o.lines || []).reduce((a, l) => a + (+l.prix || 0) * (l.qte === "" || l.qte == null ? 1 : +l.qte || 0), 0);
function kgOf(o) {
  if (o.type !== "raclette") return { fro: 0, cha: 0 };
  const libs = (o.lines || []).map((l) => (l.lib || "").toLowerCase());
  let pers = +o.pers || 0; if (!pers) pers = (o.lines || []).reduce((s, l) => s + (l.qte === "" || l.qte == null ? 1 : +l.qte || 0), 0);
  let f = libs.some((x) => /fromage/.test(x)), c = libs.some((x) => /charcut/.test(x)); if (!f && !c) f = c = true;
  return { fro: f ? pers * 0.15 : 0, cha: c ? pers * 0.1 : 0 };
}

// 0. Notifications gardées pendant les heures calmes
for (const u in pending) {
  if (quiet(u) || !pending[u].length) continue;
  for (const m of pending[u]) await push(u, m.title, m.body);
  pending[u] = [];
}

// 1. Événements (nouvelle commande, composition, tâche, tâche attribuée) : une notification par élément
for (const d of eventsS.docs) {
  const ev = d.data();
  if (ev.type === "assign" && ev.to && prefs[ev.to]?.tache) await send(ev.to, "Nouvelle tâche pour toi", ev.text);
  for (const u in USERS) {
    if (u === ev.by || (ev.type === "assign" && u === ev.to)) continue;
    if (prefs[u].activite && ev.type !== "test") await send(u, "Le Carnet", ev.text);
  }
  await d.ref.delete();
}

const live = orders.filter((o) => o.statut !== "recup" && o.statut !== "aconf");
const lates = live.filter((o) => o.date && o.date < TODAY);
const todays = live.filter((o) => o.date === TODAY).sort((a, b) => (a.heure < b.heure ? -1 : 1));
const relances = orders.filter((o) => o.statut === "aconf" && (!o.relance || o.relance <= TODAY));
const coffrets = orders.filter((o) => o.statut === "aprep" && o.date && o.date > TODAY && prevOpen(o.date) <= TODAY);
const dueTasks = tasks.filter((t) => !t.fait && t.ech <= TODAY);

for (const u in USERS) {
  const p = prefs[u];
  // 2. Résumé du matin
  if (p.matin && mins(NOW) >= mins(p.hMatin) && mins(NOW) < mins(p.hMatin) + 180) {
    const k = todays.concat(lates).reduce((a, o) => { const x = kgOf(o); a.fro += x.fro; a.cha += x.cha; return a; }, { fro: 0, cha: 0 });
    const mine = dueTasks.filter((t) => t.qui === u).length;
    const bits = [];
    bits.push(todays.length ? `${todays.length} retrait${todays.length > 1 ? "s" : ""} (${todays.slice(0, 3).map((o) => hh(o.heure) + " " + o.client).join(", ")}${todays.length > 3 ? "…" : ""})` : "Aucun retrait");
    if (lates.length) bits.unshift(`⚠️ ${lates.length} commande${lates.length > 1 ? "s" : ""} non récupérée${lates.length > 1 ? "s" : ""} (${lates.slice(0, 3).map((o) => o.client).join(", ")}${lates.length > 3 ? "…" : ""})`);
    if (mine) bits.push(`${mine} tâche${mine > 1 ? "s" : ""} pour toi`);
    if (dueTasks.length - mine > 0) bits.push(`${dueTasks.length - mine} pour l'équipe`);
    if (relances.length) bits.push(`${relances.length} client${relances.length > 1 ? "s" : ""} à relancer`);
    if (coffrets.length) bits.push(`${coffrets.length} commande${coffrets.length > 1 ? "s" : ""} à préparer pour le prochain retrait`);
    if (k.fro || k.cha) bits.push(`raclette : ${fkg(k.fro)} fromage, ${fkg(k.cha)} charcuterie`);
    await send(u, `Bonjour ${USERS[u]} ☀️`, bits.join(" · "), `matin:${u}:${TODAY}`);
  }
  // 3. Rappel de l'après-midi
  if (p.aprem && mins(NOW) >= mins(p.hAprem) && mins(NOW) < mins(p.hAprem) + 120) {
    const mine = dueTasks.filter((t) => t.qui === u);
    if (mine.length || relances.length) {
      const bits = [];
      if (mine.length) bits.push(`${mine.length} tâche${mine.length > 1 ? "s" : ""} pour toi (${mine.slice(0, 2).map((t) => t.titre).join(", ")}${mine.length > 2 ? "…" : ""})`);
      if (relances.length) bits.push(`${relances.length} client${relances.length > 1 ? "s" : ""} à relancer`);
      await send(u, "Il reste à faire", bits.join(" · "), `aprem:${u}:${TODAY}`);
    }
  }
  // 4. Avant un retrait
  if (p.retrait) {
    for (const o of todays) {
      if (!o.heure) continue;
      const t = mins(o.heure), n = mins(NOW);
      if (n >= t - (+p.mRetrait || 30) && n <= t) {
        const reste = Math.max(0, total(o) - (+o.acompte || 0));
        await send(u, `Retrait à ${hh(o.heure)}`, `${o.client} · ${TYPES[o.type] || ""} · ${o.statut === "pret" ? "prêt" : "à préparer"}${reste ? " · reste " + reste.toLocaleString("fr-FR") + " €" : ""}`, `retrait:${u}:${o.id}:${TODAY}`, true);
      }
    }
  }
}

await db.doc("notifstate/sent").set({ k: sent, p: pending, at: new Date().toISOString() });
console.log(`${TODAY} ${NOW} — ${count} notification(s) envoyée(s)`);
