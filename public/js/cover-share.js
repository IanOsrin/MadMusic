/* ── Share icon on covers (client, 2026-11-27) ────────────────────────────────
   "Hovering over any icon, e.g. an album cover, must show a share icon which lets
   the user share a link to that item."

   Step 1: ALBUM covers. One delegated listener adds a small share button to an
   album cover the first time the mouse reaches it; CSS (app.css, .cover-share-btn)
   shows it only while the cover is hovered. A click opens the site's existing share
   pop-up (window.MADShare) with the album's link — it never opens or plays the album.

   The link is /?al=<album title>&ar=<artist>. The server (sendShareLanding in server.js)
   adds the cover and title for WhatsApp/Facebook previews and tells the page which album
   to open, so the link lands straight on the album — on the phone site too.

   Desktop only: app.html is the desktop page, and a touch screen has no hover.
   A new kind of album cover needs one line in SURFACES. */
(function () {
  'use strict';

  // card: the element that knows the album. host: the cover inside it that gets the icon
  // ('' = the card itself). read: where the album's title and artist come from.
  var SURFACES = [
    // Front-page rails (New Releases, Trending, Discover): the cover itself opens the album.
    { card: '.trending-artwork[data-album], .random-artwork[data-album]', host: '', read: fromData },
    { card: '.card',                          host: '.cover-wrap',          read: fromText('h3', '.card-artist') },
    { card: '.release-card[data-album]',      host: '',                     read: fromData },
    { card: '.random-card[data-album]',       host: '.random-artwork',      read: fromData },
    { card: '.suggested-card[data-album]',    host: '.trending-artwork',    read: fromData },
    { card: '.similar-album-card[data-album]', host: '.similar-album-thumb', read: fromData },
    { card: '.playlist-album-item',           host: '.playlist-album-thumb', read: fromText('.playlist-album-name', '.playlist-album-artist') }
  ];

  function decode(s) {
    s = String(s || '');
    try { return decodeURIComponent(s); } catch (e) { return s; }   // some cards store it encoded
  }
  function fromData(card) {
    return { title: decode(card.dataset.album).trim(), artist: decode(card.dataset.artist).trim() };
  }
  function fromText(titleSel, artistSel) {
    return function (card) {
      var t = card.querySelector(titleSel), a = card.querySelector(artistSel);
      return { title: t ? (t.textContent || '').trim() : '', artist: a ? (a.textContent || '').trim() : '' };
    };
  }

  function albumUrl(album) {
    var url = window.location.origin + '/?al=' + encodeURIComponent(album.title);
    if (album.artist) url += '&ar=' + encodeURIComponent(album.artist);
    return url;
  }

  // The album cover under el, or null.
  function findCover(el) {
    if (!el || !el.closest) return null;
    for (var i = 0; i < SURFACES.length; i++) {
      var s = SURFACES[i];
      var card = el.closest(s.card);
      if (!card) continue;
      var host = s.host ? card.querySelector(s.host) : card;
      if (!host) continue;
      return { card: card, host: host, read: s.read };
    }
    return null;
  }

  var ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/>' +
    '<line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>';

  function addButton(found) {
    var host = found.host;
    if (host.querySelector(':scope > .cover-share-btn')) return;
    var album = found.read(found.card);
    if (!album.title) return;
    // A span, not a <button>: one of the covers is itself a button, and a button can't hold another.
    var b = document.createElement('span');
    b.className = 'cover-share-btn';
    b.setAttribute('role', 'button');
    b.setAttribute('tabindex', '0');
    b.setAttribute('title', 'Share this album');
    b.setAttribute('aria-label', 'Share ' + album.title);
    b.innerHTML = ICON;
    host.classList.add('cover-share-host');
    host.appendChild(b);
  }

  function shareFrom(btn) {
    var found = findCover(btn);
    if (!found || !window.MADShare) return;
    var album = found.read(found.card);
    if (!album.title) return;
    window.MADShare.share({
      url: albumUrl(album),
      title: album.title,
      text: album.title + (album.artist ? ' — ' + album.artist : '') + ' on MAD Music'
    });
  }

  document.addEventListener('mouseover', function (e) {
    var found = findCover(e.target);
    if (found) addButton(found);
  });

  // Capture phase: the covers (and several whole-card listeners) open or play the album on
  // click — the share icon must do neither.
  function onActivate(e) {
    var btn = e.target.closest && e.target.closest('.cover-share-btn');
    if (!btn) return;
    if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    shareFrom(btn);
  }
  document.addEventListener('click', onActivate, true);
  document.addEventListener('keydown', onActivate, true);

  window.MADCoverShare = { albumUrl: albumUrl, findCover: findCover };
})();
