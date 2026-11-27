/* ── Share icon on covers (client, 2026-11-27) ────────────────────────────────
   "Hovering over any icon, e.g. an album cover, playlist link, must show a share icon
   which lets the user share a link to that item."

   One delegated listener adds a small share button to a cover the first time the mouse
   reaches it; CSS (app.css, .cover-share-btn) shows it only while the cover is hovered.
   A click opens the site's existing share pop-up (window.MADShare) with the item's link —
   it never opens or plays the item.

   What a cover shares:
     album    → /?al=<album title>&ar=<artist>
     song     → /?t=<recordId>            (the song link the player bar already shares)
     playlist → /?pl=<playlist name>      (curated playlists: Themes, Playlists rails)
   For each, the server (sendShareLanding in server.js) adds the cover and title for
   WhatsApp/Facebook previews and tells the page what to open.

   Desktop only: app.html is the desktop page, and a touch screen has no hover.
   A new kind of cover needs one entry in SURFACES. */
(function () {
  'use strict';

  function decode(s) {
    s = String(s || '');
    try { return decodeURIComponent(s); } catch (e) { return s; }   // some cards store it encoded
  }
  function text(card, sel) {
    var el = card.querySelector(sel);
    return el ? (el.textContent || '').trim() : '';
  }

  // A song card's recordId: on the card, or inside a play button's onclick.
  function songId(card) {
    var id = card.getAttribute('data-record-id');
    if (id) return id;
    var btn = card.querySelector('[onclick*="playSong"]');
    var m = btn && (btn.getAttribute('onclick') || '').match(/playSong\(\s*['"]([^'"]+)['"]/);
    return m ? m[1] : '';
  }

  function albumFromData(card) {
    return { kind: 'album', title: decode(card.dataset.album).trim(), artist: decode(card.dataset.artist).trim() };
  }
  function albumFromText(titleSel, artistSel) {
    return function (card) { return { kind: 'album', title: text(card, titleSel), artist: text(card, artistSel) }; };
  }

  // card: the element that knows the item. host: the cover inside it that gets the icon
  // ('' = the card itself). read: what the cover shares — or null when this entry doesn't
  // apply after all, and the next one is tried. First match wins.
  var SURFACES = [
    // Song cards (Trending, Listen to Songs, Singles). New Releases cards are albums, and a
    // Suggested for You card has no song behind it — both fall through to the album entries.
    { card: '.trending-card, .random-card', host: '.trending-artwork, .random-artwork', read: function (card) {
        if (card.closest('.nr-grid') || card.matches('.suggested-card')) return null;
        var id = songId(card);
        if (!id) return null;
        return { kind: 'song', id: id,
                 title: text(card, '.trending-title, .random-title'),
                 artist: text(card, '.trending-artist, .random-artist') };
      } },
    // Curated playlists (Themes, Playlists rails).
    { card: '.g100-playlist-card[data-name]', host: '.g100-playlist-art', read: function (card) {
        return { kind: 'playlist', title: decode(card.dataset.name).trim() };
      } },
    // Albums. Front-page rails where the cover itself opens the album (New Releases):
    { card: '.trending-artwork[data-album], .random-artwork[data-album]', host: '', read: albumFromData },
    { card: '.card',                          host: '.cover-wrap',          read: albumFromText('h3', '.card-artist') },
    { card: '.release-card[data-album]',      host: '',                     read: albumFromData },
    { card: '.random-card[data-album]',       host: '.random-artwork',      read: albumFromData },
    { card: '.suggested-card[data-album]',    host: '.trending-artwork',    read: albumFromData },
    { card: '.similar-album-card[data-album]', host: '.similar-album-thumb', read: albumFromData },
    { card: '.playlist-album-item',           host: '.playlist-album-thumb', read: albumFromText('.playlist-album-name', '.playlist-album-artist') }
  ];

  function albumUrl(album) {
    var url = window.location.origin + '/?al=' + encodeURIComponent(album.title);
    if (album.artist) url += '&ar=' + encodeURIComponent(album.artist);
    return url;
  }
  function playlistUrl(name) {
    return window.location.origin + '/?pl=' + encodeURIComponent(name);
  }
  function songUrl(id) {
    return window.location.origin + '/?t=' + encodeURIComponent(id);
  }

  // What to hand the share pop-up for an item.
  function payload(item) {
    if (item.kind === 'song') {
      return { url: songUrl(item.id), title: item.title || 'MAD Music',
               text: (item.title || 'A track') + (item.artist ? ' — ' + item.artist : '') + ' on MAD Music' };
    }
    if (item.kind === 'playlist') {
      var label = item.title.replace(/[-_]+/g, ' ').trim();          // "MAD-About-X" reads "MAD About X"
      return { url: playlistUrl(item.title), title: label, text: label + ' — playlist on MAD Music' };
    }
    return { url: albumUrl(item), title: item.title,
             text: item.title + (item.artist ? ' — ' + item.artist : '') + ' on MAD Music' };
  }

  // The cover under el and what it shares, or null.
  function findCover(el) {
    if (!el || !el.closest) return null;
    for (var i = 0; i < SURFACES.length; i++) {
      var s = SURFACES[i];
      var card = el.closest(s.card);
      if (!card) continue;
      var host = s.host ? card.querySelector(s.host) : card;
      if (!host) continue;
      var item = s.read(card);
      if (!item || !item.title) continue;
      return { host: host, item: item };
    }
    return null;
  }

  var ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/>' +
    '<line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>';

  function addButton(found) {
    var host = found.host;
    if (host.querySelector(':scope > .cover-share-btn')) return;
    // A span, not a <button>: one of the covers is itself a button, and a button can't hold another.
    var b = document.createElement('span');
    b.className = 'cover-share-btn';
    b.setAttribute('role', 'button');
    b.setAttribute('tabindex', '0');
    b.setAttribute('title', 'Share this ' + found.item.kind);
    b.setAttribute('aria-label', 'Share ' + found.item.title);
    b.innerHTML = ICON;
    host.classList.add('cover-share-host');
    host.appendChild(b);
  }

  document.addEventListener('mouseover', function (e) {
    var found = findCover(e.target);
    if (found) addButton(found);
  });

  // Capture phase: the covers (and several whole-card listeners) open or play the item on
  // click — the share icon must do neither.
  function onActivate(e) {
    var btn = e.target.closest && e.target.closest('.cover-share-btn');
    if (!btn) return;
    if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    var found = findCover(btn);          // read again at click time: rails re-render in place
    if (found && window.MADShare) window.MADShare.share(payload(found.item));
  }
  document.addEventListener('click', onActivate, true);
  document.addEventListener('keydown', onActivate, true);

  // The album page's own Share button (#shareAlbumBtn, beside Shuffle Artist): shares the album
  // the page is showing, read from its heading.
  document.addEventListener('click', function (e) {
    if (!e.target.closest || !e.target.closest('#shareAlbumBtn') || !window.MADShare) return;
    var t = document.getElementById('playlistDetailTitle'), a = document.getElementById('playlistDetailArtist');
    var item = { kind: 'album', title: t ? (t.textContent || '').trim() : '', artist: a ? (a.textContent || '').trim() : '' };
    if (item.title) window.MADShare.share(payload(item));
  });

  // A shared playlist link (/?pl=<name>): the server names the playlist in
  // window.__SHARE_PLAYLIST; open its page once the app is ready.
  var sp = window.__SHARE_PLAYLIST;
  if (sp && sp.name) {
    var openShared = function () {
      setTimeout(function () {
        if (typeof window.openPublicPlaylist === 'function') window.openPublicPlaylist(sp.name);
      }, 700);
    };
    if (window.massAccessReady) openShared();
    else window.addEventListener('mass:access-ready', openShared, { once: true });
  }

  window.MADCoverShare = { albumUrl: albumUrl, playlistUrl: playlistUrl, songUrl: songUrl, findCover: findCover, payload: payload };
})();
