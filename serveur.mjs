// Service de commande talza : compte les audits payés aujourd'hui et ouvre le paiement Stripe tant qu'il reste de la place.
// Gauthier, 23/11/2026 09h33-09h35 : « on a limiter à combien d'audit par jour dispo ? preciser que audit dispo le
// lendemain si stock out », « un truc dynamique », « construit compteur ».
//
//   GET /dispo      → { restants, limite, places_lancement, lancement, prix } (lu par le site pour le compteur)
//   GET /commander  → crée une page de paiement Stripe et y redirige ; complet → retour sur talza.io/#complet
//
// Aucun secret ici : tout vient de l'environnement (réglages Render). Aucune dépendance : Node 18+ et fetch.
//   STRIPE_CLE        clé RESTREINTE (rk_live_…) : Checkout Sessions en écriture, rien d'autre
//   PRIX_LANCEMENT    price_… à 19 € TTC
//   PRIX_NORMAL       price_… à 49 € TTC (facultatif : sans lui, plus de vente après le lancement)
//   FIN_LANCEMENT     2026-11-29T23:59:59+01:00
//   PLACES_LANCEMENT  20   (total au prix de lancement)
//   PAR_JOUR          5    (audits par jour, minuit à minuit, heure de Madrid)
//   SITE              https://talza.io
//   PAGE_AUDIT        /        (mettre /audit/ le jour où l'accueil devient Le Radar : retours de Stripe et « complet »)
//   RADAR_CLE         clé d'au moins 32 caractères, la même que ~/.grapper-robot/radar/radar.cle sur le Mac : signe les
//                     liens « confirmer » et « se désinscrire » du Radar. Sans elle, ces liens sont refusés.
//
//   POST /inscription   → une adresse mail pour Le Radar gratuit (gardée en mémoire jusqu'au relevé du Mac)
//   POST /radar/geste   → clic sur « confirmer » ou « me désinscrire » (lien signé)
//   POST /radar/releve  → le Mac reprend inscriptions, gestes et abonnements (clé PROSPECTION_CLE), et acquitte les précédents
//   GET  /radar/bienvenue?session_id=cs_…  → retour de Stripe après l'abonnement : le paiement est vérifié AVANT de donner
//                       l'adresse du numéro complet en cours (Gauthier, 01/12 08h37 : « si la personne achete elle recoit le
//                       radar correspondant à la periode du moment instantanement »)
//   RADAR_PAIEMENT    plink_… : le lien de paiement de l'abonnement (seules ses sessions ouvrent l'accès)
//   GET  /radar/abonner → ouvre le paiement de l'abonnement (Checkout, mode abonnement) avec la case des conditions et la
//                       renonciation EXPRESSE au droit de rétractation (art. L221-28 13° C. conso. ; Gauthier 01/12 10h16)
//   RADAR_PRIX        price_… de l'abonnement (9 € par mois)
//   RADAR_PRIX_MARRAINE price_… à 4,90 € par mois (facultatif) : pour /radar/abonner?m=<lien signé>, 3 amies parrainées
//   RADAR_PORTAIL     https://billing.stripe.com/p/login/… : le portail client Stripe (gérer, arrêter son abonnement)
//   POST /radar/abonnements → le Mac demande l'état de ses abonnements (clé PROSPECTION_CLE) ; exige que STRIPE_CLE
//                       ait aussi « Subscriptions : lecture ». Sans ce droit : réponse vide, le Mac ne change rien.
//   RADAR_COMPLET_BEAUTE  https://audit.talza.io/radar/<code>/ : le numéro complet en cours (le Mac le met aussi à jour
//                       à chaque relevé, avec --poser-complet ; la variable sert après un redémarrage)
import http from "node:http";
import crypto from "node:crypto";

const E = process.env;
const CLE = E.STRIPE_CLE;
const SITE = (E.SITE || "https://talza.io").replace(/\/$/, "");
const PAR_JOUR = +(E.PAR_JOUR || 5);
const PLACES_LANCEMENT = +(E.PLACES_LANCEMENT || 20);
const FIN_LANCEMENT = Date.parse(E.FIN_LANCEMENT || "2026-11-29T23:59:59+01:00");
const DEBUT_LANCEMENT = Date.parse(E.DEBUT_LANCEMENT || "2026-11-23T00:00:00+01:00");
const ZONE = "Europe/Madrid";
const PAGE_AUDIT = /^\/[a-z0-9/-]{0,40}$/.test(E.PAGE_AUDIT || "") ? E.PAGE_AUDIT : "/";

if (!CLE || !E.PRIX_LANCEMENT) { console.error("STRIPE_CLE et PRIX_LANCEMENT sont obligatoires"); process.exit(1); }

