(function () {
  'use strict';

  var TOKEN_KEY = 'otd_token';

  var ACTION_DOMAINS = { script: true, scene: true, button: true, input_button: true };

  var CONDITIONS = {
    'clear-night': '🌙 Ясно',
    sunny: '☀️ Солнечно',
    partlycloudy: '⛅ Переменная облачность',
    cloudy: '☁️ Облачно',
    rainy: '🌧️ Дождь',
    pouring: '🌧️ Ливень',
    snowy: '❄️ Снег',
    'snowy-rainy': '🌨️ Снег с дождём',
    fog: '🌫️ Туман',
    hail: '🌨️ Град',
    lightning: '⚡ Гроза',
    'lightning-rainy': '⛈️ Гроза с дождём',
    windy: '💨 Ветрено',
    'windy-variant': '💨 Ветрено',
    exceptional: '⚠️ Аномалия'
  };

  var token = '';
  try {
    token = localStorage.getItem(TOKEN_KEY) || '';
  } catch (e) {
    token = '';
  }

  var m = /[?&]t=([^&]+)/.exec(location.search);
  if (m) {
    token = decodeURIComponent(m[1]);
    try {
      localStorage.setItem(TOKEN_KEY, token);
    } catch (e) {
      /* ignore */
    }
  }

  var grid = document.getElementById('grid');
  var dot = document.getElementById('status');
  var toastEl = document.getElementById('toast');
  var promptBadge = document.getElementById('prompts-badge');
  var promptCount = document.getElementById('prompts-count');

  var cfg = null;
  var states = {};
  var tiles = [];
  var es = null;
  var lastEvent = Date.now();
  var reloading = false;
  var noTokenShown = false;
  var camTimers = [];

  var promptItems = [];
  var promptKnown = {};
  var promptDismissed = {};
  var promptShown = '';
  var promptBusy = false;
  var promptAnswers = {};
  var audioCtx = null;
  var audioReady = false;

  function api(path, opts) {
    opts = opts || {};
    opts.headers = opts.headers || {};
    opts.headers['X-Dash-Token'] = token;
    return fetch(path, opts);
  }

  function pad(n) {
    return n < 10 ? '0' + n : '' + n;
  }

  function parseHM(s) {
    var m = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(String(s || ''));
    if (!m) {
      return null;
    }
    return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  }

  function timeIsDark(c) {
    var now = new Date();
    var mins = now.getHours() * 60 + now.getMinutes();
    var d = parseHM(c.theme_dark_from);
    var l = parseHM(c.theme_light_from);
    if (d === null) {
      d = 21 * 60;
    }
    if (l === null) {
      l = 7 * 60;
    }
    if (d === l) {
      return false;
    }
    if (d < l) {
      return mins >= d && mins < l;
    }
    return mins >= d || mins < l;
  }

  function effectiveTheme(c) {
    if (!c) {
      return 'dark';
    }
    if (c.theme_mode === 'time') {
      return timeIsDark(c) ? 'dark' : 'light';
    }
    return c.theme === 'light' ? 'light' : 'dark';
  }

  function relTime(iso) {
    if (!iso) {
      return '';
    }
    var t = Date.parse(iso);
    if (isNaN(t)) {
      return '';
    }
    var s = Math.round((Date.now() - t) / 1000);
    if (s < 60) {
      return 'только что';
    }
    if (s < 3600) {
      return Math.round(s / 60) + ' мин назад';
    }
    if (s < 86400) {
      return Math.round(s / 3600) + ' ч назад';
    }
    return Math.round(s / 86400) + ' дн назад';
  }

  function defaultService(entity, st) {
    var domain = (entity || '').split('.')[0];
    if (domain === 'script' || domain === 'scene') {
      return 'turn_on';
    }
    if (domain === 'button' || domain === 'input_button') {
      return 'press';
    }
    if (domain === 'cover') {
      return st && (st.state === 'open' || st.state === 'opening') ? 'close_cover' : 'open_cover';
    }
    return 'toggle';
  }

  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    setTimeout(function () {
      toastEl.classList.remove('show');
    }, 2500);
  }

  function entityState(id) {
    return states[id] || null;
  }

  function friendly(w) {
    if (w.name) {
      return w.name;
    }
    var st = entityState(w.entity);
    if (st && st.attributes && st.attributes.friendly_name) {
      return String(st.attributes.friendly_name);
    }
    return w.entity || w.type;
  }

  function isOn(state) {
    return (
      state === 'on' ||
      state === 'open' ||
      state === 'opening' ||
      state === 'playing' ||
      state === 'heat' ||
      state === 'cool' ||
      state === 'home'
    );
  }

  function buildTile(w) {
    var node = document.createElement('div');
    node.className = 'tile t-' + w.type;
    var tracks = (cfg.columns || 6) * 2;
    var span = Math.max(1, Math.min(tracks, Math.round((w.w || 1) * 2)));
    var x = w.x || 0;
    if (x + span > tracks) {
      x = Math.max(0, tracks - span);
    }
    node.style.gridColumn = x + 1 + ' / span ' + span;
    node.style.gridRow = (w.y || 0) + 1 + ' / span ' + Math.min(6, w.h || 1);

    if (w.type === 'spacer') {
      return node;
    }

    if (w.type === 'iframe') {
      var frame = document.createElement('iframe');
      frame.className = 'frame';
      frame.src = w.url || '';
      frame.setAttribute('sandbox', w.sandbox || 'allow-scripts allow-forms allow-popups');
      frame.setAttribute('referrerpolicy', 'no-referrer');
      frame.setAttribute('loading', 'lazy');
      var fname = document.createElement('div');
      fname.className = 'name';
      fname.textContent = w.name || 'Страница';
      var fbtn = document.createElement('button');
      fbtn.className = 'frame-open';
      fbtn.type = 'button';
      fbtn.textContent = '\u2922';
      fbtn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        openFrame(w);
      });
      node.appendChild(frame);
      node.appendChild(fname);
      node.appendChild(fbtn);
      return node;
    }

    if (w.type === 'clock') {
      var cn = document.createElement('div');
      cn.className = 'name';
      cn.textContent = w.name || '';
      var cv = document.createElement('div');
      cv.className = 'value time';
      var cd = document.createElement('div');
      cd.className = 'date';
      node.appendChild(cn);
      node.appendChild(cv);
      node.appendChild(cd);
      startClock(node);
      return node;
    }

    if (w.type === 'weather') {
      var wn = document.createElement('div');
      wn.className = 'name';
      wn.textContent = friendly(w);
      var wv = document.createElement('div');
      wv.className = 'value';
      wv.textContent = '—';
      var ws = document.createElement('div');
      ws.className = 'sub';
      node.appendChild(wn);
      node.appendChild(wv);
      node.appendChild(ws);
      return node;
    }

    if (w.type === 'alerts') {
      var an = document.createElement('div');
      an.className = 'name';
      an.textContent = w.name || 'Алерты';
      var abox = document.createElement('div');
      abox.className = 'alerts';
      node.appendChild(an);
      node.appendChild(abox);
      return node;
    }

    if (w.type === 'camera') {
      var img = document.createElement('img');
      img.className = 'cam';
      img.alt = '';
      var camName = document.createElement('div');
      camName.className = 'cam-name';
      camName.textContent = friendly(w);
      node.appendChild(img);
      node.appendChild(camName);
      startCamera(node, w);
      node.addEventListener('click', function () {
        node.classList.toggle('cam-full');
      });
      return node;
    }

    if (w.type === 'rss') {
      var rh = document.createElement('div');
      rh.className = 'name';
      rh.textContent = w.name || 'News';
      var list = document.createElement('div');
      list.className = 'rss';
      node.appendChild(rh);
      node.appendChild(list);
      loadFeed(node, w);
      return node;
    }

    var domain = (w.entity || '').split('.')[0];
    var isAction = !!ACTION_DOMAINS[domain];
    if (isAction) {
      node.classList.add('is-action');
    }

    var n = document.createElement('div');
    n.className = 'name';
    n.textContent = friendly(w);

    var v = document.createElement('div');
    v.className = 'value';
    v.textContent = '—';

    var sub = document.createElement('div');
    sub.className = 'sub';

    node.appendChild(n);
    node.appendChild(v);
    node.appendChild(sub);

    if (isAction) {
      node.addEventListener('click', function () {
        act(w.entity, defaultService(w.entity, entityState(w.entity)));
      });
    } else if (w.type === 'entity' && w.entity) {
      node.addEventListener('click', function () {
        toggle(w);
      });
    }
    return node;
  }

  function paint(node, w, st) {
    var valueEl = node.querySelector('.value');
    var subEl = node.querySelector('.sub');
    var nameEl = node.querySelector('.name') || node.querySelector('.cam-name');
    if (nameEl && !w.name) {
      nameEl.textContent = friendly(w);
    }
    if (!valueEl) {
      return;
    }
    if (!st) {
      valueEl.textContent = '—';
      node.classList.remove('active');
      if (subEl) {
        subEl.textContent = 'нет данных';
      }
      return;
    }

    if (w.type === 'weather') {
      var a = st.attributes || {};
      var temp = a.temperature;
      valueEl.textContent = temp != null ? Math.round(temp) + '°' : '—';
      var parts = [CONDITIONS[st.state] || st.state];
      if (a.humidity != null) {
        parts.push(a.humidity + '%');
      }
      if (a.wind_speed != null) {
        parts.push(a.wind_speed + ' ' + (a.wind_speed_unit || ''));
      }
      if (subEl) {
        subEl.textContent = parts.join(' · ');
      }
      node.classList.remove('active');
      return;
    }

    var v = st.state;
    var domain = (w.entity || '').split('.')[0];
    var unit = '';
    if (st.attributes && st.attributes.unit_of_measurement) {
      unit = ' ' + String(st.attributes.unit_of_measurement);
    }

    if (ACTION_DOMAINS[domain]) {
      valueEl.textContent = friendly(w) || 'Run';
      node.classList.remove('active');
      if (subEl) {
        subEl.textContent = '';
      }
      return;
    }

    if (w.type === 'sensor') {
      valueEl.textContent = cleanNumber(v, st.attributes) + unit;
      node.classList.remove('active');
      if (subEl) {
        subEl.textContent = '';
      }
      return;
    }

    if (v === 'on') {
      valueEl.textContent = 'On';
    } else if (v === 'off') {
      valueEl.textContent = 'Off';
    } else {
      valueEl.textContent = v;
    }

    if (isOn(v)) {
      node.classList.add('active');
    } else {
      node.classList.remove('active');
    }

    if (subEl) {
      if (v === 'unavailable' || v === 'unknown') {
        subEl.textContent = v;
      } else if (st.attributes && st.attributes.current_temperature != null) {
        subEl.textContent = 'сейчас ' + st.attributes.current_temperature + '°';
      } else {
        subEl.textContent = '';
      }
    }
  }

  function render() {
    for (var c = 0; c < camTimers.length; c++) {
      clearInterval(camTimers[c]);
    }
    camTimers = [];
    grid.innerHTML = '';
    tiles = [];
    var ws = cfg.widgets || [];
    for (var i = 0; i < ws.length; i++) {
      var w = ws[i];
      var node = buildTile(w);
      grid.appendChild(node);
      tiles.push({ w: w, node: node });
      if (w.entity) {
        paint(node, w, entityState(w.entity));
      }
    }
  }

  function applyState(id, st) {
    for (var i = 0; i < tiles.length; i++) {
      if (tiles[i].w.entity === id) {
        paint(tiles[i].node, tiles[i].w, st);
      }
    }
  }

  function toggle(w) {
    var st = entityState(w.entity);
    act(w.entity, defaultService(w.entity, st));
  }

  function act(id, service) {
    api('api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entity_id: id, service: service })
    })
      .then(function (r) {
        if (!r.ok) {
          toast('Не удалось выполнить');
        }
      })
      .catch(function () {
        toast('Не удалось выполнить');
      });
  }

  function loadAlerts() {
    for (var i = 0; i < tiles.length; i++) {
      if (tiles[i].w.type === 'alerts') {
        fetchAlerts(tiles[i]);
      }
    }
  }

  function fetchAlerts(t) {
    api('api/alerts?id=' + encodeURIComponent(t.w.id))
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (d) {
        if (d) {
          renderAlerts(t.node, d);
        }
      })
      .catch(function () {});
  }

  function alertRow(text, level) {
    var row = document.createElement('div');
    row.className = 'alert-item';
    var dot = document.createElement('span');
    dot.className = 'alert-dot ' + level;
    var txt = document.createElement('span');
    txt.className = 'alert-text';
    txt.textContent = text;
    row.appendChild(dot);
    row.appendChild(txt);
    return row;
  }

  function renderAlerts(node, d) {
    var box = node.querySelector('.alerts');
    if (!box) {
      return;
    }
    box.innerHTML = '';
    var items = d.items || [];
    if (!items.length) {
      box.appendChild(alertRow('Всё спокойно', 'ok'));
      return;
    }
    for (var i = 0; i < items.length; i++) {
      box.appendChild(alertRow(items[i].text, items[i].level || 'warn'));
    }
    if (d.more) {
      box.appendChild(alertRow('+ ещё ' + d.more, 'more'));
    }
  }

  function loadStates() {    return api('api/state')
      .then(function (r) {
        return r.ok ? r.json() : {};
      })
      .then(function (map) {
        states = map || {};
        for (var i = 0; i < tiles.length; i++) {
          var t = tiles[i];
          if (t.w.entity) {
            paint(t.node, t.w, states[t.w.entity]);
          }
        }
      })
      .catch(function () {});
  }

  // ---- iframe tiles -----------------------------------------------------

  function frameSandbox(w) {
    return w.sandbox || 'allow-scripts allow-forms allow-popups';
  }

  function openFrame(w) {
    var old = document.querySelector('.frame-overlay');
    if (old && old.parentNode) {
      old.parentNode.removeChild(old);
    }
    var overlay = document.createElement('div');
    overlay.className = 'frame-overlay';
    var bar = document.createElement('div');
    bar.className = 'frame-bar';
    var title = document.createElement('div');
    title.className = 'frame-title';
    title.textContent = w.name || 'Страница';
    var open = document.createElement('a');
    open.className = 'frame-link';
    open.href = w.url || '#';
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    open.textContent = 'В новой вкладке';
    var close = document.createElement('button');
    close.className = 'frame-close';
    close.type = 'button';
    close.textContent = 'Закрыть';
    close.addEventListener('click', function () {
      if (overlay.parentNode) {
        overlay.parentNode.removeChild(overlay);
      }
    });
    bar.appendChild(title);
    bar.appendChild(open);
    bar.appendChild(close);
    var frame = document.createElement('iframe');
    frame.className = 'frame-full';
    frame.src = w.url || '';
    frame.setAttribute('sandbox', frameSandbox(w));
    frame.setAttribute('referrerpolicy', 'no-referrer');
    overlay.appendChild(bar);
    overlay.appendChild(frame);
    document.body.appendChild(overlay);
  }

  // ---- remote prompts ---------------------------------------------------

  function beep() {
    if (!audioCtx) {
      return;
    }
    try {
      var now = audioCtx.currentTime;
      var osc = audioCtx.createOscillator();
      var gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.12, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.25);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.27);
    } catch (e) {
      /* ignore */
    }
  }

  function unlockAudio() {
    if (audioReady) {
      return;
    }
    audioReady = true;
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) {
        return;
      }
      audioCtx = new Ctx();
      if (audioCtx.state === 'suspended' && audioCtx.resume) {
        audioCtx.resume();
      }
    } catch (e) {
      audioCtx = null;
    }
  }

  function updatePromptBadge() {
    if (!promptBadge || !promptCount) {
      return;
    }
    var n = promptItems.length;
    promptCount.textContent = String(n);
    promptBadge.hidden = n === 0;
  }

  function currentPrompt() {
    for (var i = 0; i < promptItems.length; i++) {
      if (!promptDismissed[promptItems[i].id]) {
        return promptItems[i];
      }
    }
    return null;
  }

  function closePromptModal() {
    var o = document.querySelector('.prompt-overlay');
    if (o && o.parentNode) {
      o.parentNode.removeChild(o);
    }
    promptShown = '';
    promptBusy = false;
  }

  function applyPrompts(items) {
    if (!cfg || !cfg.prompts) {
      promptItems = [];
      updatePromptBadge();
      closePromptModal();
      return;
    }
    var list = [];
    var seen = {};
    var fresh = false;
    if (items && items.length) {
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (!it || !it.id || (it.kind !== 'question' && it.kind !== 'permission')) {
          continue;
        }
        if (seen[it.id]) {
          continue;
        }
        seen[it.id] = true;
        list.push(it);
        if (!promptKnown[it.id]) {
          promptKnown[it.id] = true;
          fresh = true;
        }
      }
    }
    var present = {};
    for (var j = 0; j < list.length; j++) {
      present[list[j].id] = true;
    }
    for (var id in promptDismissed) {
      if (!present[id]) {
        delete promptDismissed[id];
      }
    }
    promptItems = list;
    updatePromptBadge();
    if (fresh && cfg.prompts_sound) {
      beep();
    }
    var cur = currentPrompt();
    if (!cur) {
      closePromptModal();
      return;
    }
    if (promptShown !== cur.id) {
      promptAnswers = {};
      renderPrompt(cur);
    }
  }

  function promptEl(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) {
      node.className = cls;
    }
    if (text != null) {
      node.textContent = text;
    }
    return node;
  }

  function renderPrompt(item) {
    closePromptModal();
    promptShown = item.id;
    promptBusy = false;

    var overlay = promptEl('div', 'prompt-overlay');
    var card = promptEl('div', 'prompt-card');
    var head = promptEl('div', 'prompt-head');
    head.appendChild(promptEl('div', 'prompt-title', item.title || 'Запрос'));
    head.appendChild(
      promptEl('div', 'prompt-meta', [item.source, item.session].filter(Boolean).join(' · '))
    );
    card.appendChild(head);

    var scroll = promptEl('div', 'prompt-scroll');
    if (item.context) {
      scroll.appendChild(promptEl('div', 'prompt-context', item.context));
    }
    if (item.body) {
      scroll.appendChild(promptEl('div', 'prompt-body', item.body));
    }

    if (item.kind === 'permission') {
      scroll.appendChild(renderPermission(item));
    } else {
      var fields = item.fields || [];
      for (var i = 0; i < fields.length; i++) {
        scroll.appendChild(renderPromptField(item, fields[i]));
      }
    }
    card.appendChild(scroll);

    var foot = promptEl('div', 'prompt-foot');
    var actionable = false;
    if (item.kind !== 'permission') {
      var inspect = item.fields || [];
      for (var fi = 0; fi < inspect.length; fi++) {
        var inf = inspect[fi];
        if (inf.type === 'boolean' || (inf.options && inf.options.length)) {
          actionable = true;
          break;
        }
      }
    }
    if (item.kind !== 'permission' && actionable) {
      var submit = promptEl('button', 'prompt-primary', 'Ответить');
      submit.type = 'button';
      submit.addEventListener('click', function () {
        submitPrompt(item);
      });
      foot.appendChild(submit);
    }
    var open = promptEl('button', 'prompt-secondary', 'Открыть сессию');
    open.type = 'button';
    open.addEventListener('click', function () {
      focusPrompt(item);
    });
    foot.appendChild(open);
    if (item.link) {
      var br = document.createElement('a');
      br.className = 'prompt-secondary prompt-link';
      br.href = item.link;
      br.target = '_blank';
      br.rel = 'noopener noreferrer';
      br.textContent = 'В браузере';
      foot.appendChild(br);
    }
    var later = promptEl('button', 'prompt-secondary', 'Позже');
    later.type = 'button';
    later.addEventListener('click', function () {
      promptDismissed[item.id] = true;
      closePromptModal();
    });
    foot.appendChild(later);
    card.appendChild(foot);

    overlay.appendChild(card);
    document.body.appendChild(overlay);
  }

  function renderPermission(item) {
    var box = promptEl('div', 'prompt-permission');
    if (item.action) {
      box.appendChild(promptEl('div', 'prompt-action', item.action));
    }
    var resources = item.resources || [];
    if (resources.length) {
      var pre = promptEl('pre', 'prompt-resources', resources.join('\n'));
      box.appendChild(pre);
    }
    var row = promptEl('div', 'prompt-decisions');
    var once = promptEl('button', 'prompt-once', 'Один раз');
    once.type = 'button';
    once.addEventListener('click', function () {
      sendPrompt(item, { choice: 'once' });
    });
    var no = promptEl('button', 'prompt-no', 'Нет');
    no.type = 'button';
    no.addEventListener('click', function () {
      sendPrompt(item, { choice: 'reject' });
    });
    row.appendChild(once);
    row.appendChild(no);
    box.appendChild(row);
    return box;
  }

  function renderPromptField(item, field) {
    var box = promptEl('div', 'prompt-question');
    var title = promptEl('div', 'prompt-q-title', field.title || field.key);
    if (field.required) {
      title.appendChild(promptEl('span', 'prompt-req', ' *'));
    }
    box.appendChild(title);
    if (field.description) {
      box.appendChild(promptEl('div', 'prompt-q-desc', field.description));
    }

    var options = field.options || [];
    if (field.type === 'boolean') {
      options = [
        { value: 'true', label: 'Да' },
        { value: 'false', label: 'Нет' }
      ];
    }
    if (!options.length) {
      box.appendChild(
        promptEl('div', 'prompt-q-note', 'Свободный ответ — в сессии.')
      );
      return box;
    }

    var opts = promptEl('div', 'prompt-options');
    for (var i = 0; i < options.length; i++) {
      (function (opt) {
        var btn = promptEl('button', 'prompt-opt');
        btn.type = 'button';
        btn.appendChild(promptEl('span', 'prompt-opt-label', opt.label || opt.value));
        if (opt.description) {
          btn.appendChild(promptEl('span', 'prompt-opt-desc', opt.description));
        }
        btn.addEventListener('click', function () {
          togglePromptOption(field, opt.value, btn, opts);
        });
        opts.appendChild(btn);
      })(options[i]);
    }
    box.appendChild(opts);
    return box;
  }

  function togglePromptOption(field, value, btn, group) {
    if (field.type === 'multiselect') {
      var arr = promptAnswers[field.key];
      if (!arr || !arr.length) {
        arr = [];
      }
      var idx = arr.indexOf(value);
      if (idx >= 0) {
        arr.splice(idx, 1);
      } else {
        arr.push(value);
      }
      promptAnswers[field.key] = arr;
      btn.classList.toggle('sel');
      return;
    }
    promptAnswers[field.key] = value;
    var kids = group.querySelectorAll('.prompt-opt');
    for (var i = 0; i < kids.length; i++) {
      kids[i].classList.remove('sel');
    }
    btn.classList.add('sel');
  }

  function submitPrompt(item) {
    var fields = item.fields || [];
    for (var i = 0; i < fields.length; i++) {
      var field = fields[i];
      if (!field.required) {
        continue;
      }
      var value = promptAnswers[field.key];
      if (value == null || value === '' || (value.length === 0 && typeof value !== 'string')) {
        toast('Ответьте на все вопросы');
        return;
      }
    }
    sendPrompt(item, { answers: promptAnswers });
  }

  function sendPrompt(item, payload) {
    if (promptBusy) {
      return;
    }
    promptBusy = true;
    payload.id = item.id;
    api('api/prompts/reply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })
      .then(function (r) {
        return r.json().then(function (d) {
          return { ok: r.ok, data: d };
        });
      })
      .then(function (res) {
        if (!res.ok || !res.data || !res.data.ok) {
          throw new Error((res.data && res.data.error) || 'failed');
        }
        removePrompt(item.id);
        closePromptModal();
        toast('Отправлено');
        applyPrompts(promptItems);
      })
      .catch(function () {
        promptBusy = false;
        toast('Не удалось отправить');
      });
  }

  function focusPrompt(item) {
    api('api/prompts/focus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: item.id })
    })
      .then(function (r) {
        return r.json().then(function (d) {
          return { ok: r.ok, data: d };
        });
      })
      .then(function (res) {
        var data = res.data || {};
        if (data.ok) {
          promptDismissed[item.id] = true;
          closePromptModal();
          toast('Открыто');
          return;
        }
        toast(data.url ? 'Не удалось — используйте «В браузере»' : 'Не удалось открыть');
      })
      .catch(function () {
        toast('Не удалось открыть');
      });
  }

  function removePrompt(id) {
    var out = [];
    for (var i = 0; i < promptItems.length; i++) {
      if (promptItems[i].id !== id) {
        out.push(promptItems[i]);
      }
    }
    promptItems = out;
    delete promptDismissed[id];
    updatePromptBadge();
  }

  function loadPrompts() {
    api('api/prompts')
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (d) {
        if (d) {
          applyPrompts(d.items || []);
        }
      })
      .catch(function () {});
  }

  function loadConfig() {
    return api('api/config')
      .then(function (r) {
        if (r.status === 401) {
          showNoToken();
          throw new Error('unauthorized');
        }
        if (!r.ok) {
          throw new Error('config ' + r.status);
        }
        return r.json();
      })
      .then(function (c) {
        cfg = c;
        document.title = c.title || 'Home';
        document.body.className = 'theme-' + effectiveTheme(c);
        grid.style.setProperty('--tracks', (c.columns || 6) * 2);
        render();
        loadAlerts();
        loadPrompts();
        return loadStates().then(function () {
          return true;
        });
      })
      .catch(function (e) {
        if (String(e.message) !== 'unauthorized') {
          toast('Нет связи с сервером');
        }
        return false;
      });
  }

  function connect() {
    if (!token) {
      return;
    }
    if (es) {
      es.close();
    }
    es = new EventSource('api/events' + (token ? '?t=' + encodeURIComponent(token) : ''));
    es.onopen = function () {
      dot.classList.add('on');
      lastEvent = Date.now();
    };
    es.onerror = function () {
      dot.classList.remove('on');
    };
    es.onmessage = function (e) {
      lastEvent = Date.now();
      var d;
      try {
        d = JSON.parse(e.data);
      } catch (err) {
        return;
      }
      if (d.type === 'state' && d.state) {
        states[d.entity_id] = d.state;
        applyState(d.entity_id, d.state);
      } else if (d.type === 'config') {
        loadConfig();
      } else if (d.type === 'prompts') {
        applyPrompts(d.items || []);
      }
    };
  }

  function startCamera(node, w) {
    var img = node.querySelector('.cam');
    if (!img) {
      return;
    }
    var interval = Math.max(1, w.interval || 3) * 1000;
    var busy = false;

    function refresh() {
      if (document.hidden || busy) {
        return;
      }
      busy = true;
      var done = false;
      var timer = setTimeout(function () {
        if (!done) {
          done = true;
          busy = false;
        }
      }, 5000);
      var loader = new Image();
      loader.onload = function () {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);
        img.src = loader.src;
        busy = false;
      };
      loader.onerror = function () {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);
        busy = false;
      };
      loader.src =
        'api/camera?id=' +
        encodeURIComponent(w.id) +
        '&t=' +
        encodeURIComponent(token) +
        '&v=' +
        Date.now();
    }

    refresh();
    camTimers.push(setInterval(refresh, interval));
  }

  function startClock(node) {
    function tick() {
      var d = new Date();
      var t = node.querySelector('.time');
      var dt = node.querySelector('.date');
      if (t) {
        t.textContent = pad(d.getHours()) + ':' + pad(d.getMinutes());
      }
      if (dt) {
        var text = '';
        try {
          text = d.toLocaleDateString(undefined, {
            weekday: 'long',
            day: 'numeric',
            month: 'long'
          });
        } catch (e) {
          text = d.getDate() + '.' + (d.getMonth() + 1) + '.' + d.getFullYear();
        }
        dt.textContent = text;
      }
    }
    tick();
    setInterval(tick, 15000);
  }

  function cleanNumber(value, attrs) {
    var s = String(value == null ? '' : value).trim();
    if (!s || s === 'unknown' || s === 'unavailable') {
      return s;
    }
    var n = Number(s);
    if (!isFinite(n)) {
      return s;
    }
    var p = null;
    if (attrs) {
      if (attrs.suggested_display_precision != null) {
        p = Number(attrs.suggested_display_precision);
      } else if (attrs.accuracy_decimals != null) {
        p = Number(attrs.accuracy_decimals);
      } else if (attrs.display_precision != null) {
        p = Number(attrs.display_precision);
      }
    }
    if (p != null && isFinite(p)) {
      p = Math.max(0, Math.min(6, Math.round(p)));
      return n.toFixed(p);
    }
    // ESPHome/HA often stores float32 as 2.0999999046325. HA frontend hides
    // this with display precision, but the state string keeps the tail.
    var out = n.toFixed(6).replace(/\.?0+$/, '');
    if (out === '-0') {
      out = '0';
    }
    return out;
  }

  function shortDate(s) {
    if (!s) {
      return '';
    }
    var d = new Date(s);
    if (isNaN(d.getTime())) {
      return '';
    }
    return pad(d.getDate()) + '.' + pad(d.getMonth() + 1) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function newsEsc(e) {
    if (e.key === 'Escape') {
      closeNewsModal();
    }
  }

  function closeNewsModal() {
    var o = document.querySelector('.news-overlay');
    if (o && o.parentNode) {
      o.parentNode.removeChild(o);
    }
    document.removeEventListener('keydown', newsEsc);
  }

  function showNewsModal(it, w, idx) {
    closeNewsModal();

    var overlay = document.createElement('div');
    overlay.className = 'news-overlay';
    var modal = document.createElement('div');
    modal.className = 'news-modal';
    var scroll = document.createElement('div');
    scroll.className = 'news-modal-scroll';

    if (it.image) {
      var img = document.createElement('img');
      img.className = 'news-modal-img';
      img.alt = '';
      img.src =
        'api/rss/image?id=' +
        encodeURIComponent(w.id) +
        '&i=' +
        idx +
        '&t=' +
        encodeURIComponent(token);
      img.onerror = function () {
        this.style.display = 'none';
      };
      scroll.appendChild(img);
    }

    var titleText = String(it.title || '');
    if (titleText && titleText !== 'Фото' && titleText !== 'Видео') {
      var h = document.createElement('h2');
      h.className = 'news-modal-title';
      h.textContent = titleText;
      scroll.appendChild(h);
    }

    var meta = document.createElement('div');
    meta.className = 'news-modal-meta';
    meta.textContent = [it.source, shortDate(it.published)].filter(Boolean).join(' · ');
    scroll.appendChild(meta);

    var text = it.content || it.summary || '';
    if (text) {
      var body = document.createElement('div');
      body.className = 'news-modal-body';
      body.textContent = text;
      scroll.appendChild(body);
    }

    var foot = document.createElement('div');
    foot.className = 'news-modal-foot';
    var close = document.createElement('button');
    close.className = 'news-modal-close';
    close.textContent = 'Закрыть';
    close.addEventListener('click', closeNewsModal);
    foot.appendChild(close);

    modal.appendChild(scroll);
    modal.appendChild(foot);
    overlay.appendChild(modal);
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) {
        closeNewsModal();
      }
    });
    document.body.appendChild(overlay);
    document.addEventListener('keydown', newsEsc);
  }

  function loadFeed(node, w) {
    var list = node.querySelector('.rss');
    if (!w.feed) {
      list.textContent = 'лента не задана';
      return;
    }

    function refresh() {
      api('api/rss?id=' + encodeURIComponent(w.id))
        .then(function (r) {
          return r.ok ? r.json() : null;
        })
        .then(function (d) {
          if (!d) {
            return;
          }
          list.innerHTML = '';
          var items = d.items || [];
          list.className = 'rss' + (items.length === 1 ? ' single' : '');
          if (!items.length) {
            list.textContent = 'Пусто';
            return;
          }
          for (var i = 0; i < items.length; i++) {
            var it = items[i];
            var hasImg = !!(w.images && it.image);
            var a = document.createElement('a');
            a.className = 'rss-item' + (hasImg ? ' has-img' : '');
            a.href = it.link || '#';
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.dataset.i = String(i);
            a.addEventListener('click', function (e) {
              e.preventDefault();
              var idx = parseInt(this.dataset.i, 10) || 0;
              showNewsModal(items[idx], w, idx);
            });

            var title = document.createElement('div');
            title.className = 'rss-title';
            title.textContent = it.title || '(без заголовка)';

            var meta = document.createElement('div');
            meta.className = 'rss-meta';
            meta.textContent = [it.source, shortDate(it.published)].filter(Boolean).join(' · ');

            if (hasImg && (it.title === 'Фото' || it.title === 'Видео')) {
              title.style.display = 'none';
            }

            if (hasImg) {
              var img = document.createElement('img');
              img.className = 'rss-img';
              img.alt = '';
              img.src = 'api/rss/image?id=' + encodeURIComponent(w.id) + '&i=' + i + '&t=' + encodeURIComponent(token);
              img.onerror = function () {
                this.style.display = 'none';
              };
              a.appendChild(img);
            }

            var text = document.createElement('div');
            text.className = 'rss-text';
            text.appendChild(title);
            text.appendChild(meta);
            a.appendChild(text);
            list.appendChild(a);
          }
        })
        .catch(function () {});
    }

    refresh();
    setInterval(refresh, 10 * 60 * 1000);
  }

  function showNoToken() {
    if (noTokenShown) {
      return;
    }
    noTokenShown = true;
    var o = document.createElement('div');
    o.className = 'overlay';
    var p = document.createElement('div');
    p.className = 'panel';
    var h = document.createElement('h1');
    h.textContent = 'Нужен токен';
    var t = document.createElement('p');
    t.textContent = 'Откройте админку (панель Old Tablet в Home Assistant) и скопируйте ссылку для планшета. В ссылке должен быть параметр ?t=…';
    p.appendChild(h);
    p.appendChild(t);
    o.appendChild(p);
    document.body.appendChild(o);
  }

  loadConfig().then(function (ok) {
    if (ok) {
      connect();
    }
  });

  setInterval(function () {
    if (!reloading && Date.now() - lastEvent > 300000) {
      reloading = true;
      location.reload();
    }
  }, 30000);

  setInterval(function () {
    var d = new Date();
    if (!reloading && d.getHours() === 4 && d.getMinutes() < 2) {
      reloading = true;
      location.reload();
    }
  }, 60000);

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && cfg && Date.now() - lastEvent > 60000) {
      connect();
      loadStates();
      loadAlerts();
      loadPrompts();
      lastEvent = Date.now();
    }
  });

  document.addEventListener('pointerdown', unlockAudio);
  document.addEventListener('touchstart', unlockAudio);

  if (promptBadge) {
    promptBadge.addEventListener('click', function () {
      if (!promptItems.length) {
        return;
      }
      var item = promptItems[0];
      delete promptDismissed[item.id];
      promptShown = '';
      promptAnswers = {};
      renderPrompt(item);
    });
  }

  setInterval(loadAlerts, 30000);
  setInterval(function () {
    if (cfg && cfg.theme_mode === 'time') {
      document.body.className = 'theme-' + effectiveTheme(cfg);
    }
  }, 60000);
})();
