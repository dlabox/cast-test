/*
 * Lecteur Photos D'Labox pour Chromecast (« Custom Web Receiver »), sur le Cast Application Framework de Google.
 *
 * Ce que fait cette page : afficher les photos et les vidéos que le téléphone lui indique, avec une transition, une rotation,
 * la date et le lieu. Les fichiers viennent du téléphone ou de la Freebox, sur le réseau de la maison.
 * Ce qu'elle ne fait pas : aucun traceur, aucune statistique, aucun envoi de données, aucun stockage. Le seul script extérieur est
 * celui de Google, obligatoire pour un lecteur Chromecast.
 *
 * Le téléphone parle au lecteur par le canal NS ; chaque message est un objet JSON avec un « type ».
 */
(function () {
  'use strict';

  var VERSION = 12;
  var NS = 'urn:x-cast:fr.dlabox.photos';

  var $ = function (id) { return document.getElementById(id); };
  var idle = $('idle'), veil = $('veil'), info = $('info'), infoDate = $('info-date'), infoPlace = $('info-place');
  var videoBox = $('video-box'), video = $('video'), spinner = $('spinner'), loading = $('loading');
  var countdown = $('countdown'), stage = $('stage'), paused = $('paused');
  var clock = $('clock'), clockFill = $('clock-fill'), clockText = $('clock-text');
  var layers = [$('layer-a'), $('layer-b')];

  var top = 0;              // la couche qui porte la photo affichée
  var hasPhoto = false;
  var serial = 0;           // seule la dernière photo demandée compte
  var running = [];         // animations en cours
  var showInfo = true;
  var preloaded = {};       // adresse -> Image déjà chargée (la photo suivante)
  var context = null, playerManager = null;

  // ------------------------------------------------------------------ outils

  function parts(layer) {
    return { layer: layer, bg: layer.querySelector('.bg'), kb: layer.querySelector('.kb'), rot: layer.querySelector('.rot'), img: layer.querySelector('img') };
  }

  function setTurns(rot, turns, snap) {
    var t = ((turns | 0) % 4 + 4) % 4;
    rot.classList.toggle('snap', !!snap);
    rot.classList.remove('t1', 't2', 't3');
    if (t) rot.classList.add('t' + t);
    if (snap) { void rot.offsetWidth; rot.classList.remove('snap'); }
  }

  function stopAnimations() {
    running.forEach(function (a) { try { a.finish(); } catch (e) { /* déjà finie */ } });
    running = [];
  }

  function animate(el, frames, ms, easing, keep) {
    if (!el.animate) return null;
    var a = el.animate(frames, { duration: Math.max(1, ms), easing: easing || 'ease-in-out', fill: keep ? 'forwards' : 'none' });
    running.push(a);
    return a;
  }

  function load(url) {
    return new Promise(function (resolve, reject) {
      var known = preloaded[url];
      if (known) { resolve(known); return; }
      var img = new Image();
      img.onload = function () {
        if (img.decode) img.decode().then(function () { resolve(img); }, function () { resolve(img); });
        else resolve(img);
      };
      img.onerror = function () { reject(new Error('image')); };
      img.src = url;
    });
  }

  function preload(url) {
    if (!url || preloaded[url]) return;
    load(url).then(function (img) {
      // Au plus deux photos gardées d'avance.
      var keys = Object.keys(preloaded);
      if (keys.length >= 2) delete preloaded[keys[0]];
      preloaded[url] = img;
    }, function () { /* elle sera redemandée à son tour */ });
  }

  // Version 8 — pendant le chargement, ce qui se charge est écrit sous le rond (règle de Google Cast : identifier le contenu) :
  // « Photo » ou « Vidéo » (texte donné par le téléphone, dans sa langue), et la date seulement si « Date et lieu » est allumé. Jamais un
  // nom de fichier ni un lieu.
  function spinOn(m) {
    var label = (m && typeof m.label === 'string') ? m.label : '';
    var date = (m && showInfoFor(m) && typeof m.date === 'string') ? m.date : '';
    loading.textContent = label && date ? label + ' \u00b7 ' + date : (label || '');
    spinner.classList.add('shown');
    loading.classList.toggle('shown', !!loading.textContent);
  }

  function spinOff() {
    spinner.classList.remove('shown');
    loading.classList.remove('shown');
  }

  function showInfoFor(m) {
    return typeof m.info === 'boolean' ? m.info : showInfo;
  }

  function setInfo(date, place, show) {
    // Protection de l'écran : la date et le lieu changent un peu de place à chaque photo.
    if ((date || '') !== infoDate.textContent || (place || '') !== infoPlace.textContent) {
      info.style.transform = 'translate(' + (Math.random() * 1.6).toFixed(2) + 'vw,' + (-Math.random() * 2.2).toFixed(2) + 'vh)';
    }
    infoDate.textContent = date || '';
    infoPlace.textContent = place || '';
    if (typeof show === 'boolean') showInfo = show;
    info.classList.toggle('shown', showInfo && !!(date || place));
  }

  // Ce qui est affiché en ce moment, pour un téléphone qui rejoint ou reprend la session : le genre, la date et le lieu (jamais un nom
  // de fichier ni une adresse).
  var now = { kind: '' };

  function tellNow() {
    broadcastAll({ type: 'now', kind: now.kind, date: now.date || '', place: now.place || '', slide: !!now.slide });
  }

  function broadcastAll(message) {
    try { context.sendCustomMessage(NS, undefined, message); } catch (e) { /* plus aucun téléphone */ }
  }

  // Version 6 — **les téléphones qui comptent sont ceux qui parlent sur notre canal**, et qui ont donné signe de vie depuis peu. La
  // liste du Chromecast contient aussi des connexions qui ne sont pas les nôtres (le téléviseur lui-même, Google Home…) : le 28/11,
  // « 3 téléphones » pour un seul, et « Déconnecter » ne fermait plus le lecteur.
  var ours = {};          // identifiant de connexion -> heure du dernier message sur notre canal
  var OURS_MS = 70000;    // l'application envoie un signe de vie toutes les 20 secondes

  function countSenders() {
    var live = null;
    try { live = {}; context.getSenders().forEach(function (s) { live[s.id] = true; }); } catch (e) { live = null; }
    var n = 0, t = Date.now();
    Object.keys(ours).forEach(function (id) {
      if ((live && !live[id]) || t - ours[id] > OURS_MS) delete ours[id];
      else n++;
    });
    return n;
  }

  function tellSenders() {
    broadcastAll({ type: 'senders', n: countSenders(), ours: true });
  }

  // Le lecteur est-il vraiment à l'écran ? (Touche Accueil de la télécommande : il continue en arrière-plan, sans rien afficher.)
  var cafVisible = true;
  function isVisible() {
    return cafVisible && document.visibilityState !== 'hidden';
  }

  function send(senderId, message) {
    try { context.sendCustomMessage(NS, senderId, message); } catch (e) { /* le téléphone est parti */ }
  }

  // ------------------------------------------------------------------ transitions
  //
  // « inn » : la photo qui arrive (au-dessus) ; « out » : celle qui part (en dessous). Seulement de l'opacité et des transformations,
  // sauf « circle » (découpe), à surveiller sur un Chromecast de base.

  var LINEAR = 'linear';

  function slide(x, y) {
    return function (inn, out, ms) { animate(inn.layer, [{ transform: 'translate(' + x + '%,' + y + '%)' }, { transform: 'none' }], ms); };
  }

  function wipe(axis) {
    // Volet sans découpe : la couche glisse dans un sens, son contenu dans l'autre, à la même vitesse ; l'image reste immobile.
    return function (inn, out, ms) {
      var from = axis === 'x' ? 'translateX(-100%)' : 'translateY(-100%)';
      var back = axis === 'x' ? 'translateX(100%)' : 'translateY(100%)';
      animate(inn.layer, [{ transform: from }, { transform: 'none' }], ms, LINEAR);
      animate(inn.kb, [{ transform: back }, { transform: 'none' }], ms, LINEAR);
    };
  }

  var TRANSITIONS = {
    none: function () {},
    fade: function (inn, out, ms) { animate(inn.layer, [{ opacity: 0 }, { opacity: 1 }], ms); },
    fadeBlack: function (inn, out, ms) {
      animate(out.layer, [{ opacity: 1 }, { opacity: 0, offset: 0.5 }, { opacity: 0 }], ms, LINEAR);
      animate(inn.layer, [{ opacity: 0 }, { opacity: 0, offset: 0.5 }, { opacity: 1 }], ms, LINEAR);
    },
    fadeWhite: function (inn, out, ms) {
      animate(veil, [{ opacity: 0 }, { opacity: 1, offset: 0.5 }, { opacity: 0 }], ms, LINEAR);
      animate(inn.layer, [{ opacity: 0 }, { opacity: 0, offset: 0.49 }, { opacity: 1, offset: 0.5 }, { opacity: 1 }], ms, LINEAR);
    },
    slideLeft: slide(100, 0),
    slideRight: slide(-100, 0),
    slideUp: slide(0, 100),
    slideDown: slide(0, -100),
    push: function (inn, out, ms) {
      animate(inn.layer, [{ transform: 'translateX(100%)' }, { transform: 'none' }], ms);
      animate(out.layer, [{ transform: 'none' }, { transform: 'translateX(-100%)' }], ms);
    },
    zoomIn: function (inn, out, ms) { animate(inn.layer, [{ transform: 'scale(.7)', opacity: 0 }, { transform: 'none', opacity: 1 }], ms); },
    zoomOut: function (inn, out, ms) { animate(inn.layer, [{ transform: 'scale(1.3)', opacity: 0 }, { transform: 'none', opacity: 1 }], ms); },
    kenBurns: function (inn, out, ms) { animate(inn.layer, [{ opacity: 0 }, { opacity: 1 }], ms); },
    wipeH: wipe('x'),
    wipeV: wipe('y'),
    circle: function (inn, out, ms) {
      animate(inn.layer, [{ clipPath: 'circle(0% at 50% 50%)' }, { clipPath: 'circle(75% at 50% 50%)' }], ms);
    },
    rotateFade: function (inn, out, ms) {
      animate(inn.layer, [{ transform: 'rotate(-5deg) scale(1.08)', opacity: 0 }, { transform: 'none', opacity: 1 }], ms);
    },
    flip: function (inn, out, ms) {
      animate(out.layer, [{ transform: 'rotateY(0deg)' }, { transform: 'rotateY(90deg)', offset: 0.5 }, { transform: 'rotateY(90deg)' }], ms, LINEAR);
      animate(inn.layer, [{ transform: 'rotateY(-90deg)' }, { transform: 'rotateY(-90deg)', offset: 0.5 }, { transform: 'rotateY(0deg)' }], ms, LINEAR);
    }
  };

  // Ken Burns : zoom et déplacement lents pendant toute la durée d'affichage ; la direction change à chaque photo.
  var KEN_BURNS = [
    ['scale(1) translate(0,0)', 'scale(1.22) translate(-3%,-2%)'],
    ['scale(1.22) translate(3%,2%)', 'scale(1) translate(0,0)'],
    ['scale(1) translate(0,0)', 'scale(1.22) translate(3%,-2%)'],
    ['scale(1.22) translate(-3%,2%)', 'scale(1) translate(0,0)'],
    ['scale(1.05) translate(-3%,0)', 'scale(1.18) translate(3%,0)'],
    ['scale(1.18) translate(0,2.5%)', 'scale(1.05) translate(0,-2.5%)']
  ];

  // ------------------------------------------------------------------ fond flouté (version 7)
  //
  // Comme sur le téléphone : derrière une photo qui ne remplit pas l'écran, la même photo très floue, agrandie et un peu assombrie, au
  // lieu des bandes noires. Le Chromecast est peu puissant : aucun flou calculé à l'écran. Une très petite image (64 × 36 points) est
  // préparée **une seule fois par photo** (dessinée dans un cadre minuscule puis agrandie avec lissage, ce qui la rend floue, et assombrie), puis seulement agrandie par
  // l'affichage. Elle fait partie de la couche de la photo : pendant un fondu, elle change avec elle. Jamais pour une vidéo.

  var BLUR_W = 16, BLUR_H = 9;   // le cadre minuscule qui donne le flou
  var smallFrame = null;
  var VEIL = 0.35;     // assombri comme sur le téléphone

  function drawBackdrop(p, img, turns, on) {
    p.layer.classList.toggle('blur', !!on);
    if (!on || !p.bg || !p.bg.getContext) return;
    try {
      var c = p.bg, ctx = c.getContext('2d');
      var w = c.width, h = c.height;
      var t = ((turns | 0) % 4 + 4) % 4;
      var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
      if (!iw || !ih) { p.layer.classList.remove('blur'); return; }
      // L'image (tournée comme la photo) couvre tout le petit cadre, un peu plus grande pour que le flou n'éclaircisse pas les bords.
      var rw = t % 2 ? ih : iw, rh = t % 2 ? iw : ih;
      // Le flou vient de la réduction : l'image est dessinée dans un cadre minuscule (16 × 9 points), puis ce cadre est agrandi dans le
      // petit fond, avec lissage. Aucun filtre (règle du lecteur : opacité et transformations seulement).
      var tiny = smallFrame || (smallFrame = document.createElement('canvas'));
      tiny.width = BLUR_W;
      tiny.height = BLUR_H;
      var t2 = tiny.getContext('2d');
      var k = Math.max(BLUR_W / rw, BLUR_H / rh) * 1.12;
      t2.save();
      t2.fillStyle = '#000';
      t2.fillRect(0, 0, BLUR_W, BLUR_H);
      t2.imageSmoothingEnabled = true;
      t2.translate(BLUR_W / 2, BLUR_H / 2);
      t2.rotate(t * Math.PI / 2);
      t2.drawImage(img, -iw * k / 2, -ih * k / 2, iw * k, ih * k);
      t2.restore();
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(tiny, 0, 0, w, h);
      ctx.fillStyle = 'rgba(0,0,0,' + VEIL + ')';
      ctx.fillRect(0, 0, w, h);
    } catch (e) {
      p.layer.classList.remove('blur');
    }
  }

  // ------------------------------------------------------------------ écran gardé allumé pendant un diaporama (version 7)
  //
  // Un diaporama ou un cadre photo n'est pas une « lecture » pour le téléviseur : après un moment, le Google TV passait en écran de
  // veille. Pendant tout le diaporama (chaque photo arrive avec « slide »), le lecteur garde l'écran allumé :
  //  - par le verrou d'écran du navigateur (Wake Lock), s'il existe sur cet appareil ;
  //  - et par une très petite vidéo muette, noire, sous les photos, en boucle (une image par seconde, dessinée ici : aucun fichier).
  // Il s'arrête de lui-même quand plus aucune photo du diaporama n'arrive (le plus long : 3 fois la durée d'une photo, 2 minutes au
  // moins), ou quand le téléphone le demande (fin du diaporama). Le délai d'inactivité de la bibliothèque de Google est déjà désactivé
  // (`disableIdleTimeout`, plus bas). Ce que le lecteur a pu faire est dit au téléphone (son journal), jamais écrit sur le téléviseur.

  // Version 10 — la vidéo muette n'est plus dans la page dès le départ : la bibliothèque de Google prenait le premier élément vidéo de
  // la page (la vidéo muette, cachée sous la boîte noire de la vidéo) pour lire la vraie vidéo — le téléviseur téléchargeait et lisait,
  // mais n'affichait rien, et le rond de chargement ne partait jamais. Elle est créée ici, après le démarrage, tout en dessous.
  var awakeVideo = null;
  function awakeElement() {
    if (awakeVideo) return awakeVideo;
    try {
      awakeVideo = document.createElement('video');
      awakeVideo.id = 'awake';
      awakeVideo.muted = true;
      awakeVideo.setAttribute('muted', '');
      awakeVideo.setAttribute('playsinline', '');
      stage.insertBefore(awakeVideo, stage.firstChild);
    } catch (e) { awakeVideo = null; }
    return awakeVideo;
  }
  var awakeOn = false, awakeUntil = 0, awakeLock = null, awakeCanvas = null, awakeTick = null, awakeHow = '';

  function awakeMethods() {
    var how = [];
    if (awakeLock) how.push('lock');
    if (awakeVideo && !awakeVideo.paused && awakeVideo.srcObject) how.push('video');
    return how.join('+') || 'none';
  }

  function tellAwake() {
    var how = awakeOn ? awakeMethods() : '';
    if (how === awakeHow) return;
    awakeHow = how;
    broadcastAll({ type: 'ack', of: 'awake', on: awakeOn, how: how });
  }

  function requestLock() {
    if (!awakeOn || awakeLock || !navigator.wakeLock || !navigator.wakeLock.request) return;
    navigator.wakeLock.request('screen').then(function (lock) {
      if (!awakeOn) { try { lock.release(); } catch (e) { /* déjà rendu */ } return; }
      awakeLock = lock;
      lock.addEventListener('release', function () { if (awakeLock === lock) awakeLock = null; tellAwake(); });
      tellAwake();
    }, function () { tellAwake(); });
  }

  function startAwakeVideo() {
    // Version 10 : jamais pendant une vraie vidéo (elle garde l'écran allumé elle-même) ; reprise pour les photos du diaporama.
    if (videoShown) return;
    awakeElement();
    if (!awakeVideo || awakeVideo.srcObject) return;
    try {
      awakeCanvas = document.createElement('canvas');
      awakeCanvas.width = 16;
      awakeCanvas.height = 16;
      if (!awakeCanvas.captureStream) return;
      var g = awakeCanvas.getContext('2d');
      var flip = false;
      var draw = function () {
        flip = !flip;
        g.fillStyle = flip ? '#000' : '#010101';
        g.fillRect(0, 0, 16, 16);
      };
      draw();
      awakeVideo.muted = true;
      awakeVideo.loop = true;
      awakeVideo.srcObject = awakeCanvas.captureStream(1);
      awakeTick = setInterval(draw, 1000);
      var played = awakeVideo.play();
      if (played && played.then) played.then(tellAwake, function () { tellAwake(); });
    } catch (e) { /* appareil sans vidéo dessinée : le verrou d'écran seul */ }
  }

  function stopAwakeVideo() {
    clearInterval(awakeTick);
    awakeTick = null;
    if (!awakeVideo) return;
    try { awakeVideo.pause(); } catch (e) { /* déjà arrêtée */ }
    awakeVideo.srcObject = null;
    awakeCanvas = null;
  }

  function setAwake(on) {
    if (on === awakeOn) {
      if (on) { requestLock(); startAwakeVideo(); }
      return;
    }
    awakeOn = on;
    if (on) {
      requestLock();
      startAwakeVideo();
    } else {
      if (awakeLock) { try { awakeLock.release(); } catch (e) { /* déjà rendu */ } }
      awakeLock = null;
      stopAwakeVideo();
    }
    tellAwake();
  }

  // Une photo du diaporama vient d'arriver : l'écran reste allumé jusqu'à la suivante (et un peu plus).
  function awakeFor(m) {
    var hold = Math.max(1000, m.hold || 5000) + Math.max(0, m.ms || 0);
    awakeUntil = Date.now() + Math.max(120000, 3 * hold);
    setAwake(true);
  }

  setInterval(function () { if (awakeOn && Date.now() > awakeUntil) setAwake(false); }, 30000);
  // Le verrou d'écran est rendu par le navigateur quand la page est cachée : il est redemandé dès qu'elle revient.
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') requestLock(); });

  // ------------------------------------------------------------------ photo

  function showPhoto(m, senderId) {
    var mine = ++serial;
    preload(m.next);
    // Une photo longue à venir : le rond de chargement, après un court délai.
    var slow = setTimeout(function () { if (mine === serial && !videoShown) spinOn(m); }, 700);
    load(m.url).then(function (img) {
      clearTimeout(slow);
      if (mine !== serial) return;
      spinOff();
      delete preloaded[m.url];
      stopVideo();
      stopAnimations();
      var out = parts(layers[top]);
      top = 1 - top;
      var inn = parts(layers[top]);
      inn.img.src = img.src;
      setTurns(inn.rot, m.turns || 0, true);
      inn.layer._img = img;
      inn.layer._blur = m.blur === true;
      drawBackdrop(inn, img, m.turns || 0, inn.layer._blur);
      if (m.slide) awakeFor(m);
      inn.kb.getAnimations && inn.kb.getAnimations().forEach(function (a) { a.cancel(); });
      inn.layer.style.zIndex = 2;
      out.layer.style.zIndex = 1;
      inn.layer.classList.add('shown');
      idle.classList.add('hidden');
      setInfo(m.date, m.place, typeof m.info === 'boolean' ? m.info : undefined);
      var name = hasPhoto ? (m.transition || 'fade') : 'fade';
      var run = TRANSITIONS[name] || TRANSITIONS.fade;
      var ms = name === 'none' ? 1 : Math.max(1, Math.min(6000, m.ms || 800));
      run(inn, out, ms);
      if (name === 'kenBurns') {
        var k = KEN_BURNS[Math.abs(m.kb | 0) % KEN_BURNS.length];
        // Pas dans la liste des animations « à finir » : elle dure tout l'affichage et garde sa dernière image.
        if (inn.kb.animate) inn.kb.animate([{ transform: k[0] }, { transform: k[1] }], { duration: ms + Math.max(1000, m.hold || 5000) + 2500, easing: 'linear', fill: 'forwards' });
      }
      hasPhoto = true;
      if (senderId) send(senderId, { type: 'ack', of: 'photo', transition: name, ms: ms });
      now = { kind: 'photo', date: m.date, place: m.place, slide: !!m.slide };
      tellNow();
      var end = running.length ? running[running.length - 1] : null;
      var finish = function () {
        if (mine !== serial) return;
        out.layer.classList.remove('shown');
        out.img.removeAttribute('src');
      };
      if (end && end.finished) end.finished.then(finish, function () {});
      else setTimeout(finish, ms + 30);
    }, function () {
      clearTimeout(slow);
      if (mine !== serial) return;
      spinOff();
      if (senderId) send(senderId, { type: 'photoError', url: m.url });
    });
  }

  function clearPhotos() {
    serial++;
    stopAnimations();
    layers.forEach(function (l) { l.classList.remove('blur'); l._img = null; });
    layers.forEach(function (l) { l.classList.remove('shown'); l.querySelector('img').removeAttribute('src'); });
    hasPhoto = false;
    if (now.kind === 'photo') now = { kind: '' };
  }

  // ------------------------------------------------------------------ vidéo

  var videoRot = videoBox.querySelector('.rot');
  var clockTimer = null;
  var videoShown = false;

  function two(n) { return (n < 10 ? '0' : '') + n; }
  function time(s) {
    s = Math.max(0, Math.floor(s || 0));
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return h > 0 ? h + ':' + two(m) + ':' + two(r) : m + ':' + two(r);
  }

  function drawClock() {
    var d = video.duration, t = video.currentTime;
    if (!isFinite(d) || d <= 0) { clockText.textContent = time(t); clockFill.style.transform = 'scaleX(0)'; return; }
    clockText.textContent = time(t) + ' / ' + time(d);
    clockFill.style.transform = 'scaleX(' + Math.min(1, t / d) + ')';
  }

  // Le temps apparaît à chaque action (lecture, pause, déplacement) puis s'efface après quelques secondes.
  function flashClock() {
    if (!videoShown) return;
    drawClock();
    clock.classList.add('shown');
    clearTimeout(clockTimer);
    clockTimer = setTimeout(function () {
      // En pause, la position reste affichée.
      if (!(videoShown && video.paused && !video.ended)) clock.classList.remove('shown');
    }, 4000);
  }

  function stopVideo() {
    if (!videoShown) return;
    videoShown = false;
    clearTimeout(videoWatch);
    videoWatch = null;
    videoBox.classList.remove('shown');
    clock.classList.remove('shown');
    paused.classList.remove('shown');
    if (now.kind === 'video') now = { kind: '' };
    spinOff();
    try { playerManager.stop(); } catch (e) { /* rien en lecture */ }
    // Version 10 : la vidéo muette reprend pour les photos du diaporama (si l'écran doit rester allumé).
    if (awakeOn) startAwakeVideo();
  }

  // ------------------------------------------------------------------ version 10 : vidéo illisible
  // Une vidéo que le téléviseur ne sait pas montrer (format, définition) : le son et le temps avancent parfois sans aucune image. Le
  // lecteur le dit au téléphone (qui affiche un message clair et passe à la suite dans un diaporama) au lieu d'un rond sans fin.
  var videoWatch = null, videoStarted = false, videoReported = false;
  var NO_START_MS = 20000;

  function videoFailed(reason, code) {
    if (!videoShown || videoReported) return;
    videoReported = true;
    var info = { type: 'videoError', reason: reason, code: code || 0, w: video.videoWidth || 0, h: video.videoHeight || 0, t: Math.round(video.currentTime || 0) };
    stopVideo();
    idle.classList.remove('hidden');
    broadcastAll(info);
  }

  function checkPicture() {
    if (!videoShown || videoReported) return;
    // Le temps avance mais aucune image n'est décodée : format que le téléviseur ne sait pas afficher.
    if ((video.currentTime || 0) > 2 && !video.videoWidth) videoFailed('noPicture');
  }

  function startVideo(data) {
    videoStarted = false;
    videoReported = false;
    clearTimeout(videoWatch);
    videoWatch = setTimeout(function () {
      videoWatch = null;
      if (!videoShown || videoReported) return;
      if (!videoStarted) videoFailed('noStart');
      else checkPicture();
    }, NO_START_MS);
    // Version 10 : la vidéo muette est arrêtée le temps de la vraie vidéo (avec ou sans le son).
    stopAwakeVideo();
    // Version 9 : cadre photo « Les lire sans le son » — jamais de son (le téléphone le demande avec la vidéo).
    video.muted = data.muted === true;
    serial++;
    stopAnimations();
    clearPhotos();
    idle.classList.add('hidden');
    videoShown = true;
    setTurns(videoRot, data.turns || 0, true);
    videoBox.classList.add('shown');
    spinOn(data);
    setInfo(data.date, data.place, typeof data.info === 'boolean' ? data.info : undefined);
    now = { kind: 'video', date: data.date, place: data.place, slide: false };
    tellNow();
  }

  video.addEventListener('playing', function () { videoStarted = true; spinOff(); paused.classList.remove('shown'); active(); flashClock(); });
  // Version 10 : le rond part dès que l'image avance, même si l'événement « playing » s'est perdu.
  video.addEventListener('timeupdate', function () {
    if (!videoShown) return;
    if (!video.paused && (video.currentTime || 0) > 0 && !videoStarted) { videoStarted = true; spinOff(); }
    checkPicture();
  });
  video.addEventListener('error', function () {
    var err = video.error;
    videoFailed('error', err ? err.code : 0);
  });
  video.addEventListener('waiting', function () { if (videoShown) spinner.classList.add('shown'); });
  // En pause : le signe « pause », le nom de l'application et la position restent affichés (règles de Google Cast).
  video.addEventListener('pause', function () {
    if (!videoShown || video.ended) return;
    active();
    drawClock();
    clearTimeout(clockTimer);
    clock.classList.add('shown');
    paused.classList.add('shown');
  });
  video.addEventListener('seeking', flashClock);
  video.addEventListener('seeked', flashClock);
  video.addEventListener('timeupdate', function () { if (clock.classList.contains('shown')) drawClock(); });
  video.addEventListener('ended', function () { clock.classList.remove('shown'); paused.classList.remove('shown'); active(); });

  // ------------------------------------------------------------------ protection de l'écran et inactivité
  //
  // Règles de Google Cast : rien de fixe trop longtemps à l'écran, et un lecteur qui ne sert plus se ferme.
  //  - écran d'attente : le logo change de place toutes les 45 secondes ; après 5 minutes sans rien, le lecteur se ferme ;
  //  - photo ou vidéo en pause, sans aucune commande : après 5 minutes, l'image s'assombrit et bouge très lentement ; après 20 minutes,
  //    retour à l'écran d'attente (puis fermeture 5 minutes plus tard).
  // Une vidéo en lecture ou un diaporama (chaque photo est une commande) ne sont jamais concernés.

  var DRIFT_MS = 45000, SAVER_MS = 5 * 60000, STILL_MS = 20 * 60000, IDLE_MS = 5 * 60000;
  var lastActive = Date.now();
  var saver = false;

  function active() {
    lastActive = Date.now();
    if (saver) { saver = false; stage.classList.remove('saver'); }
  }

  function broadcast(message) {
    try { context.sendCustomMessage(NS, undefined, message); } catch (e) { /* plus aucun téléphone */ }
  }

  function toIdle() {
    stopCountdown();
    musicStop();
    stopVideo();
    clearPhotos();
    setInfo('', '');
    idle.classList.remove('hidden');
    active();
    now = { kind: '' };
    tellNow();
  }

  function watch() {
    if (videoShown && !video.paused && !video.ended) { active(); return; }
    var still = Date.now() - lastActive;
    if (hasPhoto || videoShown) {
      if (still >= STILL_MS) {
        toIdle();
        broadcast({ type: 'idled', minutes: Math.round(STILL_MS / 60000) });
      } else if (still >= SAVER_MS && !saver) {
        saver = true;
        stage.classList.add('saver');
      }
    } else if (still >= IDLE_MS) {
      broadcast({ type: 'bye', reason: 'idle' });
      setTimeout(function () {
        try { context.stop(); } catch (e) { window.close(); }
      }, 400);
    }
  }

  function driftIdle() {
    var x = (Math.random() * 56 - 28).toFixed(1), y = (Math.random() * 44 - 22).toFixed(1);
    idle.style.transform = 'translate(' + x + 'vw,' + y + 'vh)';
  }

  setInterval(driftIdle, DRIFT_MS);

  // ------------------------------------------------------------------ compte à rebours (fin d'une vidéo)
  //
  // Le téléphone donne la durée et la phrase (dans la langue de l'application, avec « {s} » à la place des secondes) ; c'est lui qui
  // déconnecte à la fin. Ici, on ne fait que l'écrire, discrètement, en bas de l'écran.

  var countTimer = null;

  function stopCountdown() {
    clearInterval(countTimer);
    countTimer = null;
    countdown.classList.remove('shown');
  }

  function startCountdown(seconds, text) {
    stopCountdown();
    var left = Math.max(0, seconds | 0);
    if (!left) return;
    var draw = function () { countdown.textContent = String(text || '{s}').replace('{s}', left); };
    draw();
    countdown.classList.add('shown');
    countTimer = setInterval(function () {
      left--;
      if (left <= 0) { stopCountdown(); return; }
      draw();
    }, 1000);
  }

  // ------------------------------------------------------------------ télécommande du téléviseur (version 5)
  //
  // Boîtier Chromecast avec Google TV, téléviseurs avec Google TV ou Android TV intégré : quand l'appareil transmet les touches de sa
  // télécommande à la page, elles commandent le lecteur. S'il n'en transmet aucune, rien ne change.
  //   OK : pause ou reprise · gauche / droite : photo précédente / suivante (diaporama), ou −/+ 10 s (vidéo)
  //   haut / bas : afficher / masquer la date et le lieu · Retour : arrêter et revenir à l'écran d'attente
  // Les photos sont tenues par le téléphone : « précédent », « suivant », « lecture / pause » et « arrêter » lui sont demandés.
  // Chaque touche est annoncée aux téléphones (pour leur journal), sans rien d'autre que son nom.

  var KEY_NAMES = {
    Enter: 'ok', ' ': 'ok', ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down',
    Backspace: 'back', Escape: 'back', GoBack: 'back', BrowserBack: 'back',
    MediaPlayPause: 'playpause', MediaPlay: 'play', MediaPause: 'pause',
    MediaTrackNext: 'next', MediaTrackPrevious: 'prev', MediaFastForward: 'forward', MediaRewind: 'rewind'
  };
  var KEY_CODES = {
    13: 'ok', 32: 'ok', 37: 'left', 39: 'right', 38: 'up', 40: 'down', 8: 'back', 27: 'back', 461: 'back', 10009: 'back',
    179: 'playpause', 415: 'play', 19: 'pause', 176: 'next', 177: 'prev', 417: 'forward', 412: 'rewind', 228: 'forward', 227: 'rewind'
  };

  function askPhones(cmd) {
    broadcastAll({ type: 'remote', cmd: cmd, from: 'tv' });
  }

  function seekBy(seconds) {
    var d = video.duration;
    var t = Math.max(0, video.currentTime + seconds);
    if (isFinite(d) && d > 0) t = Math.min(d, t);
    try { playerManager.seek(t); } catch (e) { video.currentTime = t; }
  }

  function onKey(event) {
    var name = KEY_NAMES[event.key] || KEY_CODES[event.keyCode];
    if (!name) return;
    active();
    var did = '';
    switch (name) {
      case 'ok':
        if (videoShown) {
          if (video.paused) { try { playerManager.play(); } catch (e) { video.play(); } did = 'play'; }
          else { try { playerManager.pause(); } catch (e) { video.pause(); } did = 'pause'; }
        } else if (hasPhoto) { askPhones('toggle'); did = 'toggle'; }
        break;
      case 'playpause':
      case 'play':
      case 'pause':
        // Pour une vidéo, la bibliothèque de Google traite elle-même ces touches : on ne les double pas.
        if (!videoShown && hasPhoto) { askPhones('toggle'); did = 'toggle'; }
        break;
      case 'left':
      case 'right':
        if (videoShown) { seekBy(name === 'left' ? -10 : 10); did = name === 'left' ? '-10s' : '+10s'; }
        else if (hasPhoto) { askPhones(name === 'left' ? 'prev' : 'next'); did = name === 'left' ? 'prev' : 'next'; }
        break;
      case 'prev':
      case 'next':
        if (hasPhoto || videoShown) { askPhones(name); did = name; }
        break;
      case 'rewind':
      case 'forward':
        if (videoShown) { seekBy(name === 'rewind' ? -10 : 10); did = name === 'rewind' ? '-10s' : '+10s'; }
        break;
      case 'up':
      case 'down':
        showInfo = name === 'up';
        info.classList.toggle('shown', showInfo && !!(infoDate.textContent || infoPlace.textContent));
        broadcastAll({ type: 'infoChanged', show: showInfo });
        did = showInfo ? 'info-on' : 'info-off';
        break;
      case 'back':
        // Sur l'écran d'attente, la touche est laissée au téléviseur (il quitte le lecteur).
        if (hasPhoto || videoShown) { askPhones('stop'); toIdle(); did = 'idle'; }
        break;
    }
    broadcastAll({ type: 'key', key: name, did: did });
    if (did) { try { event.preventDefault(); } catch (e) { /* touche du système */ } }
  }

  document.addEventListener('keydown', onKey);

  // ------------------------------------------------------------------ musique (version 12)
  //
  // Le téléphone donne la liste des morceaux (adresses de son petit serveur, dans l'ordre où les jouer), le volume, puis « pause »,
  // « reprise », « arrêt ». Ici, on ne fait que jouer : fondu de 2 s au début et à la fin de chaque morceau, et pour se taire ou
  // reprendre ; la liste tourne en boucle. Jamais de musique en mode cadre photo : le téléphone n'en envoie pas. Aucune donnée gardée.

  var music = $('music');
  var musicList = [], musicAt = 0, musicVolume = 0.6, musicGain = 0, musicWanted = false, musicTimer = null, musicSender = null;
  var FADE_MS = 2000, STEP_MS = 100;

  function musicEnvelope() {
    var d = music.duration, t = music.currentTime;
    if (!d || !isFinite(d)) return 1;
    return Math.max(0, Math.min(1, t * 1000 / FADE_MS, (d - t) * 1000 / FADE_MS));
  }

  function musicTick() {
    var step = STEP_MS / FADE_MS;
    musicGain = musicWanted ? Math.min(1, musicGain + step) : Math.max(0, musicGain - step);
    try { music.volume = Math.max(0, Math.min(1, musicVolume * musicGain * musicEnvelope())); } catch (e) { /* valeur refusée */ }
    if (!musicWanted && musicGain <= 0) {
      try { music.pause(); } catch (e) { /* déjà en pause */ }
      clearInterval(musicTimer);
      musicTimer = null;
    }
  }

  function musicRun() {
    if (!musicTimer) musicTimer = setInterval(musicTick, STEP_MS);
  }

  function musicPlay() {
    var p = music.play();
    if (p && p.catch) p.catch(function () { musicFailed('lecture refusée'); });
  }

  function musicOpen(i) {
    if (!musicList.length) return;
    musicAt = i % musicList.length;
    music.src = musicList[musicAt];
    music.volume = 0;
    if (musicWanted) musicPlay();
  }

  function musicFailed(why) {
    musicWanted = false;
    musicGain = 0;
    try { music.pause(); } catch (e) { /* rien */ }
    music.removeAttribute('src');
    musicList = [];
    var to = musicSender;
    if (to) send(to, { type: 'musicError', reason: String(why || '') });
  }

  function musicStop() {
    musicWanted = false;
    musicRun();
    setTimeout(function () {
      if (musicWanted) return;
      try { music.pause(); } catch (e) { /* rien */ }
      music.removeAttribute('src');
      musicList = [];
    }, FADE_MS + 200);
  }

  music.addEventListener('ended', function () { if (musicList.length) musicOpen(musicAt + 1); });
  music.addEventListener('error', function () { if (musicList.length) musicFailed('fichier illisible'); });

  function onMusic(m, senderId) {
    var action = String(m.action || '');
    if (typeof m.volume === 'number') musicVolume = Math.max(0, Math.min(1, m.volume));
    if (action === 'play' && m.urls && m.urls.length) {
      musicSender = senderId;
      musicList = m.urls.map(String);
      musicWanted = m.audible !== false;
      musicGain = 0;
      musicOpen(0);
      musicRun();
    } else if (action === 'pause') {
      musicWanted = false;
      musicRun();
    } else if (action === 'resume') {
      if (!musicList.length) return;
      musicWanted = true;
      musicPlay();
      musicRun();
    } else if (action === 'stop') {
      musicStop();
    }
    send(senderId, { type: 'ack', of: 'music', action: action, playing: musicWanted, tracks: musicList.length });
  }

  // ------------------------------------------------------------------ messages du téléphone

  // Version 11 — seules les vraies commandes comptent comme une activité. Avant, tout message en était une, y compris le signe de vie
  // que le téléphone envoie toutes les 20 secondes : l'image n'était plus jamais assombrie après 5 minutes, l'écran d'attente ne venait
  // plus après 20 minutes et le lecteur ne se fermait plus tant qu'un téléphone restait connecté.
  var COMMANDS = { photo: true, rotate: true, info: true, countdown: true, remote: true, clear: true, music: true };

  function onMessage(event) {
    var m = event.data || {};
    if (COMMANDS[m.type]) active();
    // Ce téléphone parle sur notre canal : c'est un téléphone D'Labox.
    var known = countSenders();
    if (event.senderId) ours[event.senderId] = Date.now();
    if (countSenders() !== known) tellSenders();
    switch (m.type) {
      case 'photo':
        stopCountdown();
        if (m.url) showPhoto(m, event.senderId);
        break;
      case 'countdown':
        startCountdown(m.seconds, m.text);
        send(event.senderId, { type: 'ack', of: 'countdown', seconds: m.seconds | 0 });
        break;
      case 'rotate':
        if (videoShown) setTurns(videoRot, m.turns || 0, false);
        else if (hasPhoto) {
          var shownNow = parts(layers[top]);
          setTurns(shownNow.rot, m.turns || 0, false);
          if (shownNow.layer._img) drawBackdrop(shownNow, shownNow.layer._img, m.turns || 0, shownNow.layer._blur);
        }
        send(event.senderId, { type: 'ack', of: 'rotate', turns: m.turns | 0 });
        break;
      case 'info':
        showInfo = !!m.show;
        info.classList.toggle('shown', showInfo && !!(infoDate.textContent || infoPlace.textContent));
        send(event.senderId, { type: 'ack', of: 'info', show: showInfo });
        break;
      case 'awake':
        // Version 7 : le téléphone dit que le diaporama est fini (ou commence) ; l'écran n'est plus gardé allumé.
        if (m.on === false) setAwake(false);
        else { awakeUntil = Date.now() + 120000; setAwake(true); }
        break;
      case 'preload':
        preload(m.url);
        break;
      case 'clear':
        stopCountdown();
        musicStop();
        stopVideo();
        clearPhotos();
        setInfo('', '');
        idle.classList.remove('hidden');
        break;
      case 'hello':
        send(event.senderId, { type: 'ready', version: VERSION, visible: isVisible(), kind: now.kind, date: now.date || '', place: now.place || '', slide: !!now.slide });
        send(event.senderId, { type: 'senders', n: countSenders(), ours: true });
        break;
      case 'ping':
        // Signe de vie du téléphone (toutes les 20 s) ; la réponse dit si le lecteur est toujours à l'écran.
        send(event.senderId, { type: 'pong', visible: isVisible(), n: countSenders(), ours: true, awake: awakeOn ? awakeMethods() : '' });
        break;
      case 'remote':
        // Plusieurs téléphones : la commande d'un téléphone (précédent, suivant, lecture / pause) est passée aux autres ; celui qui
        // tient la liste des photos l'exécute.
        try {
          context.getSenders().forEach(function (s) {
            if (s.id !== event.senderId) send(s.id, { type: 'remote', cmd: String(m.cmd || '') });
          });
        } catch (e) { /* personne d'autre */ }
        break;
      case 'music':
        // Version 12 : la musique du diaporama et du film des Souvenirs.
        onMusic(m, event.senderId);
        break;
      default:
        break;
    }
  }

  // ------------------------------------------------------------------ démarrage

  // Page ouverte dans un navigateur ordinaire : seulement l'écran d'attente.
  if (!window.cast || !cast.framework) { idle.classList.add('ready'); return; }

  context = cast.framework.CastReceiverContext.getInstance();
  playerManager = context.getPlayerManager();
  playerManager.setMediaElement(video);

  playerManager.setMessageInterceptor(cast.framework.messages.MessageType.LOAD, function (request) {
    var data = (request.media && request.media.customData && request.media.customData.dlabox) || {};
    stopCountdown();
    active();
    startVideo(data);
    return request;
  });

  context.addCustomMessageListener(NS, onMessage);

  // Aucun journal sur le téléviseur : ni le lecteur ni la bibliothèque de Google n'y écrivent (aucune donnée personnelle possible).
  try { context.setLoggerLevel(cast.framework.LoggerLevel.NONE); } catch (e) { /* ancienne bibliothèque */ }

  setInterval(watch, 15000);

  // Plus aucun téléphone connecté : le lecteur se ferme, le téléviseur revient à son écran d'accueil.
  var lonely = null;
  context.addEventListener(cast.framework.system.EventType.SENDER_DISCONNECTED, function () {
    if (context.getSenders().length === 0) { window.close(); return; }
    tellSenders();
    // Il reste des connexions, mais plus aucun téléphone D'Labox : le lecteur se ferme après un court délai (une reconnexion l'annule).
    if (countSenders() === 0 && !lonely) {
      lonely = setTimeout(function () {
        lonely = null;
        if (countSenders() > 0) return;
        try { context.stop(); } catch (e) { window.close(); }
      }, 15000);
    }
  });
  // Un téléphone de plus : il se fera connaître par son premier message sur notre canal.
  context.addEventListener(cast.framework.system.EventType.SENDER_CONNECTED, function () { tellSenders(); });

  // Version 6 — le lecteur n'est plus à l'écran (touche Accueil, autre application lancée sur le téléviseur) : il se ferme proprement
  // après un court délai, en prévenant les téléphones. Resté en arrière-plan, il recevait les photos sans jamais les afficher.
  var hiddenTimer = null;
  function onVisibility() {
    if (isVisible()) { clearTimeout(hiddenTimer); hiddenTimer = null; return; }
    if (hiddenTimer) return;
    hiddenTimer = setTimeout(function () {
      hiddenTimer = null;
      if (isVisible()) return;
      broadcastAll({ type: 'bye', reason: 'hidden', awake: awakeOn ? awakeMethods() : '' });
      setTimeout(function () { try { context.stop(); } catch (e) { window.close(); } }, 400);
    }, 8000);
  }
  document.addEventListener('visibilitychange', onVisibility);
  try {
    context.addEventListener(cast.framework.system.EventType.VISIBILITY_CHANGED, function (e) {
      cafVisible = !(e && e.isVisible === false);
      onVisibility();
    });
  } catch (e) { /* ancienne bibliothèque : l'état de la page suffit */ }

  var options = new cast.framework.CastReceiverOptions();
  options.customNamespaces = {};
  options.customNamespaces[NS] = cast.framework.system.MessageType.JSON;
  // Une photo affichée n'est pas une « lecture » pour le Chromecast : sans cela, il fermerait le lecteur au bout de quelques minutes.
  // L'inactivité est gérée ici (voir « protection de l'écran et inactivité »).
  options.disableIdleTimeout = true;
  // Pendant le lancement : le logo et un rond de chargement ; il s'efface quand le lecteur est prêt.
  context.addEventListener(cast.framework.system.EventType.READY, function () { idle.classList.add('ready'); });
  context.start(options);
})();