async function stripe(chemin, corps) {
  const r = await fetch((E.STRIPE_API || "https://api.stripe.com/v1/") + chemin, {
    method: corps ? "POST" : "GET",
    headers: { Authorization: "Bearer " + CLE, ...(corps ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: corps ? new URLSearchParams(corps) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json();
  if (!r.ok) throw new Error("Stripe " + r.status + " : " + (j.error && j.error.message));
  return j;
}

// Minuit à Madrid, en secondes Unix (on cherche l'heure UTC où il est 00:00 à Madrid aujourd'hui).
function minuitMadrid(t = Date.now()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(t)).map(x => [x.type, x.value]));
  const ecoule = (+p.hour * 3600 + +p.minute * 60 + +p.second) * 1000;
  return Math.floor((t - ecoule) / 1000);
}

// Paiements réussis depuis `depuis` (secondes). Seules les sessions complètes ET payées comptent : une page de paiement
// ouverte puis abandonnée ne prend pas de place (sinon n'importe qui bloquerait la journée en ouvrant cinq pages).
async function payes(depuis, filtre = () => true) {
  let n = 0, apres = null;
  for (let tour = 0; tour < 10; tour++) {
    const q = new URLSearchParams({ status: "complete", limit: "100", "created[gte]": String(depuis) });
    if (apres) q.set("starting_after", apres);
    const j = await stripe("checkout/sessions?" + q);
    // seuls les audits (paiement unique) comptent : un abonnement au Radar ne prend pas une place d'audit du jour
    for (const s of j.data) if (s.payment_status === "paid" && s.mode !== "subscription" && filtre(s) && !/@(grapperagency\.com|talza\.io)$/i.test(s.customer_details?.email || "")) n++;   // un achat test de la maison ne prend pas de place
    if (!j.has_more || !j.data.length) break;
    apres = j.data[j.data.length - 1].id;
  }
  return n;
}

let cache = { t: 0, v: null };

/* ─── Tableau de bord (Gauthier, 23/11 11h52 : « go tableau de bord ») : clics sur « Commander » (sessions de paiement
   créées), ventes, chiffre d'affaires, abandons, par jour. Lecture seule de Stripe ; protégé par un mot de passe
   (TABLEAU_MDP, réglage Render) vérifié AVANT toute lecture ; sans ce réglage, la page n'existe pas. */
const jourMadrid = (sec) => new Intl.DateTimeFormat("fr-CA", { timeZone: ZONE }).format(new Date(sec * 1000));
async function sessionsDepuis(depuis) {
  const toutes = []; let apres = null;
  for (let tour = 0; tour < 20; tour++) {
    const q = new URLSearchParams({ limit: "100", "created[gte]": String(depuis) });
    if (apres) q.set("starting_after", apres);
    const j = await stripe("checkout/sessions?" + q);
    toutes.push(...j.data);
    if (!j.has_more || !j.data.length) break;
    apres = j.data[j.data.length - 1].id;
  }
  return toutes;
}
function autorise(req) {
  const mdp = E.TABLEAU_MDP || "";
  if (mdp.length < 12) return false;
  const m = /^Basic (.+)$/.exec(req.headers.authorization || "");
  if (!m) return false;
  const recu = Buffer.from(Buffer.from(m[1], "base64").toString("utf8").split(":").slice(1).join(":"));
  const attendu = Buffer.from(mdp);
  return recu.length === attendu.length && crypto.timingSafeEqual(recu, attendu);
}
/* Chiffres de prospection poussés par l'outil du Mac mini toutes les 10 minutes (compteurs seulement, aucun nom).
   Gardés en mémoire : après un redémarrage, le prochain envoi du Mac les remet. */
let prospection = null;
/* Visites de la page d'accueil (Gauthier, 23/11 12h20) : chaque chargement de talza.io demande /dispo ; on compte ces
   demandes venues du site, par jour, sans cookie ni adresse IP. Le Mac les reprend à chaque envoi de chiffres et les
   garde (la mémoire d'ici repart de zéro à chaque redémarrage). */
let visites = {};
/* Vues de la page d'exemple talza.io/exemple/ (Gauthier, 23/11 15h27 « go ») : c'est là que mène le lien des mails de
   prospection. Même principe : /vue appelé par la page, compté si l'Origin est le site, repris et gardé par le Mac. */
let vuesExemple = {};
/* Visites par source (Gauthier, 23/11 20h33 : pub Meta, « 3 oui ») : talza.io/?ref=meta → /dispo?ref=meta et
   /commander?ref=meta (metadata Stripe). Seulement [a-z0-9_-]{1,20} : rien d'autre n'est gardé. */
const REF = /^[a-z0-9_-]{1,20}$/;
let visitesRef = {};   // { jour: { ref: n } }
/* Le Radar dans le tableau (Gauthier, 01/12 10h38 : « on peut mettre à jour le tableau talza aussi ? ») : vues de
   l'accueil Radar et de la page Radar complet (/vue?p=accueil|complet, Origin talza.io, sans cookie ni IP), rendues au
   Mac à chaque relevé (il les garde) ; inscrites, désinscrites, abonnées : chiffres poussés par le Mac (aucune adresse). */
let vuesRadar = {};    // { jour: { accueil: n, complet: n, lecture: n } }
/* Lecture du numéro complet (Gauthier, 01/12 14h22 : « je veux savoir si elle regarde ou pas ») : chaque créatrice de l'agence
   a un lien signé (/lu?i=…&n=…&s=…) qui note le premier clic puis renvoie au numéro. Le service ne garde que l'identifiant
   et l'heure, rendus au Mac au relevé suivant ; le Mac seul sait qui c'est. */
let lusRadar = {};     // { "id:numero": iso du premier clic }
const AUDIT = (E.AUDIT || "https://audit.talza.io").replace(/\/$/, "");
let radarStats = null; // dernier envoi du Mac
const PAGES_RADAR = new Set(["accueil", "complet"]);   // depuis talza.io ; « lecture » vient de la page du numéro (audit.talza.io)
/* Avis des créatrices (Gauthier, 24/11 12h21) : talza.io/avis/ poste ici. Gardés en mémoire jusqu'à ce que le Mac les
   reprenne (toutes les 2 min, avec les chiffres) ; jamais affichés ni renvoyés au navigateur. Plafond de 200 en
   attente : au-delà, refus (ce n'est plus une créatrice, c'est un robot). */
let avisEnAttente = [];
const txt = (v, max) => String(v ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max);
async function recevoirAvis(req, res) {
  const entete = { "Access-Control-Allow-Origin": SITE, "Cache-Control": "no-store" };
  if (req.headers.origin !== SITE) { res.writeHead(403, entete); return res.end(); }
  let corps = "";
  for await (const morceau of req) { corps += morceau; if (corps.length > 10_000) { res.writeHead(413, entete); return res.end(); } }
  let d; try { d = JSON.parse(corps); } catch { res.writeHead(400, entete); return res.end(); }
  if (!d || typeof d !== "object") { res.writeHead(400, entete); return res.end(); }
  if (d.site) { res.writeHead(204, entete); return res.end(); }   // champ piège rempli : un robot, on fait comme si
  const note = Math.floor(+d.note);
  const publication = ["nom", "prenom", "non"].includes(d.publication) ? d.publication : "";
  const a = { recu: new Date().toISOString(), note, servi: txt(d.servi, 1500), changer: txt(d.changer, 1500), recommander: txt(d.recommander, 1500),
    prenom: txt(d.prenom, 60), tiktok: txt(d.tiktok, 60), publication };
  if (!(note >= 1 && note <= 5) || !publication || !(a.servi || a.changer || a.recommander) || avisEnAttente.length >= 200) { res.writeHead(400, entete); return res.end(); }
  avisEnAttente.push(a);
  res.writeHead(204, entete); return res.end();
}

/* ─── Le Radar gratuit (Gauthier, 30/11 21h36 : « fais tout ce qu'il faut pour que tout marche ») ───────────────────────
   Ce service ne garde RIEN durablement : il met en attente, en mémoire, ce que le site lui envoie, et le Mac vient le
   chercher chaque minute (audits/radar/inscriptions.mjs), puis ACQUITTE ce qu'il a bien écrit chez lui. Un élément non
   acquitté est resservi au relevé suivant : une réponse perdue en route ne perd personne. Seul un redémarrage du
   service entre un clic et le relevé (une minute) peut perdre un élément : dette connue, notée dans LISEZMOI.
   - L'adresse mail est une donnée ; le POUVOIR est le lien signé (confirmer, se désinscrire) : HMAC de l'identifiant
     tiré au hasard par le Mac, comparé à temps constant. L'adresse n'est jamais dans une URL.
   - Un refus ne renseigne pas : même réponse que l'adresse soit nouvelle, déjà inscrite ou désinscrite (ce service
     ne le sait d'ailleurs pas). Champ piège rempli : on répond comme si de rien n'était.
   - Aucune adresse IP n'est lue ni gardée ; le frein est global (30 inscriptions par minute, 500 en attente). */
const RADAR_CLE = E.RADAR_CLE || "";
const RADAR_THEMES = new Set(["beaute"]);
const MAIL = /^[^\s@<>"',;:\\()\[\]]{1,64}@[a-z0-9](?:[a-z0-9.-]{0,180}[a-z0-9])?\.[a-z]{2,24}$/i;
let radarAttente = [];                 // { id, type: "inscription" | "geste", … }
let radarMinute = { t: 0, n: 0 };
async function corpsJson(req, max) {
  let corps = "";
  for await (const morceau of req) { corps += morceau; if (corps.length > max) return null; }
  try { const d = JSON.parse(corps); return d && typeof d === "object" && !Array.isArray(d) ? d : null; } catch { return null; }
}
const fin = (res, code, entete) => { res.writeHead(code, entete); res.end(); };
async function radarInscription(req, res) {
  const entete = { "Access-Control-Allow-Origin": SITE, "Cache-Control": "no-store" };
  if (req.headers.origin !== SITE) return fin(res, 403, entete);
  const d = await corpsJson(req, 2000);
  if (!d) return fin(res, 400, entete);
  // parrainage (02/12) : le site reçoit le code du lien personnel, tiré de l'adresse par HMAC (même calcul que le Mac,
  // inscriptions.mjs codeParrain). Même réponse que l'adresse soit nouvelle ou non ; le champ piège reçoit un code au hasard.
  const rendre = (code) => { res.writeHead(200, { ...entete, "Content-Type": "application/json" }); res.end(JSON.stringify(RADAR_CLE.length >= 32 ? { parrain: code } : {})); };
  if (d.site) return rendre(crypto.randomBytes(5).toString("hex"));
  const email = txt(d.email, 254).toLowerCase(), theme = String(d.theme || "");
  if (!MAIL.test(email) || email.includes("..") || !RADAR_THEMES.has(theme)) return fin(res, 400, entete);
  const m = Math.floor(Date.now() / 60000);
  if (radarMinute.t !== m) radarMinute = { t: m, n: 0 };
  if (++radarMinute.n > 30 || radarAttente.length >= 500) return fin(res, 503, entete);
  if (!radarAttente.some((x) => x.type === "inscription" && x.email === email && x.theme === theme))
    radarAttente.push({ id: crypto.randomUUID(), type: "inscription", email, theme, recu: new Date().toISOString(), ...(REF.test(String(d.ref || "")) ? { ref: String(d.ref) } : {}) });
  return rendre(crypto.createHmac("sha256", RADAR_CLE).update("parrain:" + email).digest("hex").slice(0, 10));
}
function signatureOk(i, s) {
  if (RADAR_CLE.length < 32) return false;
  const attendu = Buffer.from(crypto.createHmac("sha256", RADAR_CLE).update("radar:" + i).digest("base64url"));
  const recu = Buffer.from(String(s));
  return recu.length === attendu.length && crypto.timingSafeEqual(recu, attendu);
}
async function radarGeste(req, res) {
  const entete = { "Access-Control-Allow-Origin": SITE, "Cache-Control": "no-store" };
  if (req.headers.origin !== SITE) return fin(res, 403, entete);
  const d = await corpsJson(req, 500);
  const i = String(d?.i || ""), geste = String(d?.geste || "");
  // lien incomplet, mauvaise signature, geste inconnu : la même réponse pour les trois
  if (!d || !/^[a-f0-9]{32}$/.test(i) || !["confirmer", "desinscrire"].includes(geste) || !signatureOk(i, d.s)) return fin(res, 400, entete);
  if (radarAttente.length >= 2000) return fin(res, 503, entete);
  if (!radarAttente.some((x) => x.type === "geste" && x.i === i && x.geste === geste))
    radarAttente.push({ id: crypto.randomUUID(), type: "geste", geste, i, recu: new Date().toISOString() });
  return fin(res, 204, entete);
}
async function radarReleve(req, res) {
  if (!cleProspectionOk(req)) return fin(res, 401, {});
  const d = await corpsJson(req, 200_000);
  const acquittes = new Set(Array.isArray(d?.acquitte) ? d.acquitte.map(String) : []);
  radarAttente = radarAttente.filter((x) => !acquittes.has(x.id));
  // le Mac dit quel numéro complet est en cours, par thème (seules les adresses audit.talza.io sont acceptées)
  for (const [t, u] of Object.entries(d?.en_cours || {})) if (RADAR_THEMES.has(t) && ADRESSE_COMPLET.test(String(u))) radarEnCours[t] = String(u);
  const st = d?.stats;
  if (st && typeof st === "object") {
    const n = (v) => Number.isFinite(+v) && +v >= 0 ? Math.floor(+v) : 0;
    const parJ = (o, cles) => Object.fromEntries(Object.entries(o || {}).filter(([j]) => /^\d{4}-\d{2}-\d{2}$/.test(j)).slice(-400)
      .map(([j, v]) => [j, Object.fromEntries(cles.map((k) => [k, n(v?.[k])]))]));
    radarStats = { recu: new Date().toISOString(), inscrites: n(st.inscrites), desinscrites: n(st.desinscrites), abonnees: n(st.abonnees),
      par_jour: parJ(st.par_jour, ["inscriptions", "desinscriptions", "accueil", "complet", "lecture"]) };
  }
  const vuesARendre = vuesRadar; vuesRadar = {};
  const lusARendre = lusRadar; lusRadar = {};
  if (st?.agence && typeof st.agence === "object" && radarStats) {
    const a = st.agence, n = (v) => Number.isFinite(+v) && +v >= 0 ? Math.floor(+v) : 0;
    radarStats.agence = { total: n(a.total), numero: /^\d{2,3}$/.test(String(a.numero || "")) ? String(a.numero) : "", recus: n(a.recus), lus: n(a.lus),
      prenoms: Array.isArray(a.prenoms) ? a.prenoms.slice(0, 60).map((x) => String(x).slice(0, 30)) : [] };
  }
  // les vues rendues sont déjà ajoutées ici, sinon le tableau baisse jusqu'au prochain envoi du Mac
  if (radarStats) for (const [j, v] of Object.entries(vuesARendre)) { const x = (radarStats.par_jour[j] ??= { inscriptions: 0, desinscriptions: 0, accueil: 0, complet: 0 }); x.accueil += v.accueil || 0; x.complet += v.complet || 0; x.lecture = (x.lecture || 0) + (v.lecture || 0); }
  if (radarStats && st?.par_source && typeof st.par_source === "object") radarStats.par_source = Object.fromEntries(Object.entries(st.par_source).filter(([k]) => REF.test(k)).map(([k, v]) => [k, { visites: Math.floor(+v?.visites || 0), inscriptions: Math.floor(+v?.inscriptions || 0) }]));
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ elements: radarAttente, vues: vuesARendre, lus: lusARendre }));
}
/* ─── Le Radar complet : l'accès juste après le paiement ────────────────────────────────────────────────────────────────
   Stripe renvoie l'abonnée ici avec l'identifiant de sa session de paiement. On vérifie CHEZ STRIPE, avant de montrer
   quoi que ce soit : session terminée, payée, ouverte par le lien de l'abonnement Radar. Alors seulement on donne
   l'adresse du numéro complet en cours, et on met l'abonnement en attente pour le Mac, qui envoie le même lien par mail
   puis chaque nouveau numéro.
   - Le pouvoir, c'est l'identifiant de session : il n'existe que dans le navigateur de celle qui a payé. La page ne
     l'envoie nulle part (no-referrer), ne s'indexe pas, ne se garde pas en cache.
   - Un refus ne renseigne pas : session inconnue, pas payée, autre produit → la même page, sans dire laquelle des trois.
   - Payée il y a un instant mais pas encore « paid » chez Stripe (rare) : même page, qui propose de recharger. */
