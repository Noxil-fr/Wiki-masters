// ==UserScript==
// @name         Wiki-Masters : prix de la collection
// @namespace    wiki-master-boosters
// @version      2.12
// @description  Ajoute un bouton "💰 Prix" qui liste les cartes de la collection triées par prix de vente moyen.
// @match        https://www.wiki-masters.com/*
// @match        https://wiki-masters.com/*
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  // --- Réglages ---
  const PARALLEL = 1;                    // demandes de prix simultanées (le site met ~3 s par prix)
  const DELAY_MS = 2000;                 // pause entre deux demandes (charge modérée sur le site)
  const PAGE_DELAY_MS = 1000;            // pause entre deux pages de la collection
  // Commune, Peu commune, Rare, Super rare, Ultra rare, Légendaire.
  const RARITY_ORDER = ['C', 'PC', 'R', 'SR', 'UR', 'L']; // de la moins rare à la plus rare ; une rareté inconnue passe en premier
  const MAX_PAGES = 5000;                // sécurité pour la pagination : le scan s'arrête normalement à la première page vide
  const QUICK_MAX_PAGES = 20;            // scan rapide : au-delà, mieux vaut un scan complet
  const CACHE_KEY = 'wm-prix-cache';
  const ROWS_KEY = 'wm-prix-collection'; // dernier tableau affiché, montré tout de suite au clic suivant
  const HIDDEN_KEY = 'wm-prix-masquees'; // exemplaires retirés à la main (ids d'exemplaire, pas de carte)
  const SEEN_KEY = 'wm-prix-vues';       // cartes présentes au dernier scan complet, pour repérer les nouvelles
  const ON_SALE_KEY = 'wm-prix-en-vente-v2'; // quantités sorties de la collection (mises en vente), gardées jusqu'au ✕
  try { localStorage.removeItem('wm-prix-en-vente'); } catch {} // ancien format par exemplaire, faussé
  const NULL_RETRY_MS = 24 * 3600 * 1000;   // délai avant de redemander un prix resté vide
  const PRICE_MAX_AGE_MS = 7 * 24 * 3600 * 1000; // un prix plus vieux est redemandé (les prix bougent chaque semaine)
  // Prix vides enregistrés quand le format de réponse du site a changé (plus de "summary") :
  // ils étaient faux, on les efface une fois pour qu'ils soient redemandés.
  try {
    if (!localStorage.getItem('wm-prix-purge-vides-v25')) {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY)) ?? {};
      for (const k of Object.keys(c)) if (c[k]?.price == null) delete c[k];
      localStorage.setItem(CACHE_KEY, JSON.stringify(c));
      localStorage.setItem('wm-prix-purge-vides-v25', '1');
    }
  } catch {}
  const ITEMS_KEY = 'wm-prix-exemplaires';  // tous les exemplaires connus : base du scan rapide
  const FULL_KEY = 'wm-prix-scan-complet';  // scan complet interrompu : { page, items } pour le reprendre
  const OUT_KEY = 'wm-prix-sorties';       // annonces passées depuis le dernier scan complet : { idAnnonce: "idCarte|brillante" }
  const REF_KEY = 'wm-prix-annonces-ref';  // annonces connues au dernier scan complet (déjà absentes de la base)

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('%c[Prix]', 'color:#16a34a;font-weight:bold', ...a);

  // --- Cache des prix (localStorage, propre à ce navigateur) ---
  // Un prix est redemandé au bout de PRICE_MAX_AGE_MS (voir run).
  function loadCache() {
    try { return JSON.parse(localStorage.getItem(CACHE_KEY)) ?? {}; } catch { return {}; }
  }
  function saveCache(cache) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch {}
  }
  function loadHidden() {
    try { return new Set(JSON.parse(localStorage.getItem(HIDDEN_KEY)) ?? []); } catch { return new Set(); }
  }
  function saveHidden(set) {
    try { localStorage.setItem(HIDDEN_KEY, JSON.stringify([...set])); } catch {}
  }
  // null = aucun scan complet encore fait (on ne marque alors rien comme nouveau).
  function loadSeen() {
    try { const a = JSON.parse(localStorage.getItem(SEEN_KEY)); return a ? new Set(a) : null; } catch { return null; }
  }
  function saveSeen(set) {
    try { localStorage.setItem(SEEN_KEY, JSON.stringify([...set])); } catch {}
  }
  // { "idCarte|brillante": { id, title, url, rarity, shiny, count } }
  function loadOnSale() {
    try { return JSON.parse(localStorage.getItem(ON_SALE_KEY)) ?? {}; } catch { return {}; }
  }
  function saveOnSale(map) {
    try { localStorage.setItem(ON_SALE_KEY, JSON.stringify(map)); } catch {}
  }
  function loadJson(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
  }
  function saveJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (err) { log('Enregistrement impossible', key, err.message); }
  }
  // Exemplaires stockés en abrégé ({ idExemplaire: {c, s, n, r, t, u} }) pour tenir dans le localStorage.
  const pack = (it) => ({ c: it.card_id, s: it.is_shiny, n: it.count ?? 1, r: it.card.rarity, t: it.card.wikipedia_title, u: it.card.wikipedia_url });
  const unpack = (id, p) => ({ id, card_id: p.c, is_shiny: p.s, count: p.n, card: { rarity: p.r, wikipedia_title: p.t, wikipedia_url: p.u } });

  // --- Fichiers sur le PC : téléchargement (export) et lecture d'un fichier choisi (import) ---
  function download(name, content, type) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    el('a', { href: url, download: name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const today = () => new Date().toISOString().slice(0, 10);

  // CSV pour Excel en français : séparateur ";", virgule décimale, BOM pour les accents.
  function exportCsv() {
    if (!lastRows) return alert('Lance d’abord un scan avec "💰 Prix".');
    const num = (n) => (n == null ? '' : String(n).replace('.', ','));
    const cell = (s) => `"${String(s).replace(/"/g, '""')}"`;
    const lines = [['Carte', 'Rareté', 'Brillante', 'En vente', 'Qté', 'Prix semaine', 'Prix mois', 'Total', 'Lien'].join(';')];
    for (const r of sortRows(lastRows)) {
      lines.push([cell(r.title), r.rarity, r.shiny ? 'oui' : '', r.onSale ? 'oui' : '', r.count, num(r.price), num(r.month),
        num(r.price != null ? r.price * r.count : null), cell(r.url)].join(';'));
    }
    download(`wiki-masters-prix_${today()}.csv`, '﻿' + lines.join('\r\n'), 'text/csv;charset=utf-8');
  }

  async function getJson(url) {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} sur ${url}`);
    return res.json();
  }

  // --- Collection, de l'exemplaire le plus récent au plus ancien ---
  // sort=added donne un ordre stable : un scan interrompu peut reprendre à sa page (les ajouts
  // entre-temps décalent les pages vers la fin, on relit au pire quelques exemplaires).
  // Lit à partir de startPage jusqu'à une page vide (done), ou jusqu'à ce que stopAfter(page) le dise.
  // Si le site refuse une page (403/429), on s'arrête là : blockedBy et page le signalent.
  async function fetchCollection({ onProgress, stale, startPage = 0, maxPages = MAX_PAGES, stopAfter = () => false, items = {} }) {
    let firstIdPrev = null;
    let page = startPage;
    for (; page < startPage + maxPages && !stale(); page++) {
      let data;
      try {
        data = await getJson(`/api/my-collection?sort=added&page=${page}&stats=0`);
      } catch (err) {
        if (/^(403|429)/.test(err.message)) return { items, done: false, blockedBy: err.message.slice(0, 3), page };
        throw err;
      }
      const list = data.collection ?? [];
      if (!list.length || list[0].id === firstIdPrev) return { items, done: true, page }; // fin, ou page ignorée par l'API
      firstIdPrev = list[0].id;
      const stop = stopAfter(list);
      for (const it of list) items[it.id] = pack(it);
      onProgress(`Collection : ${Object.keys(items).length} exemplaires lus (page ${page + 1})…`);
      if (stop) return { items, done: true, page: page + 1 };
      await sleep(PAGE_DELAY_MS);
    }
    return { items, done: false, blockedBy: null, page };
  }

  // Historique des prix d'une carte, calculé par le site : { by_rarity: { UR: { weekly: [...], monthly: [...] } } },
  // chaque entrée valant { start, avg, min, max, count }. La dernière semaine est le prix affiché par le site.
  // Mettre null pour revenir aux 5 dernières ventes (/sales) si le site change cette adresse.
  const HISTORY_URL = (id) => `/api/marketplace/cards/${id}/price-history`;

  // Ventes d'une carte résumées par rareté :
  // { UR: { average (= prix semaine), 'ventes sem.', mois, 'ventes mois' } }.
  async function fetchSales(cardId) {
    if (HISTORY_URL) {
      const data = await getJson(HISTORY_URL(cardId));
      return Object.fromEntries(Object.entries(data.by_rarity ?? {}).map(([r, h]) => {
        const w = h.weekly?.at(-1), m = h.monthly?.at(-1);
        return [r, { average: w?.avg ?? null, 'ventes sem.': w?.count ?? 0, mois: m?.avg ?? null, 'ventes mois': m?.count ?? 0 }];
      }));
    }
    // Secours : moyenne des dernières ventes renvoyées par le site (recent : final_price + rarity).
    const data = await getJson(`/api/marketplace/cards/${cardId}/sales?scope=summary`);
    const byRarity = {};
    for (const s of data.recent ?? []) {
      if (s.final_price == null || !s.rarity) continue;
      (byRarity[s.rarity] ??= []).push(s.final_price);
    }
    return Object.fromEntries(Object.entries(byRarity).map(([r, p]) => {
      const avg = Math.round(p.reduce((a, b) => a + b, 0) / p.length);
      return [r, { average: avg, ventes: p.length, mois: null }];
    }));
  }

  // Un prix enregistré avant l'historique (moyenne des 5 dernières ventes, sans prix du mois)
  // n'est pas affiché : on attend le vrai prix semaine / mois.
  const freshPrice = (c) => (c && (!HISTORY_URL || 'month' in c) ? c : null);

  // Prix de la semaine et du mois pour la rareté de la carte (null si aucune vente connue).
  async function fetchPrice(cardId, rarity) {
    const s = (await fetchSales(cardId))[rarity];
    return { price: s?.average ?? null, month: s?.mois ?? null };
  }

  // --- Interface ---
  const css = `
    #wm-prix-btn { position: fixed; right: 16px; bottom: 90px; z-index: 99999; padding: 10px 14px;
      border-radius: 999px; border: 1px solid #2f3a2f; background: #16a34a; color: #fff;
      font: 600 14px system-ui, sans-serif; cursor: pointer; box-shadow: 0 4px 14px rgba(0,0,0,.4); }
    #wm-prix-panel { position: fixed; inset: 5vh 50% auto auto; transform: translateX(50%); z-index: 99999;
      width: min(760px, calc(100vw - 32px)); max-height: 85vh; display: flex; flex-direction: column;
      background: #111311; color: #e5e7e5; border: 1px solid #2f3a2f; border-radius: 12px;
      font: 14px system-ui, sans-serif; box-shadow: 0 10px 40px rgba(0,0,0,.6); }
    #wm-prix-panel header { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 12px 16px; border-bottom: 1px solid #2f3a2f; }
    #wm-prix-panel header strong { flex: 1; font-size: 16px; }
    #wm-prix-panel header button { background: #1f261f; color: #e5e7e5; border: 1px solid #2f3a2f;
      border-radius: 8px; padding: 6px 10px; cursor: pointer; font: inherit; }
    #wm-prix-status { padding: 8px 16px; color: #9ca39c; font-size: 13px; }
    #wm-prix-panel .wrap { overflow: auto; }
    #wm-prix-panel table { width: 100%; border-collapse: collapse; }
    #wm-prix-panel th, #wm-prix-panel td { padding: 6px 10px; text-align: left; border-bottom: 1px solid #1f261f; }
    #wm-prix-panel th { position: sticky; top: 0; background: #111311; color: #9ca39c; font-weight: 600; }
    #wm-prix-panel td.num, #wm-prix-panel th.num { text-align: right; font-variant-numeric: tabular-nums; }
    #wm-prix-panel a { color: #4ade80; text-decoration: none; }
    #wm-prix-panel a:hover { text-decoration: underline; }
    #wm-prix-panel .del { background: none; border: none; color: #6b746b; cursor: pointer; font-size: 15px; padding: 0 4px; }
    #wm-prix-panel .del:hover { color: #f87171; }
    #wm-prix-panel tr.new td { background: #14301c; }
    #wm-prix-panel tr.on-sale td { color: #c9a227; }
    #wm-prix-panel .sale { margin-left: 8px; padding: 1px 6px; border-radius: 6px; font-size: 12px;
      background: #3a2f0b; color: #fcd34d; white-space: nowrap; }
    #wm-prix-panel header button.on { background: #16a34a; border-color: #16a34a; color: #fff; }
    #wm-prix-modal { position: fixed; inset: 0; z-index: 100000; display: grid; place-items: center;
      background: rgba(0,0,0,.6); font: 14px system-ui, sans-serif; }
    #wm-prix-modal > div { width: min(400px, calc(100vw - 32px)); padding: 20px; border-radius: 12px;
      background: #111311; color: #e5e7e5; border: 1px solid #2f3a2f; box-shadow: 0 10px 40px rgba(0,0,0,.6); }
    #wm-prix-modal p { margin: 0 0 16px; line-height: 1.4; white-space: pre-line; }
    #wm-prix-modal .actions { display: flex; justify-content: flex-end; gap: 8px; }
    #wm-prix-modal button { border-radius: 8px; padding: 8px 14px; cursor: pointer; font: inherit;
      border: 1px solid #2f3a2f; background: #1f261f; color: #e5e7e5; }
    #wm-prix-modal button.danger { background: #b91c1c; border-color: #b91c1c; color: #fff; }
  `;

  function el(tag, props = {}, children = []) {
    const e = Object.assign(document.createElement(tag), props);
    for (const c of children) e.append(c);
    return e;
  }

  // runId change à chaque scan ou à chaque "Vider" : un scan dont l'id n'est plus le bon
  // s'arrête et ne touche plus au tableau.
  let panel, statusEl, tbody, newBtn, lastRows = null, running = false, onlyNew = false, runId = 0;

  // Modale de confirmation. Résout true si l'utilisateur confirme ; Échap ou clic à côté = annuler.
  function confirmModal(message, okLabel) {
    return new Promise((resolve) => {
      const close = (ok) => { modal.remove(); document.removeEventListener('keydown', onKey); resolve(ok); };
      const onKey = (e) => { if (e.key === 'Escape') close(false); };
      const ok = el('button', { className: 'danger', textContent: okLabel, onclick: () => close(true) });
      const modal = el('div', { id: 'wm-prix-modal', onclick: (e) => { if (e.target === modal) close(false); } }, [
        el('div', {}, [
          el('p', { textContent: message }),
          el('div', { className: 'actions' }, [el('button', { textContent: 'Annuler', onclick: () => close(false) }), ok]),
        ]),
      ]);
      document.addEventListener('keydown', onKey);
      document.body.append(modal);
      ok.focus();
    });
  }

  async function removeRow(r) {
    const ok = await confirmModal(r.onSale
      ? `« ${r.title} » est en vente.\nLa retirer du tableau parce qu'elle est vendue ?`
      : `Retirer « ${r.title} » du tableau ?\nElle ne réapparaîtra pas, sauf si tu obtiens un nouvel exemplaire.`, 'Retirer');
    if (!ok) return;
    if (r.onSale && !r.itemIds?.length) { // ancienne détection, sans annonce connue
      const onSale = loadOnSale();
      delete onSale[`${r.id}|${r.shiny}`];
      saveOnSale(onSale);
    } else {
      const hidden = loadHidden();
      for (const id of r.itemIds ?? []) hidden.add(id);
      saveHidden(hidden);
    }
    const i = lastRows.indexOf(r);
    if (i !== -1) lastRows.splice(i, 1); // même tableau que celui du scan en cours : la ligne ne revient pas
    render(lastRows);
  }

  // Repart de zéro (ex. changement de compte) : tableau, base des exemplaires, scan complet en cours,
  // annonces, cartes retirées et référence des "nouvelles". Seule la mémoire des prix est gardée :
  // un prix dépend de la carte, pas du compte, et c'est lui qui coûte du temps à reconstruire.
  async function clearList() {
    const ok = await confirmModal('Tout vider ?\nLa collection mémorisée (cartes, cartes en vente, cartes retirées) est oubliée : le prochain "💰 Prix" relira toute la collection du compte connecté.\nLes prix déjà connus sont gardés.'
      + (running ? '\nLe scan en cours sera arrêté.' : ''), 'Vider');
    if (!ok) return;
    runId++;          // arrête le scan en cours, s'il y en a un
    running = false;
    for (const k of [ROWS_KEY, ON_SALE_KEY, HIDDEN_KEY, SEEN_KEY, ITEMS_KEY, FULL_KEY, OUT_KEY, REF_KEY]) {
      try { localStorage.removeItem(k); } catch {}
    }
    onlyNew = false;
    render([]);
    statusEl.textContent = 'Tout est vidé. Clique sur "💰 Prix" pour lire toute la collection du compte connecté.';
  }

  // Arrête le scan en cours : les prix déjà obtenus sont gardés, le prochain "💰 Prix" reprend.
  function stopRun() {
    if (!running) return;
    runId++;
    running = false;
    statusEl.textContent = 'Scan arrêté. Les prix obtenus sont gardés ; clique sur "💰 Prix" pour reprendre.';
  }

  function buildPanel() {
    statusEl = el('div', { id: 'wm-prix-status' });
    tbody = el('tbody');
    const head = el('tr', {}, ['#', 'Carte', 'Rareté', 'Qté', 'Prix semaine', 'Prix mois', 'Total', ''].map((h, i) =>
      el('th', { textContent: h, className: i >= 3 && i <= 6 ? 'num' : '' })));
    // Relance un scan rapide et n'affiche que les cartes absentes du scan précédent.
    // Re-cliquer pendant que le filtre est actif ré-affiche tout.
    newBtn = el('button', {
      title: 'Rescanner les cartes récentes et ne montrer que celles obtenues depuis le scan précédent',
      onclick: () => {
        onlyNew = !onlyNew;
        if (onlyNew) run();
        else if (lastRows) render(lastRows);
      },
    });
    panel = el('div', { id: 'wm-prix-panel' }, [
      el('header', {}, [
        el('strong', { textContent: '💰 Prix de ma collection' }),
        newBtn,
        el('button', { textContent: '⬇ CSV', title: 'Télécharger le tableau pour Excel', onclick: exportCsv }),
        el('button', {
          textContent: '⟳ Scan complet',
          title: 'Relire toute la collection (détecte les cartes mises en vente). Reprend là où il s’était arrêté.',
          onclick: () => run(true),
        }),
        el('button', { textContent: '⏹ Arrêter', title: 'Arrêter le scan en cours (les prix obtenus sont gardés)', onclick: stopRun }),
        el('button', { textContent: '🗑 Vider', title: 'Vider la liste (les prix connus sont gardés)', onclick: clearList }),
        el('button', { textContent: '✕', title: 'Fermer (arrête le scan en cours)', onclick: () => { stopRun(); panel.remove(); } }),
      ]),
      statusEl,
      el('div', { className: 'wrap' }, [el('table', {}, [el('thead', {}, [head]), tbody])]),
    ]);
    document.body.append(panel);
  }

  const sortRows = (rows) => [...rows].sort((a, b) => (b.price ?? -1) - (a.price ?? -1));

  function render(rows) {
    lastRows = rows;
    try { localStorage.setItem(ROWS_KEY, JSON.stringify(rows)); } catch {}
    const nNew = rows.filter((r) => r.isNew).length;
    newBtn.textContent = onlyNew ? `🆕 Nouvelles (${nNew}) — tout afficher` : `🆕 Nouvelles${nNew ? ` (${nNew})` : ''}`;
    newBtn.classList.toggle('on', onlyNew);
    const shown = onlyNew ? rows.filter((r) => r.isNew) : rows;
    tbody.replaceChildren(...sortRows(shown).map((r, i) => el('tr', { className: r.onSale ? 'on-sale' : r.isNew ? 'new' : '' }, [
      el('td', { textContent: i + 1 }),
      el('td', {}, [el('a', { href: r.url, target: '_blank', rel: 'noopener', textContent: r.title + (r.shiny ? ' ✨' : '') + (r.isNew ? ' 🆕' : '') }),
        r.onSale ? el('span', { className: 'sale', textContent: '📤 en vente' }) : '']),
      el('td', { textContent: r.rarity }),
      el('td', { className: 'num', textContent: r.count }),
      el('td', { className: 'num', textContent: r.price ?? (r.pending ? '…' : '—') }),
      el('td', { className: 'num', textContent: r.month ?? (r.pending ? '…' : '—') }),
      el('td', { className: 'num', textContent: r.price != null ? r.price * r.count : '' }),
      el('td', {}, [el('button', { className: 'del', textContent: '✕', title: 'Retirer (carte vendue)', onclick: () => removeRow(r) })]),
    ])));
    if (!shown.length) {
      const msg = onlyNew ? 'Aucune nouvelle carte. Re-clique sur le bouton 🆕 pour tout afficher.' : 'Aucune carte.';
      tbody.append(el('tr', {}, [el('td', { colSpan: 8, textContent: msg, style: 'color:#9ca39c;padding:16px' })]));
    }
  }

  // --- Mes annonces sur le marché : les cartes sorties de la collection ---
  // Une carte mise en vente (puis vendue) quitte la collection, mais le scan rapide ne lit que les
  // nouveautés et ne peut pas le voir. On lit donc d'abord mes annonces (1 à quelques requêtes).
  // null si elles n'ont pas pu être lues : on se rabat alors sur l'ancienne détection.
  const ACTIVE_RE = /^(active|open|live|running|ongoing|pending|scheduled)$/i;
  const skey = (cardId, shiny) => `${cardId}|${!!shiny}`;
  async function fetchMyListings() {
    const found = [];
    try {
      for (let page = 1; page <= 5; page++) {
        const data = await getJson(`/api/marketplace?page=${page}&limit=50&sort=recent&mine=1`);
        const list = data.auctions ?? [];
        if (page === 1) log('Mes annonces (exemple de réponse) :', list[0]);
        for (const a of list) {
          const cardId = a.card_id ?? a.card?.id;
          if (a.id == null || cardId == null) continue;
          const ended = a.final_price != null || (a.status != null && !ACTIVE_RE.test(a.status));
          const sold = a.final_price != null || (ended && a.winner_id != null);
          found.push({ id: String(a.id), cardId, shiny: a.is_shiny, skey: skey(cardId, a.is_shiny), active: !ended, sold,
            title: a.card?.wikipedia_title ?? `Carte ${cardId}`, url: a.card?.wikipedia_url, rarity: a.snapshot_rarity ?? a.card?.rarity });
        }
        if (list.length < 50) break;
        await sleep(PAGE_DELAY_MS);
      }
      return found;
    } catch (err) {
      log('Annonces illisibles', err.message);
      return null;
    }
  }

  // Une ligne par carte (les doublons sont regroupés dans "count"), sans les exemplaires retirés
  // à la main ni ceux sortis de la collection depuis le dernier scan complet (out).
  function buildRows(items, hidden, out) {
    const minus = {};
    for (const k of Object.values(out)) minus[k] = (minus[k] ?? 0) + 1;
    const byCard = new Map();
    for (const it of items) {
      if (hidden.has(it.id)) continue;
      const k = skey(it.card_id, it.is_shiny);
      let n = it.count ?? 1;
      const m = Math.min(minus[k] ?? 0, n);
      if (m) { minus[k] -= m; n -= m; }
      if (!n) continue;
      const key = `${it.card_id}|${it.is_shiny}`;
      const row = byCard.get(key);
      if (row) { row.count += n; row.itemIds.push(it.id); continue; }
      byCard.set(key, {
        id: it.card_id, title: it.card.wikipedia_title, url: it.card.wikipedia_url, itemIds: [it.id],
        rarity: it.card.rarity, shiny: it.is_shiny, count: n, price: null, pending: true,
      });
    }
    return byCard;
  }

  // Lignes "📤 en vente" : mes annonces en cours (une vendue disparaît d'elle-même).
  function listingRows(listings, hidden) {
    const byCard = new Map();
    for (const l of listings) {
      const itemId = `a:${l.id}`;
      if (!l.active || hidden.has(itemId)) continue;
      const r = byCard.get(l.skey);
      if (r) { r.count++; r.itemIds.push(itemId); continue; }
      byCard.set(l.skey, { id: l.cardId, title: l.title, url: l.url, rarity: l.rarity, shiny: l.shiny, count: 1,
        itemIds: [itemId], price: null, pending: false, onSale: true, isNew: false });
    }
    return [...byCard.values()];
  }

  // 1. Tri : mes annonces retirent les cartes en vente ou vendues, AVANT tout affichage et tout prix.
  // 2. Scan rapide (par défaut) : lit les exemplaires les plus récents jusqu'à une page déjà connue.
  //    Scan complet (full) : relit tout, en reprenant là où un refus du site l'a arrêté.
  // 3. Prix des cartes qui n'en ont pas encore ou dont le prix a plus de 7 jours.
  async function run(full = false) {
    if (running) return;
    running = true;
    const myId = ++runId;
    const stale = () => myId !== runId;
    if (!panel?.isConnected) buildPanel();
    const status = (t) => { if (!stale()) statusEl.textContent = t; };

    let prevRows = [];
    try { prevRows = JSON.parse(localStorage.getItem(ROWS_KEY)) ?? []; } catch {}

    try {
      status('Tri : lecture de mes annonces sur le marché…');
      const listings = await fetchMyListings();
      if (stale()) return;
      const ref = new Set(loadJson(REF_KEY) ?? []);
      const out = loadJson(OUT_KEY) ?? {};
      if (listings) {
        for (const l of listings) {
          if (ref.has(l.id)) continue; // déjà absente de la base lors du dernier scan complet
          if (l.active || l.sold) out[l.id] = l.skey;
          else delete out[l.id]; // enchère terminée sans vente : la carte est revenue
        }
        saveJson(OUT_KEY, out);
        try { localStorage.removeItem(ON_SALE_KEY); } catch {} // remplacé par les annonces
      }
      const hidden = loadHidden();
      const cache = loadCache();
      const snapshot = loadJson(ITEMS_KEY);
      const saleRows = () => listings ? listingRows(listings, hidden)
        : Object.values(loadOnSale()).map((s) => ({ ...s, itemIds: [], price: null, pending: false, onSale: true, isNew: false }));

      // Affiche tout de suite le tableau déjà trié, avec les prix connus, pendant que la collection se relit.
      if (snapshot) {
        const wasNew = new Set(prevRows.filter((r) => r.isNew).map((r) => `${r.id}|${r.shiny}`));
        const rows = [...buildRows(Object.entries(snapshot).map(([id, p]) => unpack(id, p)), hidden, out).values(), ...saleRows()];
        for (const r of rows) {
          const c = freshPrice(cache[`${r.id}|${r.rarity}`]);
          r.price = c?.price ?? null;
          r.month = c?.month ?? null;
          r.pending = false;
          if (!r.onSale) r.isNew = wasNew.has(`${r.id}|${r.shiny}`);
        }
        render(rows);
      } else if (prevRows.length) {
        render(prevRows.map((r) => ({ ...r, pending: false })));
      }

      if (!snapshot) full = true; // pas encore de base : il faut d'abord un scan complet
      let all, complete = false, blockedBy = null, scanMsg;
      if (full) {
        const progress = loadJson(FULL_KEY);
        const r = await fetchCollection({ onProgress: status, stale, startPage: progress?.page ?? 0, items: progress?.items ?? {} });
        if (stale()) return;
        blockedBy = r.blockedBy;
        if (r.done) {
          complete = true;
          try { localStorage.removeItem(FULL_KEY); } catch {}
          saveJson(ITEMS_KEY, r.items);
          all = r.items;
          scanMsg = 'Scan complet terminé.';
        } else {
          saveJson(FULL_KEY, { page: r.page, items: r.items });
          all = { ...(snapshot ?? {}), ...r.items };
          scanMsg = `Scan complet en pause page ${r.page + 1}${blockedBy ? ` (refus ${blockedBy} du site)` : ''} : il reprendra là au prochain "⟳ Scan complet". Réessaie plus tard.`;
        }
      } else {
        // Une page dont tous les exemplaires sont déjà connus, avec la même quantité : le reste l'est aussi.
        const r = await fetchCollection({
          onProgress: status, stale, maxPages: QUICK_MAX_PAGES,
          stopAfter: (list) => list.every((it) => snapshot[it.id]?.n === (it.count ?? 1)),
        });
        if (stale()) return;
        blockedBy = r.blockedBy;
        const changed = Object.entries(r.items).filter(([id, p]) => snapshot[id]?.n !== p.n).length;
        all = { ...snapshot, ...r.items };
        saveJson(ITEMS_KEY, all); // même interrompu : ce qui a été lu est juste
        scanMsg = blockedBy ? `Scan rapide interrompu (refus ${blockedBy} du site).`
          : r.done ? `Scan rapide : ${changed} exemplaire(s) nouveau(x) ou modifié(s).`
          : `Scan rapide : plus de ${QUICK_MAX_PAGES} pages de nouveautés, lance "⟳ Scan complet".`;
      }
      const items = Object.entries(all).map(([id, p]) => unpack(id, p));
      const nOut = Object.keys(out).length;
      if (nOut) scanMsg += ` ${nOut} exemplaire(s) en vente ou vendu(s) retiré(s) de la collection.`;

      // Un scan complet terminé voit la collection telle qu'elle est : plus rien à décompter, et
      // les annonces actuelles servent de référence (déjà absentes de la base).
      // Hors scan complet terminé, une carte absente n'a peut-être juste pas été lue : on ne nettoie rien.
      if (complete) {
        for (const k of Object.keys(out)) delete out[k];
        saveJson(OUT_KEY, out);
        if (listings) saveJson(REF_KEY, listings.map((l) => l.id));
        // Oublie les exemplaires retirés qui ne sont plus dans la collection (vente finalisée).
        const present = new Set(items.map((it) => it.id));
        for (const l of listings ?? []) present.add(`a:${l.id}`);
        for (const id of hidden) if (!present.has(id) && (listings || !id.startsWith('a:'))) hidden.delete(id);
        saveHidden(hidden);
      }

      const byCard = buildRows(items, hidden, out);
      // Scan complet pas terminé : les cartes pas encore lues restent dans le tableau.
      if (full && !complete) {
        const outKeys = new Set(Object.values(out));
        for (const r of prevRows) {
          const key = `${r.id}|${r.shiny}`;
          if (!r.onSale && !byCard.has(key) && !outKeys.has(skey(r.id, r.shiny))) byCard.set(key, { ...r, pending: false });
        }
      }
      const rows = [...byCard.values()];

      // Secours si mes annonces n'ont pas pu être lues : on compare les QUANTITÉS par carte avec le
      // scan précédent. Ce qui manque passe "en vente" jusqu'au ✕ ; ce qui revient en est retiré.
      if (complete && !listings) {
        const onSale = loadOnSale();
        const prevCount = new Map();
        for (const r of prevRows) {
          if (r.onSale) continue;
          prevCount.set(`${r.id}|${r.shiny}`, { row: r, count: r.count });
        }
        for (const [key, { row: p, count }] of prevCount) {
          const now = byCard.get(key)?.count ?? 0;
          if (now < count) {
            const s = onSale[key] ??= { id: p.id, title: p.title, url: p.url, rarity: p.rarity, shiny: p.shiny, count: 0 };
            s.count += count - now;
          }
        }
        for (const [key, s] of Object.entries(onSale)) {
          const before = prevCount.get(key)?.count ?? 0;
          const now = byCard.get(key)?.count ?? 0;
          if (now > before) s.count -= Math.min(s.count, now - before);
          if (s.count <= 0) delete onSale[key];
        }
        saveOnSale(onSale);
      }

      // Nouvelles = absentes du scan précédent, ou dont le prix n'a jamais été vérifié.
      // La référence est mise à jour tout de suite, même si les prix sont interrompus.
      const seen = loadSeen();
      for (const r of rows) {
        r.isNew = (seen != null && !seen.has(`${r.id}|${r.shiny}`)) || !cache[`${r.id}|${r.rarity}`];
      }
      const keys = items.map((it) => `${it.card_id}|${it.is_shiny}`);
      if (complete) saveSeen(new Set(keys));
      else if (!full && !blockedBy) saveSeen(new Set([...(seen ?? []), ...keys]));
      const nNew = rows.filter((r) => r.isNew).length;
      const newMsg = ` ${nNew} nouvelle(s) : absentes du scan précédent ou jamais vérifiées.`;
      rows.push(...saleRows());


      // En mise à jour, les anciens prix restent affichés et en mémoire jusqu'à leur remplacement :
      // un scan interrompu ne perd rien.
      for (const r of rows) {
        const c = cache[`${r.id}|${r.rarity}`];
        // Redemandé : prix d'avant l'historique (sans prix du mois), prix de plus de 7 jours,
        // ou prix vide de plus d'un jour (il a pu y avoir des ventes depuis).
        if (c) {
          const age = Date.now() - c.at;
          r.price = freshPrice(c)?.price ?? null; r.month = freshPrice(c)?.month ?? null;
          r.pending = (HISTORY_URL && !('month' in c)) || age > PRICE_MAX_AGE_MS || (c.price == null && age > NULL_RETRY_MS);
        }
        if (blockedBy) r.pending = false;
      }
      render(rows);

      // Le site vient de refuser : on ne lui demande pas de prix en plus.
      if (blockedBy) {
        status(`${scanMsg} Prix non demandés.`);
        return;
      }

      // Les plus rares d'abord : les cartes chères apparaissent en haut dès le début.
      const rank = (r) => { const i = RARITY_ORDER.indexOf(r.rarity); return i === -1 ? Infinity : i; };
      const todo = rows.filter((r) => r.pending).sort((a, b) => rank(b) - rank(a));
      let next = 0, done = 0, blocked = null;

      async function worker() {
        while (next < todo.length && !blocked && !stale()) {
          const r = todo[next++];
          const t0 = performance.now();
          try {
            Object.assign(r, await fetchPrice(r.id, r.rarity));
            cache[`${r.id}|${r.rarity}`] = { price: r.price, month: r.month, at: Date.now() };
            saveCache(cache);
          } catch (err) {
            log('Erreur prix', r.title, err.message);
            if (/^(403|429)/.test(err.message)) blocked = err.message.slice(0, 3);
          }
          if (stale()) return; // liste vidée pendant la demande : on ne réaffiche rien
          r.pending = false;
          done++;
          // Temps de réponse du site : s'il est court mais que ça avance lentement, l'onglet est
          // en arrière-plan (le navigateur y ralentit les pauses).
          status(`Prix ${done} / ${todo.length}… (réponse du site : ${((performance.now() - t0) / 1000).toFixed(1)} s)`);
          render(rows);
          await sleep(DELAY_MS);
        }
      }
      await Promise.all(Array.from({ length: PARALLEL }, worker));
      if (stale()) return;

      if (blocked) {
        status(`${scanMsg} Arrêt des prix : le site refuse les demandes (${blocked}) après ${done} prix. Ceux obtenus sont gardés ; reclique sur "💰 Prix" plus tard pour continuer les ${todo.length - done} restants.`);
        return;
      }

      const priced = rows.filter((r) => r.price != null);
      const total = priced.reduce((s, r) => s + r.price * r.count, 0);
      status(`${scanMsg} ${rows.length} cartes, ${priced.length} avec un prix connu. Valeur estimée totale : ${total}.${newMsg}`);
    } catch (err) {
      log(err);
      status(`Erreur : ${err.message}`);
    } finally {
      if (!stale()) running = false; // sinon "Vider" l'a déjà fait, un autre scan a pu démarrer
    }
  }

  document.head.append(el('style', { textContent: css }));
  document.body.append(el('button', { id: 'wm-prix-btn', textContent: '💰 Prix', onclick: () => run() }));  log('Bouton "💰 Prix" ajouté.');
})();
