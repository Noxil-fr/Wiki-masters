// ==UserScript==
// @name         Wiki-Masters : recherche de prix
// @namespace    wiki-master-recherche
// @version      1.1
// @description  Ajoute une loupe 🔍 pour voir le prix moyen de vente d'une carte, en tapant son nom (cartes en vente sur le marché).
// @match        https://www.wiki-masters.com/*
// @match        https://wiki-masters.com/*
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  // Commune, Peu commune, Rare, Super rare, Ultra rare, Légendaire.
  const RARITY_ORDER = ['C', 'PC', 'R', 'SR', 'UR', 'L']; // de la moins rare à la plus rare

  const norm = (s) => String(s).normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim();
  const rank = (r) => { const i = RARITY_ORDER.indexOf(r); return i === -1 ? Infinity : i; };

  async function getJson(url) {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} sur ${url}`);
    return res.json();
  }

  // Cartes trouvées dans les enchères en cours (une entrée par carte, avec la plus petite enchère).
  async function searchMarket(q) {
    const data = await getJson(`/api/marketplace?page=1&limit=50&sort=recent&q=${encodeURIComponent(q)}`);
    const byCard = new Map();
    for (const a of data.auctions ?? []) {
      if (!a.card) continue;
      const key = `${a.card.id}|${a.is_shiny}`;
      const bid = a.effective_bid ?? a.current_bid ?? a.base_amount;
      const c = byCard.get(key);
      if (c) { c.auctions++; if (bid != null && (c.minBid == null || bid < c.minBid)) c.minBid = bid; continue; }
      byCard.set(key, {
        id: a.card.id, title: a.card.wikipedia_title, url: a.card.wikipedia_url,
        rarity: a.snapshot_rarity ?? a.card.rarity, shiny: a.is_shiny, auctions: 1, minBid: bid,
      });
    }
    return [...byCard.values()];
  }

  // Prix d'une carte par rareté, d'après l'historique calculé par le site (le même que sa page) :
  // { UR: { average (= prix de la semaine), 'ventes sem.', mois, 'ventes mois' } }.
  async function fetchSales(cardId) {
    const data = await getJson(`/api/marketplace/cards/${cardId}/price-history`);
    return Object.fromEntries(Object.entries(data.by_rarity ?? {}).map(([r, h]) => {
      const w = h.weekly?.at(-1), m = h.monthly?.at(-1);
      return [r, { average: w?.avg ?? null, 'ventes sem.': w?.count ?? 0, mois: m?.avg ?? null, 'ventes mois': m?.count ?? 0 }];
    }));
  }

  // --- Interface ---
  const css = `
    #wm-loupe-btn { position: fixed; right: 16px; bottom: 140px; z-index: 99999; width: 42px; height: 42px;
      border-radius: 999px; border: 1px solid #2f3a2f; background: #1f261f; color: #fff; font-size: 18px;
      cursor: pointer; box-shadow: 0 4px 14px rgba(0,0,0,.4); }
    #wm-loupe-modal { position: fixed; inset: 0; z-index: 100000; display: grid; place-items: center;
      background: rgba(0,0,0,.6); font: 14px system-ui, sans-serif; }
    #wm-loupe-modal > div { width: min(480px, calc(100vw - 32px)); padding: 20px; border-radius: 12px;
      background: #111311; color: #e5e7e5; border: 1px solid #2f3a2f; box-shadow: 0 10px 40px rgba(0,0,0,.6); }
    #wm-loupe-modal p { margin: 0 0 16px; line-height: 1.4; white-space: pre-line; }
    #wm-loupe-modal a { color: #4ade80; text-decoration: none; }
    #wm-loupe-modal a:hover { text-decoration: underline; }
    #wm-loupe-modal input { width: 100%; box-sizing: border-box; margin-bottom: 12px; padding: 8px 10px; border-radius: 8px;
      border: 1px solid #2f3a2f; background: #1f261f; color: #e5e7e5; font: inherit; }
    #wm-loupe-modal button { border-radius: 8px; padding: 8px 14px; cursor: pointer; font: inherit;
      border: 1px solid #2f3a2f; background: #1f261f; color: #e5e7e5; }
    #wm-loupe-modal .results { margin-bottom: 16px; max-height: 50vh; overflow: auto; }
    #wm-loupe-modal .results button { display: block; width: 100%; margin-bottom: 4px; text-align: left; }
    #wm-loupe-modal .actions { display: flex; justify-content: flex-end; }
    #wm-loupe-modal table { width: 100%; border-collapse: collapse; }
    #wm-loupe-modal th, #wm-loupe-modal td { padding: 4px 8px; text-align: left; border-bottom: 1px solid #1f261f; }
    #wm-loupe-modal td.num, #wm-loupe-modal th.num { text-align: right; font-variant-numeric: tabular-nums; }
    #wm-loupe-modal tr.mine td { color: #4ade80; font-weight: 600; }
    #wm-loupe-modal .muted { color: #9ca39c; }
  `;

  function el(tag, props = {}, children = []) {
    const e = Object.assign(document.createElement(tag), props);
    for (const c of children) e.append(c);
    return e;
  }

  function openSearch() {
    if (document.getElementById('wm-loupe-modal')) return;
    const close = () => { modal.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    const input = el('input', { type: 'search', placeholder: 'Nom de la carte…', autocomplete: 'off' });
    const results = el('div', { className: 'results' });
    const modal = el('div', { id: 'wm-loupe-modal', onclick: (e) => { if (e.target === modal) close(); } }, [
      el('div', {}, [
        el('p', { textContent: '🔍 Prix moyen d’une carte' }),
        el('form', { onsubmit: (e) => { e.preventDefault(); search(input.value); } }, [input]),
        results,
        el('div', { className: 'actions' }, [el('button', { textContent: 'Fermer', onclick: close })]),
      ]),
    ]);
    document.addEventListener('keydown', onKey);
    document.body.append(modal);
    input.focus();

    const muted = (text) => el('p', { className: 'muted', textContent: text });

    async function search(q) {
      if (!norm(q)) return;
      results.replaceChildren(muted(`Recherche de « ${q} » sur le marché…`));
      try {
        const found = await searchMarket(q);
        const exact = found.filter((c) => norm(c.title) === norm(q));
        if (found.length === 1 || exact.length === 1) return showPrice(exact[0] ?? found[0]);
        results.replaceChildren(found.length
          ? el('div', {}, found.slice(0, 15).map((c) => el('button', {
              textContent: `${c.title}${c.shiny ? ' ✨' : ''} (${c.rarity}) — ${c.auctions} enchère(s)`,
              onclick: () => showPrice(c),
            })))
          : muted(`Aucune carte « ${q} » dans les enchères en cours.`));
      } catch (err) {
        results.replaceChildren(muted(`Erreur : ${err.message}`));
      }
    }

    async function showPrice(c) {
      input.value = c.title;
      results.replaceChildren(muted(`Demande du prix de « ${c.title} »…`));
      try {
        const summary = await fetchSales(c.id);
        const rarities = Object.keys(summary).sort((a, b) => rank(b) - rank(a));
        const extra = [...new Set(rarities.flatMap((r) => Object.keys(summary[r] ?? {})
          .filter((k) => k !== 'average' && typeof summary[r][k] === 'number')))];
        results.replaceChildren(
          el('p', {}, [el('a', { href: c.url, target: '_blank', rel: 'noopener', textContent: c.title }),
            ` — rareté : ${c.rarity}${c.shiny ? ' ✨' : ''}`,
            `\nSur le marché : ${c.auctions} enchère(s) en cours, la plus basse à ${c.minBid ?? '?'}.`]),
          rarities.length
            ? el('table', {}, [
                el('thead', {}, [el('tr', {}, ['Rareté', 'Prix semaine', ...extra].map((h, i) => el('th', { textContent: h, className: i ? 'num' : '' })))]),
                el('tbody', {}, rarities.map((r) => el('tr', { className: r === c.rarity ? 'mine' : '' }, [
                  el('td', { textContent: r }),
                  el('td', { className: 'num', textContent: summary[r]?.average ?? '—' }),
                  ...extra.map((k) => el('td', { className: 'num', textContent: summary[r]?.[k] ?? '' })),
                ]))),
              ])
            : muted('Aucune vente connue pour cette carte.'),
        );
      } catch (err) {
        results.replaceChildren(muted(`Erreur : ${err.message}`));
      }
    }
  }

  document.head.append(el('style', { textContent: css }));
  document.body.append(el('button', { id: 'wm-loupe-btn', textContent: '🔍', title: 'Prix moyen d’une carte, en tapant son nom', onclick: openSearch }));
})();