const RADAR_PAIEMENT = /^plink_[A-Za-z0-9]{10,}$/.test(E.RADAR_PAIEMENT || "") ? E.RADAR_PAIEMENT : "";
const ADRESSE_COMPLET = /^https:\/\/audit\.talza\.io\/radar\/[a-z0-9]{16}\/$/;
const RADAR_PORTAIL = /^https:\/\/billing\.stripe\.com\/p\/login\/[A-Za-z0-9_-]{8,80}$/.test(E.RADAR_PORTAIL || "") ? E.RADAR_PORTAIL : "";
/* Le Mac envoie les identifiants d'abonnement qu'il connaît ; on rend leur état chez Stripe (active, canceled…). Un
   abonnement arrêté depuis le portail ne reçoit plus de numéro. Rien d'autre que l'état ne repart. */
async function radarAbonnements(req, res) {
  if (!cleProspectionOk(req)) return fin(res, 401, {});
  const d = await corpsJson(req, 50_000);
  const ids = (Array.isArray(d?.ids) ? d.ids : []).map(String).filter((x) => /^sub_[A-Za-z0-9]{8,80}$/.test(x)).slice(0, 300);
  const etats = {};
  for (const id of ids) {
    try { const a = await stripe("subscriptions/" + id); etats[id] = String(a.status || ""); }
    catch (e) { if (/^Stripe 40[13]/.test(e.message)) break; }      // pas le droit de lecture : on ne dit rien
  }
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ etats }));
}
const radarEnCours = { beaute: ADRESSE_COMPLET.test(E.RADAR_COMPLET_BEAUTE || "") ? E.RADAR_COMPLET_BEAUTE : "" };
function pageRadar(res, code, titre, corps) {
  res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex",
    "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff" });
  res.end(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${h(titre)}</title>
<style>body{margin:0;font:17px/1.55 system-ui,-apple-system,Segoe UI,sans-serif;background:#fbfaff;color:#141a3c}main{max-width:460px;margin:0 auto;padding:56px 20px}h1{font-size:1.7rem;line-height:1.2;margin:0 0 14px}p{margin:0 0 16px}.b{display:inline-block;background:#141a3c;color:#fff;text-decoration:none;font-weight:700;padding:14px 24px;border-radius:999px}.p{color:#666a88;font-size:.9rem}</style></head><body><main>${corps}</main></body></html>`);
}
const RADAR_PRIX = /^price_[A-Za-z0-9]{10,}$/.test(E.RADAR_PRIX || "") ? E.RADAR_PRIX : "";
/* Prix marraine (Gauthier, 02/12 18h40 : « 4,9€ », à vie) : 3 amies inscrites donnent droit à l'abonnement à 4,90 € par mois.
   Le lien est un POUVOIR (une remise) : /radar/abonner?m=<identifiant>.<HMAC "marraine:"+identifiant>, émis par le Mac
   seulement quand la récompense est acquise, comparé à temps constant. Le premier mois est offert (essai de 30 jours). Lien faux ou prix absent : le prix normal, sans rien dire. */
const RADAR_PRIX_MARRAINE = /^price_[A-Za-z0-9]{10,}$/.test(E.RADAR_PRIX_MARRAINE || "") ? E.RADAR_PRIX_MARRAINE : "";
function marraineOk(m) {
  const [i, sig] = String(m || "").split(".");
  if (RADAR_CLE.length < 32 || !/^[a-f0-9]{32}$/.test(i || "") || !sig) return false;
  const attendu = Buffer.from(crypto.createHmac("sha256", RADAR_CLE).update("marraine:" + i).digest("base64url")), recu = Buffer.from(sig);
  return recu.length === attendu.length && crypto.timingSafeEqual(recu, attendu);
}
async function radarAbonner(res, moi = false, m = "") {
  if (!RADAR_PRIX) return rediriger(res, SITE + "/");
  const marraine = RADAR_PRIX_MARRAINE && marraineOk(m);
  const s = await stripe("checkout/sessions", {
    mode: "subscription",
    "line_items[0][price]": marraine ? RADAR_PRIX_MARRAINE : RADAR_PRIX,
    "line_items[0][quantity]": "1",
    "automatic_tax[enabled]": "true",
    "consent_collection[terms_of_service]": "required",
    "custom_text[terms_of_service_acceptance][message]": "J'accepte les [conditions de vente](" + SITE + "/conditions/#radar). Je demande à accéder tout de suite au Radar complet et je renonce à mon droit de rétractation de 14 jours dès que le numéro en cours m'est donné.",
    "custom_text[submit][message]": "Juste après le paiement, tu accèdes au numéro en cours ; son lien t'arrive aussi par mail. Les numéros sortent le 3 et le 17 de chaque mois. Tu arrêtes quand tu veux.",
    "metadata[offre]": "radar",
    "subscription_data[metadata][offre]": "radar",
    // marraine : la carte est demandée tout de suite, le premier mois est offert (Gauthier, 02/12 18h50-18h51), puis 4,90 € par mois
    ...(marraine ? { "metadata[marraine]": "1", "subscription_data[metadata][marraine]": "1", "subscription_data[trial_period_days]": "30",
      "custom_text[submit][message]": "Ton premier mois est offert : rien n'est prélevé aujourd'hui. Dans 30 jours, puis chaque mois, 4,90 € sont prélevés, sauf si tu arrêtes avant. Tu accèdes tout de suite au numéro en cours ; les suivants sortent le 3 et le 17. Tu arrêtes quand tu veux." } : {}),
    ...(moi ? { "metadata[interne]": "1" } : {}),
    success_url: "https://talza-commande.onrender.com/radar/bienvenue?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: SITE + "/",
  });
  return rediriger(res, s.url);
}
async function radarBienvenue(req, res) {
  const id = new URL(req.url, "http://x").searchParams.get("session_id") || "";
  const refus = () => pageRadar(res, 404, "Le Radar", `<h1>Ce lien ne donne accès à rien.</h1><p>Si tu viens de t'abonner, attends une minute puis recharge cette page. Le lien de ton numéro t'arrive aussi par mail.</p><p class="p">Un souci ? Réponds simplement au reçu Stripe.</p>`);
  if (!/^cs_(live|test)_[A-Za-z0-9]{10,200}$/.test(id)) return refus();
  let c;
  try { c = await stripe("checkout/sessions/" + id); }
  catch (e) { if (/^Stripe 4\d\d/.test(e.message)) return refus(); throw e; }   // session inconnue = même refus ; Stripe en panne = « un instant »
  const email = String(c.customer_details?.email || "").toLowerCase();
  const radar = (RADAR_PAIEMENT && c.payment_link === RADAR_PAIEMENT) || c.metadata?.offre === "radar";   // lien Stripe ou notre page
  // payé, ou mois offert d'une marraine (carte enregistrée, rien à payer aujourd'hui : Stripe dit « no_payment_required »)
  const regle = c.payment_status === "paid" || (c.payment_status === "no_payment_required" && c.metadata?.marraine === "1");
  if (c.status !== "complete" || !regle || !radar || c.mode !== "subscription" || !MAIL.test(email)) return refus();
  const theme = "beaute";
  if (!radarAttente.some((x) => x.type === "abonnement" && x.session === c.id) && radarAttente.length < 2000)
    radarAttente.push({ id: crypto.randomUUID(), type: "abonnement", session: c.id, email, theme, abonnement: String(c.subscription || ""), recu: new Date().toISOString() });
  const url = radarEnCours[theme];
  return pageRadar(res, 200, "Bienvenue dans le Radar", `<h1>C'est bon, bienvenue dans le Radar Beauté complet.</h1>`
    + (url ? `<p>Ton numéro est prêt : la quinzaine en cours, en entier.</p><p><a class="b" href="${h(url)}" rel="noreferrer">Lire mon Radar</a></p><p class="p">Le même lien t'arrive par mail dans quelques minutes, à ${h(email)}. Les prochains numéros sortent le 3 et le 17 de chaque mois.</p>`
           : `<p>Ton numéro t'arrive par mail dans quelques minutes, à ${h(email)}. Les prochains sortent le 3 et le 17 de chaque mois.</p>`)
    + (RADAR_PORTAIL ? `<p class="p">Gérer ou arrêter ton abonnement, quand tu veux : <a href="${h(RADAR_PORTAIL)}" rel="noreferrer">ton espace abonnement</a>.</p>`
                     : `<p class="p">Pour arrêter ton abonnement, réponds simplement à un de nos mails.</p>`));
}
const estMoi = (req) => new URL(req.url, "http://x").searchParams.has("moi");   // visites de Gauthier : jamais comptées (23/11 21h34)
const refDe = (req) => { const v = String(new URL(req.url, "http://x").searchParams.get("ref") || "").toLowerCase(); return REF.test(v) ? v : ""; };
function nettoyerRef(o) { const out = {}; for (const [j, m] of Object.entries(o || {})) { if (!/^\d{4}-\d{2}-\d{2}$/.test(j) || typeof m !== "object" || !m) continue; for (const [k, v] of Object.entries(m)) if (REF.test(k) && Number.isFinite(+v) && +v >= 0) (out[j] ??= {})[k] = Math.floor(+v); } return out; }
function cleProspectionOk(req) {
  const cle = E.PROSPECTION_CLE || "";
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
  if (cle.length < 32 || !m) return false;
  const a = Buffer.from(m[1]), b = Buffer.from(cle);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
async function recevoirProspection(req, res) {
  if (!cleProspectionOk(req)) { res.writeHead(401); return res.end(); }
  let corps = "";
  for await (const morceau of req) { corps += morceau; if (corps.length > 50_000) { res.writeHead(413); return res.end(); } }
  const d = JSON.parse(corps);
  const n = (v) => Number.isFinite(+v) && +v >= 0 ? Math.floor(+v) : 0;
  const parJour = {};
  for (const [j, v] of Object.entries(d.par_jour || {})) if (/^\d{4}-\d{2}-\d{2}$/.test(j)) parJour[j] = { mails1: n(v.mails1), relances: n(v.relances), reponses: n(v.reponses), rebonds: n(v.rebonds) };
  prospection = { recu: new Date().toISOString(), profils_trouves: n(d.profils_trouves), en_file: n(d.en_file), mails1: n(d.mails1), relances: n(d.relances),
    reponses: n(d.reponses), reponses_apres_relance: n(d.reponses_apres_relance), rebonds: n(d.rebonds), ecartes: n(d.ecartes), sans_reponse: n(d.sans_reponse), par_jour: parJour,
    visites: Object.fromEntries(Object.entries(d.visites || {}).filter(([j]) => /^\d{4}-\d{2}-\d{2}$/.test(j)).map(([j, v]) => [j, n(v)])),
    vues_exemple: Object.fromEntries(Object.entries(d.vues_exemple || {}).filter(([j]) => /^\d{4}-\d{2}-\d{2}$/.test(j)).map(([j, v]) => [j, n(v)])),
    visites_ref: nettoyerRef(d.visites_ref) };
  const aRendre = visites; visites = {};
  const exARendre = vuesExemple; vuesExemple = {};
  const refARendre = visitesRef; visitesRef = {};
  const avisARendre = avisEnAttente; avisEnAttente = [];
  for (const [j, m] of Object.entries(refARendre)) for (const [k, v] of Object.entries(m)) (prospection.visites_ref[j] ??= {})[k] = (prospection.visites_ref[j][k] || 0) + v;
  for (const [j, v] of Object.entries(exARendre)) prospection.vues_exemple[j] = (prospection.vues_exemple[j] || 0) + v;
  // Les visites rendues au Mac sont déjà comptées ici aussi : sinon le tableau baisse jusqu'au prochain envoi du Mac
  // (2 visites → 1, vu par Gauthier le 23/11 12h57).
  for (const [j, v] of Object.entries(aRendre)) prospection.visites[j] = (prospection.visites[j] || 0) + v;
  res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ visites: aRendre, vues_exemple: exARendre, visites_ref: refARendre, avis: avisARendre }));
}
function sectionSources(ses) {
  const src = {};
  const add = (k) => (src[k] ??= { visites: 0, clics: 0, ventes: 0, ca: 0 });
  for (const m of [prospection?.visites_ref || {}, visitesRef]) for (const o of Object.values(m)) for (const [k, v] of Object.entries(o)) add(k).visites += v;
  for (const x of ses) { const k = x.metadata?.ref; if (!k || !REF.test(k)) continue; const d = add(k); d.clics++; if (x.status === "complete" && x.payment_status === "paid") { d.ventes++; d.ca += (x.amount_total || 0) / 100; } }
  const l = Object.entries(src).sort((a, b) => b[1].visites - a[1].visites).map(([k, d]) => `<tr><td>${h(k)}</td><td class="n">${d.visites}</td><td class="n">${d.clics}</td><td class="n">${d.ventes}</td><td class="n">${d.ca.toFixed(2).replace(".", ",")} €</td></tr>`).join("");
  return `<h2>Par source (liens ?ref=…)</h2><div class="defile"><table><thead><tr><th>Source</th><th class="n">Visites</th><th class="n">Clics</th><th class="n">Ventes</th><th class="n">Encaissé</th></tr></thead><tbody>${l || '<tr><td colspan="5">Aucune visite avec ?ref= pour l\'instant (pub Meta : talza.io/?ref=meta).</td></tr>'}</tbody></table></div>`;
}
async function sectionRadar(toutes) {
  const estRadar = (x) => x.metadata?.offre === "radar" || (RADAR_PAIEMENT && x.payment_link === RADAR_PAIEMENT);
  const rs = toutes.filter((x) => !estTest(x) && estRadar(x));
  const payees = rs.filter((x) => x.status === "complete" && x.payment_status === "paid");
  let actifs = "—";
  if (RADAR_PRIX) { try { const a = await stripe("subscriptions?status=active&limit=100&price=" + RADAR_PRIX);
    // la clé ne lit pas les clients : on écarte les abonnements nés d'une session de la maison (adresse talza.io/grapperagency.com)
    const maison = new Set(toutes.filter((x) => estTest(x) && x.subscription).map((x) => String(x.subscription)));
    actifs = String(a.data.filter((x) => !maison.has(x.id)).length) + (a.has_more ? "+" : ""); } catch { /* pas le droit de lire : on n'affiche rien */ } }
  const st = radarStats || { inscrites: 0, desinscrites: 0, abonnees: 0, par_jour: {} };
  const pj = JSON.parse(JSON.stringify(st.par_jour || {}));
  for (const [j, v] of Object.entries(vuesRadar)) { const x = (pj[j] ??= { inscriptions: 0, desinscriptions: 0, accueil: 0, complet: 0 }); x.accueil += v.accueil || 0; x.complet += v.complet || 0; }
  const clicsJ = {}, abosJ = {};
  for (const x of rs) { const j = jourMadrid(x.created); clicsJ[j] = (clicsJ[j] || 0) + 1; if (x.status === "complete" && x.payment_status === "paid") abosJ[j] = (abosJ[j] || 0) + 1; }
  const jours = [...new Set([...Object.keys(pj), ...Object.keys(clicsJ)])].filter((j) => j >= "2026-12-01").sort().reverse();
  const tot = (k) => Object.values(pj).reduce((a, v) => a + (v[k] || 0), 0);
  const ca = payees.reduce((a, x) => a + (x.amount_total || 0) / 100, 0);
  const pc = (a, b) => b ? Math.round(a * 100 / b) + " %" : "—";
  const carte = (v, t) => `<div class="carte"><b>${v}</b><span>${t}</span></div>`;
  const lignes = jours.map((j) => { const v = pj[j] || {}; return `<tr><td>${h(j)}</td><td class="n">${v.accueil || 0}</td><td class="n">${v.inscriptions || 0}</td><td class="n">${v.complet || 0}</td><td class="n">${clicsJ[j] || 0}</td><td class="n">${abosJ[j] || 0}</td><td class="n">${v.desinscriptions || 0}</td></tr>`; }).join("");
  return `<h2>Le Radar</h2><p class="s">Inscrites et abonnées : chiffres du Mac mini${radarStats ? " (mis à jour " + h(new Date(radarStats.recu).toLocaleString("fr-FR", { timeZone: ZONE, timeStyle: "short", dateStyle: "short" })) + ")" : " (pas encore reçus)"}. Paiements : Stripe, lus à l'instant.</p>
<div class="cartes">${carte(tot("accueil"), "visites de l'accueil Radar")}${carte(st.inscrites, "inscrites au gratuit")}${carte(pc(tot("inscriptions"), tot("accueil")), "des visites s'inscrivent")}${carte(st.desinscrites, "désinscrites")}
${carte(tot("complet"), "visites de la page Radar complet")}${carte(rs.length, "clics sur Débloquer (paiement ouvert)")}${carte(payees.length, "abonnements payés")}${carte(pc(payees.length, tot("complet")), "des visites de la page s'abonnent")}
${carte(actifs, "abonnements actifs chez Stripe")}${carte(ca.toFixed(2).replace(".", ",") + " €", "encaissé Radar TTC")}</div>
${(() => { const ag = st.agence; const lect = Object.values(pj).reduce((x, v) => x + (v.lecture || 0), 0) + Object.values(vuesRadar).reduce((x, v) => x + (v.lecture || 0), 0);
  return (ag && ag.total ? `<p><b>Créatrices de l'agence (complet offert) :</b> ${ag.total}. N° ${h(ag.numero)} : reçu par ${ag.recus}, ouvert par <b>${ag.lus}</b>${ag.prenoms.length ? " (" + ag.prenoms.map(h).join(", ") + ")" : ""}. Compté au clic sur le lien du mail, à partir du n° 01.</p>` : "")
    + `<p class="s">Ouvertures de la page du numéro complet (toutes lectrices) : ${lect}.</p>`; })()}
${Object.keys(st.par_source || {}).length ? `<div class="defile"><table><thead><tr><th>Source (?ref=)</th><th class="n">Visites accueil</th><th class="n">Inscriptions</th></tr></thead><tbody>${Object.entries(st.par_source).map(([k, v]) => `<tr><td>${h(k)}</td><td class="n">${v.visites}</td><td class="n">${v.inscriptions}</td></tr>`).join("")}</tbody></table></div><br>` : ""}
<div class="defile"><table><thead><tr><th>Jour</th><th class="n">Visites accueil</th><th class="n">Inscriptions</th><th class="n">Visites complet</th><th class="n">Clics</th><th class="n">Abonnements</th><th class="n">Désinscriptions</th></tr></thead><tbody>${lignes || '<tr><td colspan="7">Rien encore depuis l\'ouverture (1er décembre).</td></tr>'}</tbody></table></div>`;
}
function sectionProspection() {
  const p = prospection;
  if (!p) return '<h2>Prospection</h2><p class="s">Pas encore de chiffres : l\'outil du Mac mini les envoie toutes les 10 minutes.</p>';
  const pc = (a, b) => b ? Math.round(a * 100 / b) + " %" : "—";
  const carte = (v, t) => `<div class="carte"><b>${v}</b><span>${t}</span></div>`;
  const jours = Object.keys(p.par_jour).sort().reverse();
  const lignes = jours.map((j) => { const d = p.par_jour[j]; return `<tr><td>${h(j)}</td><td class="n">${d.mails1}</td><td class="n">${d.relances}</td><td class="n">${d.mails1 + d.relances}</td><td class="n">${d.reponses}</td><td class="n">${d.rebonds}</td></tr>`; }).join("");
  return `<h2>Prospection</h2><p class="s">Chiffres de l'outil d'envoi (mis à jour ${h(new Date(p.recu).toLocaleString("fr-FR", { timeZone: ZONE, timeStyle: "short", dateStyle: "short" }))}).</p>
<div class="cartes">${carte(p.profils_trouves, "profils trouvés")}${carte(p.mails1, "contactées (premier mail)")}${carte(pc(p.mails1, p.profils_trouves), "des profils trouvés contactés")}${carte(p.en_file, "en file, pas encore écrites")}
${carte(p.relances, "relances envoyées")}${carte(p.mails1 + p.relances, "mails envoyés au total")}${carte(p.reponses, "réponses")}${carte(pc(p.reponses, p.mails1), "taux de réponse")}
${carte(p.reponses_apres_relance, "réponses après relance")}${carte(p.rebonds, "rebonds (adresses invalides)")}${carte(pc(p.rebonds, p.mails1), "taux de rebond (à garder sous 3 %)")}${carte(p.sans_reponse, "sans réponse pour l'instant")}</div>
<div class="defile"><table><thead><tr><th>Jour</th><th class="n">Premiers mails</th><th class="n">Relances</th><th class="n">Total</th><th class="n">Réponses</th><th class="n">Rebonds</th></tr></thead><tbody>${lignes || '<tr><td colspan="6">—</td></tr>'}</tbody></table></div>`;
}
const h = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
/* Tests exclus du tableau (Gauthier, 23/11 12h46 : « la vente vient de moi ») : adresses de la maison et sessions
   ouvertes avant la mise en vente réelle (essais du 23/11 au matin). */
const INTERNES = /@(grapperagency\.com|talza\.io)$/i;
const DEBUT_REEL = Date.parse(E.DEBUT_REEL || "2026-11-23T20:50:00+01:00") / 1000;
const estTest = (x) => INTERNES.test(x.customer_details?.email || x.customer_email || "") || x.created < DEBUT_REEL || x.metadata?.interne === "1";
async function tableau(res) {
  const toutes = await sessionsDepuis(Math.floor(DEBUT_LANCEMENT / 1000));
  const radar = toutes.filter((x) => !estTest(x) && x.mode === "subscription" && x.status === "complete" && x.payment_status === "paid").length;
  const ses = toutes.filter((x) => !estTest(x) && x.mode !== "subscription");   // le tableau des audits ne mélange pas le Radar
  const nbTests = toutes.length - ses.length;
  const parJour = {};
  for (const x of ses) {
    const j = jourMadrid(x.created), d = (parJour[j] ??= { clics: 0, ventes: 0, ca: 0, abandons: 0 });
    d.clics++;
    if (x.status === "complete" && x.payment_status === "paid") { d.ventes++; d.ca += (x.amount_total || 0) / 100; }
    else if (x.status === "expired") d.abandons++;
  }
  const jours = [...new Set([...Object.keys(parJour), ...Object.keys({ ...(prospection?.visites || {}), ...visites, ...(prospection?.vues_exemple || {}), ...vuesExemple })])].sort().reverse();
  for (const j of jours) parJour[j] ??= { clics: 0, ventes: 0, ca: 0, abandons: 0 };
  const tot = jours.reduce((t, j) => ({ clics: t.clics + parJour[j].clics, ventes: t.ventes + parJour[j].ventes, ca: t.ca + parJour[j].ca }), { clics: 0, ventes: 0, ca: 0 });
  const ventes = ses.filter((x) => x.status === "complete" && x.payment_status === "paid").slice(0, 20).map((x) => {
    const tk = (x.custom_fields || []).find((f) => f.key === "tiktok")?.text?.value || "—";
    return `<tr><td>${h(new Date(x.created * 1000).toLocaleString("fr-FR", { timeZone: ZONE, dateStyle: "short", timeStyle: "short" }))}</td><td>${h(tk)}</td><td class="n">${((x.amount_total || 0) / 100).toFixed(2).replace(".", ",")} €</td></tr>`;
  }).join("") || '<tr><td colspan="3">Aucune vente pour l\'instant.</td></tr>';
  const e = await etat();
  const vis = { ...(prospection?.visites || {}) };
  for (const [j, v] of Object.entries(visites)) vis[j] = (vis[j] || 0) + v;   // pas encore repris par le Mac
  const totVis = Object.values(vis).reduce((a, b) => a + b, 0);
  const vEx = (j) => (prospection?.vues_exemple?.[j] || 0) + (vuesExemple[j] || 0);
  const totEx = [...new Set([...Object.keys(prospection?.vues_exemple || {}), ...Object.keys(vuesExemple)])].reduce((a, j) => a + vEx(j), 0);
  const eur = (v) => v.toFixed(2).replace(".", ",") + " €";
  const lignes = jours.map((j) => { const d = parJour[j]; return `<tr><td>${h(j)}</td><td class="n">${(prospection?.visites?.[j] || 0) + (visites[j] || 0)}</td><td class="n">${vEx(j)}</td><td class="n">${d.clics}</td><td class="n">${d.ventes}</td><td class="n">${d.clics ? Math.round(d.ventes * 100 / d.clics) : 0} %</td><td class="n">${d.abandons}</td><td class="n">${eur(d.ca)}</td></tr>`; }).join("") || '<tr><td colspan="8">Aucun clic pour l\'instant.</td></tr>';
  const page = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>talza · tableau de bord</title>
<style>:root{color-scheme:light dark}body{margin:0;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;background:#f6f4fb;color:#1c1340}@media(prefers-color-scheme:dark){body{background:#14121f;color:#ecebf3}.carte,table{background:#1d1a2c!important}td,th{border-color:#34304a!important}}
main{max-width:860px;margin:0 auto;padding:20px 16px}h1{font-size:1.3rem;margin:0 0 4px}p.s{margin:0 0 18px;opacity:.7;font-size:.9rem}.cartes{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:20px}.carte{background:#fff;border-radius:10px;padding:12px 14px}.carte b{display:block;font-size:1.6rem}.carte span{font-size:.85rem;opacity:.75}
h2{font-size:1rem;margin:22px 0 8px}.defile{overflow-x:auto}table{width:100%;border-collapse:collapse;background:#fff;border-radius:10px;overflow:hidden;font-size:.92rem}th,td{padding:8px 10px;border-bottom:1px solid #e6e1f3;text-align:left;white-space:nowrap}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}</style></head><body><main>
<h1>talza · tableau de bord</h1><p class="s">Données Stripe, lues à l'instant${nbTests ? ` (${nbTests} essai${nbTests > 1 ? "s" : ""} de la maison exclu${nbTests > 1 ? "s" : ""} : adresses grapperagency.com ou talza.io, et essais d'avant la mise en vente)` : ""}. Un « clic » = une page de paiement ouverte depuis « Commander mon rapport ». Les visites du site sont dans Cloudflare Web Analytics.</p>
${await sectionRadar(toutes)}
<h2>Audit UGC</h2><div class="cartes"><div class="carte"><b>${totVis}</b><span>visites de la page Audit (accueil jusqu'au 1er décembre)</span></div><div class="carte"><b>${totEx}</b><span>vues de l'exemple (lien des mails)</span></div><div class="carte"><b>${totVis ? Math.round(tot.clics * 100 / totVis) : 0} %</b><span>des visites cliquent sur Commander</span></div><div class="carte"><b>${tot.clics}</b><span>clics sur Commander</span></div><div class="carte"><b>${tot.ventes}</b><span>ventes</span></div><div class="carte"><b>${tot.clics ? Math.round(tot.ventes * 100 / tot.clics) : 0} %</b><span>des clics finissent en vente</span></div><div class="carte"><b>${eur(tot.ca)}</b><span>encaissé TTC</span></div><div class="carte"><b>${e.restants}</b><span>rapports encore disponibles aujourd'hui</span></div><div class="carte"><b>${e.lancement ? e.places_lancement : "—"}</b><span>places au prix de lancement</span></div></div>
<h2>Par jour</h2><div class="defile"><table><thead><tr><th>Jour</th><th class="n">Visites</th><th class="n">Vues exemple</th><th class="n">Clics</th><th class="n">Ventes</th><th class="n">Taux</th><th class="n">Abandons</th><th class="n">Encaissé</th></tr></thead><tbody>${lignes}</tbody></table></div>
${sectionSources(ses)}
${sectionProspection()}
<h2>Dernières ventes</h2><div class="defile"><table><thead><tr><th>Date</th><th>TikTok</th><th class="n">Montant</th></tr></thead><tbody>${ventes}</tbody></table></div>
</main></body></html>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" });
  res.end(page);
}
async function etat() {
  if (cache.v && Date.now() - cache.t < 20000) return cache.v;   // 20 s : le site interroge à chaque visite
  const lancement = Date.now() <= FIN_LANCEMENT;
  const aujourdhui = await payes(minuitMadrid());
  const lancementPris = lancement ? await payes(Math.floor(DEBUT_LANCEMENT / 1000), s => s.amount_total === 1900) : 0;
  const placesLancement = lancement ? Math.max(0, PLACES_LANCEMENT - lancementPris) : 0;
  let restants = Math.max(0, PAR_JOUR - aujourdhui);
  if (lancement) restants = Math.min(restants, placesLancement);
  if (!lancement && !E.PRIX_NORMAL) restants = 0;
  const v = { restants, limite: PAR_JOUR, lancement, places_lancement: placesLancement, prix: lancement ? 19 : 49 };
  cache = { t: Date.now(), v };
  return v;
}

async function commander(res, ref = "", moi = false) {
  cache.t = 0;                                   // recompter au moment de la commande, pas sur le cache
  const e = await etat();
  if (e.restants <= 0) return rediriger(res, SITE + PAGE_AUDIT + "#complet");
  const prix = e.lancement ? E.PRIX_LANCEMENT : E.PRIX_NORMAL;
  const s = await stripe("checkout/sessions", {
    mode: "payment",
    "line_items[0][price]": prix,
    "line_items[0][quantity]": "1",
    "automatic_tax[enabled]": "true",
    "tax_id_collection[enabled]": "true",
    "invoice_creation[enabled]": "true",
    "custom_fields[0][key]": "tiktok",
    "custom_fields[0][label][type]": "custom",
    "custom_fields[0][label][custom]": "Ton @ TikTok ou lien du profil (compte public)",
    "custom_fields[0][type]": "text",
    "custom_fields[1][key]": "nom",
    "custom_fields[1][label][type]": "custom",
    "custom_fields[1][label][custom]": "Ton prénom et ton nom (pour la facture)",
    "custom_fields[1][type]": "text",
    "custom_text[submit][message]": "Ton rapport TikTok arrive sous 48 h à l'adresse mail que tu donnes ici. Ton compte doit être public.",
    // Rétractation (Gauthier, 23/11 10h07) : sans cette case, une cliente peut demander le remboursement après livraison.
    "consent_collection[terms_of_service]": "required",
    "custom_text[terms_of_service_acceptance][message]": "J'accepte les [conditions de vente](" + SITE + "/conditions/). Je demande que la prestation commence tout de suite et je renonce à mon droit de rétractation une fois le rapport entièrement livré.",
    "metadata[offre]": e.lancement ? "audit-lancement" : "audit",
    ...(ref ? { "metadata[ref]": ref } : {}),
    ...(moi ? { "metadata[interne]": "1" } : {}),
    success_url: SITE + "/merci/?commande={CHECKOUT_SESSION_ID}",
    cancel_url: SITE + PAGE_AUDIT,
  });
  return rediriger(res, s.url);
}

function rediriger(res, url) { res.writeHead(303, { Location: url, "Cache-Control": "no-store" }); res.end(); }

http.createServer(async (req, res) => {
  const chemin = new URL(req.url, "http://x").pathname;
  try {
    if (chemin === "/dispo") {
      if (req.headers.origin === SITE && !estMoi(req)) { const j = jourMadrid(Date.now() / 1000); visites[j] = (visites[j] || 0) + 1; const ref = refDe(req); if (ref) (visitesRef[j] ??= {})[ref] = (visitesRef[j][ref] || 0) + 1; }
      const e = await etat();
      res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": SITE, "Cache-Control": "no-store" });
      return res.end(JSON.stringify(e));
    }
    if (chemin === "/vue" && req.headers.origin === AUDIT) {   // la page du numéro complet : un compte par jour, sans rien d'autre
      const pv = String(new URL(req.url, "http://x").searchParams.get("p") || "");
      if (pv === "lecture" && !estMoi(req)) { const j = jourMadrid(Date.now() / 1000); (vuesRadar[j] ??= {}).lecture = (vuesRadar[j].lecture || 0) + 1; }
      res.writeHead(204, { "Access-Control-Allow-Origin": AUDIT, "Cache-Control": "no-store" });
      return res.end();
    }
    if (chemin === "/lu") {   // lien du mail d'une créatrice de l'agence : noter, puis ouvrir le numéro. Signature fausse → l'accueil, sans dire pourquoi.
      const q = new URL(req.url, "http://x").searchParams;
      const i = String(q.get("i") || ""), n = String(q.get("n") || ""), t = String(q.get("t") || "beaute");
      const ok = /^[a-f0-9]{32}$/.test(i) && /^\d{2,3}$/.test(n) && signatureOk(i, q.get("s") || "");
      const cible = ok && RADAR_THEMES.has(t) ? radarEnCours[t] || "" : "";
      if (ok && Object.keys(lusRadar).length < 5000) lusRadar[i + ":" + n] ??= new Date().toISOString();
      return rediriger(res, cible && ADRESSE_COMPLET.test(cible) ? cible : SITE + "/");
    }
    if (chemin === "/vue") {
      const pv = String(new URL(req.url, "http://x").searchParams.get("p") || "");
      if (req.headers.origin === SITE && !estMoi(req)) { const j = jourMadrid(Date.now() / 1000);
        if (PAGES_RADAR.has(pv)) { (vuesRadar[j] ??= {})[pv] = (vuesRadar[j][pv] || 0) + 1;
          const rf = refDe(req); if (rf && pv === "accueil") { const k = "ref:" + rf; vuesRadar[j][k] = (vuesRadar[j][k] || 0) + 1; } }
        else vuesExemple[j] = (vuesExemple[j] || 0) + 1; }
      res.writeHead(204, { "Access-Control-Allow-Origin": SITE, "Cache-Control": "no-store" });
      return res.end();
    }
    if (chemin === "/commander") return await commander(res, refDe(req), estMoi(req));
    if (chemin === "/commande") {
      const id = new URL(req.url, "http://x").searchParams.get("id") || "";
      if (!/^cs_(live|test)_[A-Za-z0-9]+$/.test(id)) { res.writeHead(404, { "Access-Control-Allow-Origin": SITE }); return res.end(); }
      const c = await stripe("checkout/sessions/" + id);
      const champ = (c.custom_fields || []).find(f => f.key === "tiktok");
      const tiktok = c.payment_status === "paid" && champ && champ.text ? champ.text.value : "";
      res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": SITE, "Cache-Control": "no-store" });
      // L'adresse de la commande, rendue à la seule page qui détient l'identifiant de session (Gauthier, 23/11 12h33 :
      // « précise mon mail ») : la cliente vérifie l'adresse où partira son rapport, comme sur le reçu Stripe.
      const email = c.payment_status === "paid" ? (c.customer_details?.email || "") : "";
      return res.end(JSON.stringify({ tiktok, email }));
    }
    if (chemin === "/sante") { res.writeHead(200); return res.end("ok"); }
    if (chemin === "/prospection" && req.method === "POST") return await recevoirProspection(req, res);
    if (chemin === "/avis" && req.method === "POST") return await recevoirAvis(req, res);
    if (chemin === "/inscription" && req.method === "POST") return await radarInscription(req, res);
    if (chemin === "/radar/geste" && req.method === "POST") return await radarGeste(req, res);
    if (chemin === "/radar/releve" && req.method === "POST") return await radarReleve(req, res);
    if (chemin === "/radar/bienvenue") return await radarBienvenue(req, res);
    if (chemin === "/radar/abonner") return await radarAbonner(res, estMoi(req), new URL(req.url, "http://x").searchParams.get("m") || "");
    if (chemin === "/radar/abonnements" && req.method === "POST") return await radarAbonnements(req, res);
    if (chemin === "/tableau") {
      if (!E.TABLEAU_MDP) { res.writeHead(404); return res.end(); }
      if (!autorise(req)) { res.writeHead(401, { "WWW-Authenticate": 'Basic realm="talza", charset="UTF-8"', "Cache-Control": "no-store" }); return res.end("Mot de passe requis."); }
      return await tableau(res);
    }
    res.writeHead(404); res.end();
  } catch (err) {
    // Un refus ne renseigne pas : rien de Stripe ne part vers le navigateur ; le détail reste dans le journal Render.
    console.error(new Date().toISOString(), chemin, err.message);
    if (chemin === "/commander") return rediriger(res, SITE + PAGE_AUDIT + "#indisponible");
    if (chemin === "/radar/abonner") return rediriger(res, "https://buy.stripe.com/dRm8wQ5wx05QcS64pi1Fe02");   // service en panne : le lien Stripe direct
    if (chemin === "/radar/bienvenue") return pageRadar(res, 503, "Le Radar", "<h1>Un instant.</h1><p>Nous n'arrivons pas à vérifier ton paiement pour le moment. Recharge cette page dans une minute : ton numéro t'arrive aussi par mail.</p>");
    res.writeHead(503, { "Access-Control-Allow-Origin": SITE }); res.end();
  }
}).listen(+(E.PORT || 3000), () => console.log("talza-commande prêt"));

