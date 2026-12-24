import { baseSettings, loadSettings, saveSettings } from '../lib/settings.js';
import { loadEnv } from '../lib/env.js';
import { checkKey, keyStatus, PROVIDERS } from '../lib/apikey.js';
import { detectHardware, resolveProfile } from '../lib/profiles.js';
import { DEFAULT_RELAY_URL } from '../lib/relay.js';
import { toMin, totalMin } from '../lib/schedule.js';
import { HAS_DEBUGGER, ALL_SITES, hasSiteAccess } from '../lib/platform.js';

const API = ['anthropic', 'gemini'];

// One section per sidebar entry. Fields: [path, label, type, extra].
//  type: text | number | range | textarea | check | select | password | time | list | apikey | schedule | test
//  extra: help, wide, options, rows, unit
//    min / max / int – limits of a number (min is 0 unless given)
//    to              – range: the path of its upper value (the field's own path is the lower one)
//    when(v)         – shown only while true; v(path) reads the form
//    check(v)        – an error text when the value does not fit the others, else ''
//    adv             – goes under "Advanced"
const SECTIONS = [
  { id: 'feed', group: 'Setup', title: 'Feed & job', intro: 'Which pages to work on, and what to do on each one.', fields: [
    ['task.source', 'URLs come from', 'select', {
      wide: true,
      options: [['server', 'Server: leads arrive from the server'], ['urls', 'URL list: the pages entered below']],
      help: 'Server leads are handled oldest first. When none are left, the extension waits for new ones.',
    }],
    ['task.feed', 'Page URLs, one per line', 'textarea', { wide: true, rows: 8, when: (v) => v('task.source') === 'urls', help: 'Opened one at a time, in this order. The run ends after the last one. Lines starting with # are skipped.' }],
    ['task.job', 'Job: what to do on each page', 'textarea', { wide: true, rows: 14, help: 'Instructions the AI follows on every page. To restore the default LinkedIn job, clear the box and save.' }],
    ['task.forceAnalyzeEverySec', 'Look again at least every', 'number', { adv: true, min: 10, unit: 'seconds', help: 'Asks the AI even if the screen looks unchanged.' }],
    ['task.changeThreshold', 'Screen change threshold', 'number', { adv: true, max: 255, unit: '0–255', help: 'Lower is more sensitive and makes more AI calls.' }],
    ['task.historyLength', 'Past turns the AI remembers', 'number', { adv: true, min: 1, max: 20, int: true, unit: 'turns' }],
  ] },
  { id: 'messages', group: 'Setup', title: 'First messages', intro: 'Notes sent with connection requests. One is picked at random for each person.', fields: [
    ['messages.sendMode', 'Send mode', 'select', {
      wide: true,
      options: [['review', 'Review: type the note, then pause so I can send it'], ['auto', 'Full auto: click Send without asking']],
      help: 'In Review mode you get a Telegram message. Check the note, click Send on the page, then press Resume in the popup.',
    }],
    ['messages.first', 'Saved messages', 'list', { wide: true, addLabel: 'Add message', help: 'Start each message with “Hi” on its own line. The AI adds the person\'s first name there, so leave some room below LinkedIn\'s 300 characters.' }],
  ] },
  { id: 'analyzer', group: 'Setup', title: 'Analyzer', intro: 'The AI that looks at each screenshot and decides what to do.', fields: [
    ['analyzer.mode', 'Mode', 'select', { wide: true, options: [['bridge', 'Bridge: debug with Claude Code'], ['anthropic', 'Claude API: needs an API key'], ['gemini', 'Gemini API: needs a Google AI Studio key'], ['none', 'None: only watch and notify']] }],
    ['analyzer.apiKey', 'Claude API key', 'apikey', { provider: 'anthropic', when: (v) => v('analyzer.mode') === 'anthropic' }],
    ['analyzer.model', 'Model', 'select', {
      wide: true,
      when: (v) => v('analyzer.mode') === 'anthropic',
      options: [
        ['claude-opus-5-5', 'Claude Opus 5.5 – recommended ($4 / $20 per 1M tokens)'],
        ['claude-sonnet-5-5', 'Claude Sonnet 5.5 – faster, cheaper ($2 / $10)'],
        ['claude-haiku-5-5', 'Claude Haiku 5.5 – cheapest for a busy loop ($0.10 / $0.50)'],
        ['claude-fable-5-1', 'Claude Fable 5.1 – most capable, slowest ($10 / $50)'],
      ],
      help: 'Prices are input / output per 1M tokens.',
    }],
    ['analyzer.geminiKey', 'Gemini API key', 'apikey', { provider: 'gemini', when: (v) => v('analyzer.mode') === 'gemini' }],
    ['analyzer.geminiModel', 'Gemini model', 'select', {
      wide: true,
      when: (v) => v('analyzer.mode') === 'gemini',
      options: [
        ['gemini-3.8-flash', 'Gemini 3.8 Flash – recommended ($0.75 / $3.75; $1.50 / $7.50 from Jan 1, 2027)'],
        ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite – cheapest ($0.30 / $2.50)'],
        ['gemini-4-hydrogen', 'Gemini 4 Hydrogen ($1.50 / $7.50)'],
        ['gemini-4-argon', 'Gemini 4 Argon – most capable ($2 / $10; $4 / $20 from Dec 1, 2026)'],
      ],
      help: 'Prices are input / output (thinking included) per 1M tokens.',
    }],
    ['analyzer.effort', 'Effort', 'select', { when: (v) => API.includes(v('analyzer.mode')), options: [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']], help: 'Low keeps each turn fast and cheap.' }],
    ['analyzer.imageScale', 'Screenshot size for the AI', 'select', {
      when: (v) => v('analyzer.mode') !== 'none',
      options: [['1', 'Full'], ['0.5', '1/2 (about 1/4 of the image cost)'], ['0.333', '1/3 (about 1/9 of the image cost)']],
      help: 'Smaller is cheaper but harder to read. Raise it if clicks miss.',
    }],
    ['analyzer.mirrorToBridge', 'Copy each turn to the bridge', 'check', { adv: true, when: (v) => API.includes(v('analyzer.mode')), help: 'Lets Claude Code watch the run. Harmless if the bridge is off.' }],
    ['analyzer.bridgeUrl', 'Bridge URL', 'text', { when: (v) => v('analyzer.mode') === 'bridge' || (API.includes(v('analyzer.mode')) && v('analyzer.mirrorToBridge')) }],
    ['analyzer.bridgeTimeoutSec', 'Wait for an answer up to', 'number', { min: 10, max: 3600, unit: 'seconds', when: (v) => v('analyzer.mode') === 'bridge' }],
    ['testBridge', 'Test bridge', 'test', { when: (v) => v('analyzer.mode') === 'bridge' }],
  ] },
  { id: 'schedule', group: 'Behaviour', title: 'Schedule', reset: 'schedule', intro: 'When to work each day, and how many connections to send.', fields: [
    ['schedule.enabled', 'Work by the day schedule', 'check', { help: 'When off, the extension works whenever you press Start, with no daily number of connections. Only the work hours under Human behaviour apply. The popup has the same switch.' }],
    ['schedule.intervals', 'Work intervals', 'schedule', { when: (v) => v('schedule.enabled') }],
    ['schedule.dailySends', 'Connections per day', 'number', { int: true, wide: true, when: (v) => v('schedule.enabled'), help: 'Each day gets this number ±2 at random. Work stops until tomorrow once they are sent. 0 means no limit.' }],
    ['schedule.hoursMin', 'Work per day', 'range', {
      to: 'schedule.hoursMax', min: 0.5, max: 23, step: 0.25, unit: 'hours', when: (v) => v('schedule.enabled'),
      check: (v) => (Number(v('schedule.hoursMin')) * 60 < 25 * Number(v('schedule.partsMax')) ? `Too short for ${v('schedule.partsMax')} intervals. Each one lasts at least 25 minutes.` : ''),
    }],
    ['schedule.partsMin', 'Number of intervals', 'range', { to: 'schedule.partsMax', min: 1, max: 12, int: true, when: (v) => v('schedule.enabled') }],
    ['schedule.gapMinMin', 'Pause between intervals', 'range', { to: 'schedule.gapMaxMin', unit: 'minutes', when: (v) => v('schedule.enabled') }],
    ['schedule.dayStart', 'Earliest start', 'time', { when: (v) => v('schedule.enabled') }],
    ['schedule.dayEnd', 'Aim to end by', 'time', { when: (v) => v('schedule.enabled') }],
  ] },
  { id: 'human', group: 'Behaviour', title: 'Human behaviour', reset: 'human', intro: 'Pacing. Each value is picked at random between the two numbers.', fields: [
    ['human.leadBreakMinMin', 'Break between leads', 'range', { to: 'human.leadBreakMaxMin', step: 0.5, unit: 'minutes' }],
    ['human.maxActionsPerHour', 'Most actions per hour', 'number', { min: 1, int: true, unit: 'actions', help: 'The run waits once this is reached.' }],
    ['human.wpmMin', 'Typing speed', 'range', { to: 'human.wpmMax', min: 5, max: 300, unit: 'words/min' }],
    ['human.typoRate', 'Typo rate', 'number', { max: 0.2, step: 0.01, unit: '0–0.2', help: 'Typos are corrected while typing.' }],
    ['human.workStart', 'Work hours start', 'time', { help: 'Used only while the day schedule is off.' }],
    ['human.workEnd', 'Work hours end', 'time', { help: '00:00 to 23:59 means any time.' }],
    ['human.loopMinSec', 'Look at the screen every', 'range', { adv: true, to: 'human.loopMaxSec', min: 1, unit: 'seconds' }],
    ['human.thinkMinMs', 'Think before each action', 'range', { adv: true, to: 'human.thinkMaxMs', unit: 'ms' }],
    ['human.idleMoveChance', 'Idle mouse movement chance', 'number', { adv: true, max: 1, step: 0.01, unit: '0–1' }],
    ['human.idleScrollChance', 'Idle scroll chance', 'number', { adv: true, max: 1, step: 0.01, unit: '0–1' }],
  ] },
  { id: 'telegram', group: 'Notifications', title: 'Telegram', intro: 'Get alerts and daily reports in a Telegram chat.', fields: [
    ['telegram.enabled', 'Send Telegram messages', 'check'],
    ['telegram.botToken', 'Bot token', 'password', { help: 'Create a bot with @BotFather to get one.' }],
    ['telegram.chatId', 'Chat ID', 'text', { help: 'Message your bot, then open api.telegram.org/bot<token>/getUpdates.' }],
    ['testTelegram', 'Send test message', 'test'],
    ['telegram.alerts.newMessage', 'New message', 'check', { when: (v) => v('telegram.enabled'), help: 'Someone wrote to you on LinkedIn.' }],
    ['telegram.alerts.accepted', 'Invitation accepted', 'check', { when: (v) => v('telegram.enabled') }],
    ['telegram.alerts.weeklyLimit', 'Weekly limit reached', 'check', { when: (v) => v('telegram.enabled'), help: 'The run stops, with or without this alert.' }],
    ['telegram.alerts.linkedinError', 'LinkedIn error', 'check', { when: (v) => v('telegram.enabled'), help: 'Premium gone, login page, captcha or error page. The run stops, with or without this alert.' }],
    ['telegram.alerts.extensionError', 'Extension error', 'check', { when: (v) => v('telegram.enabled'), help: 'A crash, API error or failed action. The run stops, with or without this alert.' }],
  ] },
  { id: 'inbox', group: 'Notifications', title: 'Inbox monitor', intro: 'During a run, the AI also checks LinkedIn\'s Messaging panel for new messages and accepted invitations.', fields: [
    ['monitor.inboxEveryMin', 'Check every', 'number', { wide: true, unit: 'minutes', help: '0 turns it off. Not checked while paused.' }],
  ] },
  { id: 'watchers', group: 'Advanced', title: 'Watchers', intro: 'Signs on the page that make the AI look right away.', fields: [
    ['watch.titleBadge', 'Unread counter in the tab title, like “(3)”', 'check'],
    ['watch.notificationApi', 'Web notifications', 'check'],
    ['watch.selectors', 'CSS selectors of new-message markers', 'textarea', { wide: true, rows: 3, help: 'One per line. A new matching element counts as an event.' }],
  ] },
  { id: 'input', group: 'Advanced', title: 'Input & performance', intro: '', fields: [
    ['input.driver', 'Input driver', 'select', {
      wide: true,
      options: [['debugger', 'Debugger: most reliable, shows a browser banner'], ['dom', 'DOM events: no banner, less compatible']],
      help: HAS_DEBUGGER ? 'A change applies at the next Start.' : 'This browser (Firefox) has no debugger API, so DOM events are always used.',
    }],
    ['performance.profile', 'Performance profile', 'select', { wide: true, options: [['auto', 'Detect automatically'], ['low', 'Low-end PC'], ['high', 'High-end PC']], help: 'A change applies at the next Start.' }],
    ['input.showCursor', 'Show a dot where the extension\'s mouse is', 'check'],
    ['debug.verbose', 'Detailed log', 'check'],
  ] },
];

const get = (o, p) => p.split('.').reduce((a, k) => a?.[k], o);
const set = (o, p, v) => {
  const ks = p.split('.');
  const last = ks.pop();
  ks.reduce((a, k) => (a[k] ??= {}), o)[last] = v;
};

const form = document.getElementById('form');
const msg = (t, cls = '') => {
  const el = document.getElementById('msg');
  el.textContent = t;
  el.className = `grow ${cls}`;
};
const make = (tag, className = '', text = '') => {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
};

const FIELDS = []; // { el, inputs, extra, section, err }
const val = (path) => {
  const el = document.getElementById(path);
  return el.type === 'checkbox' ? el.checked : el.value;
};

function makeInput(path, type, extra, label) {
  let input;
  if (type === 'textarea') {
    input = document.createElement('textarea');
    input.rows = extra.rows || 3;
  } else if (type === 'select') {
    input = document.createElement('select');
    for (const [v, l] of extra.options) input.add(new Option(l, v));
  } else if (type === 'list') input = make('div', 'list');
  else {
    input = document.createElement('input');
    input.type = type === 'check' ? 'checkbox' : type;
    if (type === 'number') {
      input.step = extra.step || (extra.int ? 1 : 'any');
      input.min = extra.min ?? 0;
      if (extra.max != null) input.max = extra.max;
    }
  }
  input.dataset.path = path;
  input.dataset.kind = type;
  input.id = path;
  if (label) input.setAttribute('aria-label', label);
  return input;
}

function buildField(section, [path, label, type, extra = {}]) {
  let el;
  const inputs = [];
  if (type === 'apikey') el = keyField(label, extra.provider);
  else if (type === 'schedule') el = scheduleField(label);
  else if (type === 'test') {
    el = make('div', 'field wide row');
    const btn = make('button', '', label);
    btn.type = 'button';
    btn.id = path;
    const out = make('span');
    out.id = `${path}-out`;
    out.setAttribute('role', 'status');
    el.append(btn, out);
  } else {
    el = make('div', `field${extra.wide ? ' wide' : ''}${type === 'check' ? ' check' : ''}`);
    if (type === 'range') {
      el.append(make('div', 'label', label));
      inputs.push(makeInput(path, 'number', extra, `${label}, from`), makeInput(extra.to, 'number', extra, `${label}, to`));
      const row = make('div', 'row range');
      row.append(inputs[0], make('span', 'unit', 'to'), inputs[1]);
      if (extra.unit) row.append(make('span', 'unit', extra.unit));
      el.append(row);
    } else {
      const input = makeInput(path, type, extra);
      inputs.push(input);
      const lab = make('label', '', label);
      lab.htmlFor = path;
      if (type === 'check') {
        lab.prepend(input);
        el.append(lab);
      } else if (type === 'number') {
        const row = make('div', 'row with-unit');
        row.append(input);
        if (extra.unit) row.append(make('span', 'unit', extra.unit));
        el.append(lab, row);
      } else el.append(lab, input);
      if (type === 'list') {
        const add = make('button', '', extra.addLabel || 'Add');
        add.type = 'button';
        add.onclick = () => addListItem(input, '').querySelector('textarea').focus();
        el.append(add);
      }
    }
  }
  const err = make('div', 'err');
  err.id = `${path}-err`;
  el.append(err);
  if (extra.help) el.append(make('div', 'help', extra.help));
  for (const i of inputs) if (i.tagName === 'INPUT') i.setAttribute('aria-describedby', err.id);
  FIELDS.push({ el, inputs, extra, section, err });
  return el;
}

function build() {
  for (const s of SECTIONS) {
    const pane = make('section', 'pane hidden');
    pane.id = `pane-${s.id}`;
    pane.setAttribute('aria-labelledby', `h-${s.id}`);
    const head = make('div', 'pane-head');
    const h2 = make('h2', '', s.title);
    h2.id = `h-${s.id}`;
    head.append(h2);
    if (s.reset) {
      // Loads the defaults for this section's fields only; Save keeps them.
      const btn = make('button', '', 'Use defaults');
      btn.type = 'button';
      btn.onclick = async () => {
        fill(await baseSettings(), `${s.reset}.`);
        formChanged();
      };
      head.append(btn);
    }
    const intro = make('p', 'intro', s.intro);
    intro.id = `intro-${s.id}`;
    const grid = make('div', 'grid');
    const adv = make('details', 'adv');
    const advGrid = make('div', 'grid');
    adv.append(make('summary', '', 'Advanced'), advGrid);
    for (const f of s.fields) (f[3]?.adv ? advGrid : grid).append(buildField(s.id, f));
    pane.append(head, intro, grid);
    if (advGrid.children.length) pane.append(adv);
    form.append(pane);
  }
}

// ---------- sidebar ----------

const NAV = [{ id: 'registration', group: 'Setup', title: 'Registration' }, ...SECTIONS];

function buildNav() {
  const nav = document.getElementById('nav');
  let group = '';
  for (const s of NAV) {
    if (s.group !== group) nav.append(make('div', 'nav-group', (group = s.group)));
    const a = make('a', '', s.title);
    a.href = `#${s.id}`;
    nav.append(a);
  }
  addEventListener('hashchange', showPane);
  showPane();
}

function showPane() {
  const id = NAV.some((s) => `#${s.id}` === location.hash) ? location.hash.slice(1) : NAV[0].id;
  for (const s of NAV) document.getElementById(`pane-${s.id}`).classList.toggle('hidden', s.id !== id);
  for (const a of document.querySelectorAll('#nav a')) {
    if (a.hash === `#${id}`) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  scrollTo(0, 0);
}

// ---------- form state: what is shown, valid, changed ----------

const isHidden = (f) => f.el.classList.contains('hidden');

function applyWhen() {
  for (const f of FIELDS) if (f.extra.when) f.el.classList.toggle('hidden', !f.extra.when(val));
  for (const d of form.querySelectorAll('details.adv')) d.classList.toggle('hidden', !d.querySelector('.field:not(.hidden)'));
}

function inputProblem(el, extra) {
  if (el.dataset.kind === 'time') return el.value ? '' : 'Enter a time.';
  if (el.dataset.kind !== 'number') return '';
  if (el.value === '') return 'Enter a number.';
  const n = Number(el.value);
  const min = extra.min ?? 0;
  if (n < min) return `Must be ${min} or more.`;
  if (extra.max != null && n > extra.max) return `Must be ${extra.max} or less.`;
  if (extra.int && !Number.isInteger(n)) return 'Must be a whole number.';
  return '';
}

// Shows the field's problem, if any, and returns it.
function checkField(f) {
  let text = '';
  for (const el of f.inputs) {
    const p = inputProblem(el, f.extra);
    if (el.tagName === 'INPUT') el.setAttribute('aria-invalid', String(!!p));
    text ||= p;
  }
  if (!text && f.extra.to && Number(f.inputs[0].value) > Number(f.inputs[1].value)) text = 'The first number must not be larger than the second.';
  if (!text && f.extra.check) text = f.extra.check(val);
  f.err.textContent = text;
  return text;
}

// The first visible field with a problem, opened and focused; null when everything can be saved.
function findProblem() {
  const bad = FIELDS.filter((f) => !isHidden(f) && checkField(f));
  if (!bad.length) return null;
  const f = bad[0];
  location.hash = f.section;
  showPane();
  const adv = f.el.closest('details');
  if (adv) adv.open = true;
  (f.inputs.find((i) => i.getAttribute('aria-invalid') === 'true') || f.inputs[0]).focus();
  return bad;
}

const rawValue = (el) => {
  const k = el.dataset.kind;
  if (k === 'list') return JSON.stringify([...el.querySelectorAll('textarea')].map((t) => t.value.trim()).filter(Boolean));
  return k === 'check' ? String(el.checked) : el.value;
};
let saved = {}; // the form as last loaded or saved: path → raw value
const inputsOf = () => [...form.querySelectorAll('[data-path]')];
const isDirty = () => inputsOf().some((el) => rawValue(el) !== saved[el.dataset.path]);

function markSaved() {
  saved = Object.fromEntries(inputsOf().map((el) => [el.dataset.path, rawValue(el)]));
  formChanged('');
}

function formChanged(note) {
  applyWhen();
  for (const f of FIELDS) if (f.err.textContent) checkField(f); // an error goes away once it is fixed
  const sections = SECTIONS.filter((s) => FIELDS.some((f) => f.section === s.id && f.inputs.some((el) => rawValue(el) !== saved[el.dataset.path])));
  for (const a of document.querySelectorAll('#nav a')) a.classList.toggle('dirty', sections.some((s) => `#${s.id}` === a.hash));
  document.getElementById('save').disabled = document.getElementById('discard').disabled = !sections.length;
  if (typeof note === 'string') msg(note);
  else msg(sections.length ? `Unsaved changes in ${sections.map((s) => s.title).join(', ')}` : '');
}

form.addEventListener('input', (e) => e.target.closest('[data-path]') && formChanged());
form.addEventListener('change', (e) => {
  const f = FIELDS.find((x) => x.inputs.includes(e.target));
  if (f) checkField(f);
});
form.addEventListener('submit', (e) => e.preventDefault());
addEventListener('beforeunload', (e) => (isDirty() || schedDirty) && e.preventDefault());

// ---------- API keys (Claude, Gemini) ----------
// Not data-path fields: a key is saved on its own (Save key checks it first) and is never shown back,
// so the main Save cannot write an old key over a newer one. Element ids are prefixed by the provider.

const KEY_PROVIDERS = Object.keys(PROVIDERS);

function keyField(label, provider) {
  const p = PROVIDERS[provider];
  const f = document.createElement('div');
  f.className = 'field wide';
  f.innerHTML = `<label for="${provider}-key"></label>
    <div class="key-row">
      <input id="${provider}-key" type="password" autocomplete="off" spellcheck="false" />
      <button id="${provider}-save" type="button" class="primary">Save key</button>
      <button id="${provider}-remove" type="button" class="danger">Remove</button>
    </div>
    <div id="${provider}-status" class="key-status" role="status">Checking the saved key…</div>
    <div id="${provider}-msg" class="help" aria-live="polite"></div>
    <div class="help"></div>`;
  f.querySelector('label').textContent = label;
  f.querySelector('input').placeholder = p.placeholder;
  f.querySelector('.help:last-child').textContent = `Stored locally in this browser profile only. Save key checks it with ${p.vendor} (no tokens used) and saves it right away.`;
  return f;
}

const savedKey = async (provider) => String((await loadSettings()).analyzer[PROVIDERS[provider].field] || '').trim();
const formMode = () => form.querySelector('[data-path="analyzer.mode"]').value;

async function renderKey(provider) {
  if (!provider) return Promise.all(KEY_PROVIDERS.map(renderKey));
  const st = await keyStatus(await savedKey(provider), formMode(), env, 'above', provider);
  const el = document.getElementById(`${provider}-status`);
  el.textContent = st.text;
  el.className = `key-status ${st.cls}`;
  // Remove only clears a key saved here; a key from .env stays (it is the fallback).
  const { settings: stored } = await chrome.storage.local.get('settings');
  document.getElementById(`${provider}-remove`).disabled = !stored?.analyzer?.[PROVIDERS[provider].field];
}

function keyMsg(provider, text, cls = '') {
  const el = document.getElementById(`${provider}-msg`);
  el.textContent = text;
  el.className = `help ${cls}`;
}

async function storeKey(provider, key) {
  const field = PROVIDERS[provider].field;
  const s = await loadSettings();
  s.analyzer[field] = key;
  await saveSettings(s);
  current.analyzer[field] = (await loadSettings()).analyzer[field];
}

function wireKey(provider) {
  if (!provider) return KEY_PROVIDERS.forEach(wireKey);
  const p = PROVIDERS[provider];
  const input = document.getElementById(`${provider}-key`);
  const btn = document.getElementById(`${provider}-save`);
  btn.onclick = async () => {
    const key = input.value.trim();
    if (!key) return keyMsg(provider, 'Paste the key first.', 'bad');
    if (!p.looksRight(key)) return keyMsg(provider, `That does not look like a ${p.name} key (${p.hint}).`, 'bad');
    btn.disabled = true;
    try {
      keyMsg(provider, 'Checking the key…');
      const c = await checkKey(key, provider);
      if (!c.ok) {
        await renderKey(provider);
        return keyMsg(provider, `Not saved: ${c.error}.`, 'bad');
      }
      await storeKey(provider, key);
      input.value = '';
      await renderKey(provider);
      keyMsg(provider, `Saved – ${c.note}. A running run uses it from its next step.`, 'good');
    } finally {
      btn.disabled = false;
    }
  };
  input.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      btn.click();
    }
  };
  document.getElementById(`${provider}-remove`).onclick = async () => {
    if (!confirm(`Remove the saved ${p.name} key?`)) return;
    await storeKey(provider, '');
    await renderKey(provider);
    keyMsg(provider, env[p.env] ? 'Removed – the key from extension/.env is used now.' : 'Removed.');
  };
  form.querySelector('[data-path="analyzer.mode"]').addEventListener('change', () => renderKey(provider));
  chrome.storage.onChanged.addListener((ch) => {
    if (ch.settings || ch[p.store]) renderKey(provider);
  });
}

// ---------- day schedule ----------
// The intervals are not a data-path field: they are applied on their own (Schedule / Save schedule), because
// a change may need a question first (pause the run? start now?). The background decides; see reschedule().

let schedDirty = false;
let schedView = { day: 'today', intervals: [], skipped: [] }; // what the list shows

function scheduleField(label) {
  const f = document.createElement('div');
  f.className = 'field wide';
  f.innerHTML = `<div class="label"></div>
    <div id="schedStatus" class="key-status muted" role="status">Loading…</div>
    <div id="schedList" class="sched-list"></div>
    <div class="reg-row">
      <button id="schedNew" type="button">New random schedule</button>
      <button id="schedAdd" type="button">Add interval</button>
      <button id="schedSave" type="button" disabled>Save schedule</button>
      <button id="schedUndo" type="button" disabled>Undo edits</button>
    </div>
    <div id="schedMsg" class="help" aria-live="polite"></div>
    <div class="help">A random schedule is made each day from the values below. The extension starts and resumes by itself at each interval. To change today's times, edit them and press Save schedule. Once today's work is over, changes apply to tomorrow.</div>
    <dialog id="schedAsk"><p id="schedAskText"></p><div class="reg-row"><button id="schedYes" type="button" class="primary"></button><button id="schedNo" type="button"></button></div></dialog>`;
  f.querySelector('.label').textContent = label;
  return f;
}

const fmtLen = (m) => `${Math.floor(m / 60)} h ${String(Math.round(m % 60)).padStart(2, '0')} min`;
const hhmm = (m) => {
  m = Math.max(0, Math.min(m, 1439));
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
const ivLine = (ivs) => ivs.map((iv) => `${iv.start}–${iv.end}`).join(', ');
const HOLD_TEXT = {
  stop: 'stopped by you (until Start or tomorrow)',
  error: 'stopped by an error alarm (until Start)',
  done: 'the URL list is done (until Start)',
};

function schedMsg(text, cls = '') {
  const el = document.getElementById('schedMsg');
  el.textContent = text;
  el.className = `help ${cls}`;
}

// A yes/no dialog; Escape counts as no.
function ask(text, yes, no) {
  const d = document.getElementById('schedAsk');
  document.getElementById('schedAskText').textContent = text;
  document.getElementById('schedYes').textContent = yes;
  document.getElementById('schedNo').textContent = no;
  return new Promise((resolve) => {
    const done = (v) => () => {
      d.close();
      resolve(v);
    };
    document.getElementById('schedYes').onclick = done(true);
    document.getElementById('schedNo').onclick = done(false);
    d.oncancel = done(false);
    d.showModal();
  });
}

async function loadSched() {
  const r = await chrome.runtime.sendMessage({ type: 'schedule' });
  if (!r?.ok) return schedMsg(r?.error || 'The background did not answer.', 'bad');
  const sc = r.schedule;
  const today = sc.today;
  let text;
  let cls = 'muted';
  if (!sc.enabled) text = 'The day schedule is off. Press Save changes to turn it on.'; // this field shows only while the switch is on
  else if (!today) text = 'No schedule yet – it is made when the extension wakes up.';
  else if (sc.over) {
    text = `Today's work is over (${ivLine(today.intervals)}). ${sc.next ? `Tomorrow: ${ivLine(sc.next.intervals)} (set by you).` : 'Tomorrow gets a random schedule when the extension wakes up.'} A new schedule now is for tomorrow.`;
  } else {
    const now = sc.slot >= 0 ? `working now, till ${today.intervals[sc.slot].end}` : 'between intervals';
    text = `Today (${today.source === 'manual' ? 'set by you' : 'random'}): ${today.intervals.length} intervals, ${fmtLen(totalMin(today.intervals))} – ${now}.`;
    cls = sc.slot >= 0 ? 'good' : 'muted';
  }
  if (sc.enabled && today?.target) text += ` Connections today: ${today.sent || 0} of ${today.target}${(today.sent || 0) >= today.target ? ' – done for today' : ''}.`;
  if (sc.enabled && sc.hold) {
    text += ` Not starting by itself: ${HOLD_TEXT[sc.hold]}.`;
    cls = 'warn';
  }
  const st = document.getElementById('schedStatus');
  st.textContent = text;
  st.className = `key-status ${cls}`;
  if (schedDirty) return; // keep the human's edits
  schedView = sc.over
    ? { day: 'tomorrow', intervals: structuredClone(sc.next?.intervals || []), skipped: [] }
    : { day: 'today', intervals: structuredClone(today?.intervals || []), skipped: today?.skipped || [] };
  renderSchedList();
}

// The intervals as editable time boxes.
function renderSchedList() {
  const list = document.getElementById('schedList');
  list.textContent = '';
  const head = document.createElement('div');
  head.className = 'help';
  head.textContent = schedView.day === 'tomorrow' ? "Tomorrow's intervals" : "Today's intervals";
  list.append(head);
  const d = new Date();
  const now = d.getHours() * 60 + d.getMinutes();
  schedView.intervals.forEach((iv, i) => {
    const row = document.createElement('div');
    row.className = 'sched-row';
    row.innerHTML = `<span class="list-num">${i + 1}.</span><input type="time" aria-label="Interval ${i + 1} start" /> – <input type="time" aria-label="Interval ${i + 1} end" /><span class="sched-len help"></span><button type="button" class="danger">Remove</button>`;
    const [s, e] = row.querySelectorAll('input');
    s.value = iv.start;
    e.value = iv.end;
    const len = row.querySelector('.sched-len');
    const showLen = () => {
      const m = toMin(e.value) - toMin(s.value);
      const tag = schedView.skipped.includes(i) ? ' · skipped' : schedView.day === 'today' && toMin(e.value) <= now ? ' · done' : '';
      len.textContent = `${m > 0 ? fmtLen(m) : '–'}${tag}`;
    };
    showLen();
    for (const el of [s, e]) {
      el.oninput = () => {
        schedView.intervals[i] = { start: s.value, end: e.value };
        showLen();
        showTotal();
        dirty();
      };
    }
    row.querySelector('button').onclick = () => {
      schedView.intervals.splice(i, 1);
      schedView.skipped = [];
      dirty();
      renderSchedList();
    };
    list.append(row);
  });
  const tot = document.createElement('div');
  tot.id = 'schedTotal';
  tot.className = 'help';
  list.append(tot);
  showTotal();
}

function showTotal() {
  const m = schedView.intervals.reduce((a, iv) => a + Math.max(0, toMin(iv.end) - toMin(iv.start)), 0);
  document.getElementById('schedTotal').textContent = schedView.intervals.length ? `Total ${fmtLen(m)}` : 'No intervals.';
}

function dirty(on = true) {
  schedDirty = on;
  document.getElementById('schedSave').disabled = !on;
  document.getElementById('schedUndo').disabled = !on;
  if (on) schedMsg('Edited – press Save schedule to use it.');
}

// Sends the new intervals; answers the background's questions with dialogs and sends them again.
async function applySchedule(intervals) {
  const answer = {};
  for (;;) {
    const r = await chrome.runtime.sendMessage({ type: 'reschedule', intervals, answer });
    if (!r?.ok) return schedMsg(`Not saved: ${r?.error || 'no answer'}`, 'bad');
    if (r.ask === 'pause') {
      answer.pause = await ask('The extension is working in an interval right now. Pause it to switch to the new schedule? It resumes with the latest Settings.', 'Pause and switch', 'Cancel');
      continue;
    }
    if (r.ask === 'start') {
      answer.start = await ask(`Now is inside the new interval ${r.interval.start}–${r.interval.end}. Start working now?`, 'Start now', 'No – break until the next interval');
      continue;
    }
    dirty(false);
    if (r.saved === false) schedMsg('Not changed – the run goes on with the old schedule.');
    else if (r.saved === 'tomorrow') schedMsg("Today's work is over, so this is tomorrow's schedule ✓", 'good');
    else if (r.started) schedMsg('New schedule saved – working now ✓', 'good');
    else if (answer.start === false) schedMsg('New schedule saved – this interval is skipped, work starts at the next one ✓', 'good');
    else schedMsg('New schedule saved ✓', 'good');
    return loadSched();
  }
}

function wireSched() {
  document.getElementById('schedNew').onclick = async () => {
    const r = await chrome.runtime.sendMessage({ type: 'scheduleGenerate' });
    if (!r?.ok) return schedMsg(r?.error || 'failed', 'bad');
    await applySchedule(r.intervals);
  };
  document.getElementById('schedAdd').onclick = () => {
    const last = schedView.intervals.at(-1);
    const from = last ? toMin(last.end) + 30 : toMin(form.querySelector('[data-path="schedule.dayStart"]').value);
    schedView.intervals.push({ start: hhmm(from), end: hhmm(from + 60) });
    dirty();
    renderSchedList();
  };
  document.getElementById('schedSave').onclick = () => applySchedule(schedView.intervals);
  document.getElementById('schedUndo').onclick = () => {
    dirty(false);
    schedMsg('');
    loadSched();
  };
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && (ch.schedule || ch.nextSchedule || ch.schedHold || ch.settings)) loadSched();
  });
  setInterval(loadSched, 30_000); // "working now" / "between intervals" moves with the clock
}

// One numbered textarea with a character count and a Remove button inside a "list" field.
const NOTE_LIMIT = 300; // LinkedIn's invitation note
function addListItem(list, text) {
  const row = make('div', 'list-item');
  const n = make('span', 'list-num');
  const ta = document.createElement('textarea');
  ta.rows = 5;
  ta.value = text;
  const count = make('div', 'help');
  const showCount = () => {
    const len = ta.value.trim().length;
    count.textContent = `${len} of ${NOTE_LIMIT} characters${len > NOTE_LIMIT ? '. Too long for a LinkedIn note.' : len > NOTE_LIMIT - 15 ? '. Little room left for the name.' : ''}`;
    count.classList.toggle('bad', len > NOTE_LIMIT);
  };
  ta.addEventListener('input', showCount);
  showCount();
  const box = make('div', 'grow');
  box.append(ta, count);
  const del = make('button', 'danger', 'Remove');
  del.type = 'button';
  del.onclick = () => {
    row.remove();
    renumber(list);
    formChanged();
  };
  row.append(n, box, del);
  list.append(row);
  renumber(list);
  return row;
}

function renumber(list) {
  list.querySelectorAll('.list-item').forEach((row, i) => {
    row.querySelector('.list-num').textContent = `${i + 1}.`;
    row.querySelector('textarea').setAttribute('aria-label', `Message ${i + 1}`);
    row.querySelector('button').setAttribute('aria-label', `Remove message ${i + 1}`);
  });
}

function fill(s, prefix = '') {
  for (const el of inputsOf()) {
    if (!el.dataset.path.startsWith(prefix)) continue;
    const v = get(s, el.dataset.path);
    if (el.dataset.kind === 'list') {
      el.textContent = '';
      for (const t of Array.isArray(v) ? v : []) addListItem(el, t);
    } else if (el.dataset.kind === 'check') el.checked = !!v;
    else {
      // Keep a saved value that is no longer in the list instead of showing a blank select.
      if (el.tagName === 'SELECT' && v && ![...el.options].some((o) => o.value === String(v))) el.add(new Option(v, v));
      el.value = v ?? '';
    }
  }
}

function collect(base) {
  const s = structuredClone(base);
  for (const f of FIELDS) {
    for (const el of f.inputs) {
      const k = el.dataset.kind;
      if (isHidden(f) && inputProblem(el, f.extra)) continue; // left half-edited, then hidden: keep the saved value
      set(s, el.dataset.path, k === 'list' ? JSON.parse(rawValue(el)) : k === 'check' ? el.checked : k === 'number' ? Number(el.value) : el.value);
    }
  }
  return s;
}

document.getElementById('version').textContent = `v${chrome.runtime.getManifest().version}`;
const env = await loadEnv();
let current;
build();
buildNav();
current = await loadSettings();
fill(current);
markSaved();
wireKey();
renderKey();
wireSched();
loadSched();
const hw = detectHardware();
document.getElementById('intro-input').textContent = `This PC: ${hw.cores} threads, ${hw.memoryGb != null ? `about ${hw.memoryGb} GB RAM` : 'RAM unknown'}. Automatic detection picks the “${resolveProfile('auto').name}” profile.`;

// Site access (Firefox MV3 may not grant host permissions at install). The request must be the first
// thing the click does – Firefox refuses permissions.request after an await.
const accessBox = document.getElementById('access');
async function renderAccess() {
  accessBox.classList.toggle('hidden', await hasSiteAccess());
}
document.getElementById('grantAccess').onclick = () => {
  chrome.permissions.request(ALL_SITES).catch(() => false).then(renderAccess);
};
chrome.permissions.onAdded?.addListener(renderAccess);
chrome.permissions.onRemoved?.addListener(renderAccess);
renderAccess();

// The popup's "Day schedule" switch saves schedule.enabled on its own: follow it here, so a later Save
// on this page does not write the old value back.
chrome.storage.onChanged.addListener(async (ch, area) => {
  if (area !== 'local' || !ch.settings) return;
  const on = (await loadSettings()).schedule.enabled;
  if (on === current.schedule.enabled) return;
  current.schedule.enabled = on;
  document.getElementById('schedule.enabled').checked = on;
  saved['schedule.enabled'] = String(on);
  formChanged();
});

document.getElementById('save').onclick = async () => {
  const bad = findProblem();
  if (bad) return msg(`Not saved. ${bad.length === 1 ? 'One field needs' : `${bad.length} fields need`} a correction.`, 'bad');
  const s = collect(current);
  // Keys are saved only by Save key; keep whatever is stored now.
  const stored = await loadSettings();
  for (const { field } of Object.values(PROVIDERS)) s.analyzer[field] = stored.analyzer[field];
  current = s; // before saving: the storage listener above compares with it
  await saveSettings(s);
  current = await loadSettings(); // an emptied box may have gone back to its default
  fill(current);
  markSaved();
  msg('Saved. A run in progress uses it from its next step.', 'good');
};
document.getElementById('discard').onclick = () => {
  fill(current);
  for (const f of FIELDS) f.err.textContent = '';
  for (const el of inputsOf()) el.removeAttribute('aria-invalid');
  markSaved();
  renderKey();
  msg('Changes discarded.');
};
document.getElementById('reset').onclick = async () => {
  if (!confirm('Load the defaults for all sections? API keys and the registration stay. Nothing changes until you press Save changes.')) return;
  fill(await baseSettings()); // defaults with extension/.env on top
  formChanged();
  renderKey();
};

// Tests use what is in the form now and save nothing.
async function runTest(id, request, okText) {
  const out = document.getElementById(`${id}-out`);
  const btn = document.getElementById(id);
  btn.disabled = true;
  out.className = 'muted';
  out.textContent = 'Testing…';
  const r = await chrome.runtime.sendMessage({ type: id, ...request }).catch((e) => ({ ok: false, error: e.message }));
  btn.disabled = false;
  out.className = r?.ok ? 'good' : 'bad';
  out.textContent = r?.ok ? okText(r) : `Failed: ${r?.error || 'no answer'}`;
}
document.getElementById('testBridge').onclick = () =>
  runTest('testBridge', { url: val('analyzer.bridgeUrl').trim() }, (r) => `The bridge answers. Requests waiting: ${r.health.pending?.length ?? 0}.`);
document.getElementById('testTelegram').onclick = () => {
  const telegram = {};
  for (const k of ['botToken', 'chatId']) if (val(`telegram.${k}`).trim()) telegram[k] = val(`telegram.${k}`).trim();
  return runTest('testTelegram', { telegram }, () => 'Sent. Check your Telegram chat.');
};

// ---------- registration with the relay server ----------

const REG_TEXT = {
  none: 'Not registered',
  pending: 'Waiting for approval…',
  registered: 'Registered – watching for leads',
  ready: 'Registered – channel allocated',
  rejected: 'Declined',
};

function renderRelay(r, { prefill = false } = {}) {
  if (prefill) {
    document.getElementById('regName').value = r.name || '';
    document.getElementById('regUrl').value = r.url || env.RELAY_URL || DEFAULT_RELAY_URL;
  }
  const el = document.getElementById('regStatus');
  el.textContent = REG_TEXT[r.status] || r.status;
  el.className = `reg-status ${r.status}`;
  const lines = [];
  if (r.status === 'pending') {
    lines.push('The request is on the server. It is approved there by a person; this page updates by itself.');
    if (r.fingerprint) lines.push(`Fingerprint: ${r.fingerprint} – the server shows the same code next to the request.`);
  }
  if (r.workerId) lines.push(`ID from the server: ${r.workerId}`);
  if (r.status === 'registered') lines.push('Leads arrive once the server has put it in a channel (the server does not say which, so the channel shows here after the first lead).');
  if (r.status === 'ready') lines.push(`Channel: ${r.channels.map((c) => '#' + c).join(', ')} – leads are fetched from here.`);
  if (r.status === 'rejected') lines.push('The server declined the request (or it expired). Register again to ask once more.');
  if (r.error) lines.push(`⚠ ${r.error}`);
  document.getElementById('regDetail').textContent = lines.join('\n');
  document.getElementById('forget').disabled = r.status === 'none';
}

document.getElementById('register').onclick = async () => {
  const name = document.getElementById('regName').value.trim();
  const url = document.getElementById('regUrl').value.trim();
  const el = document.getElementById('regStatus');
  // The server sends no CORS headers, so the extension can only reach it with host access to its site.
  // Chrome lets a user limit site access (Details → Site access), so ask for this one site explicitly.
  // Asked before anything is awaited: Firefox accepts permissions.request only straight from the click.
  let origin;
  try {
    origin = new URL(url).origin;
  } catch {
    el.textContent = 'The server URL is not valid.';
    el.className = 'reg-status err';
    return;
  }
  const granted = await chrome.permissions.request({ origins: [`${origin}/*`] }).catch(() => false);
  if (!granted) {
    el.textContent = `No access to ${origin} – allow it (Chrome: Details → Site access; Firefox: Add-ons → Permissions) and try again.`;
    el.className = 'reg-status err';
    return;
  }
  const { state: st } = await chrome.runtime.sendMessage({ type: 'getState' });
  if (st.relay.status !== 'none' && !confirm('This replaces the current registration with a new request. Continue?')) return;
  el.textContent = 'Sending…';
  el.className = 'reg-status pending';
  const r = await chrome.runtime.sendMessage({ type: 'relayRegister', name, url });
  if (!r.ok) {
    el.textContent = r.error;
    el.className = 'reg-status err';
  }
};
document.getElementById('forget').onclick = async () => {
  if (!confirm('Forget this registration? The extension stops taking URLs from the server until it is registered again.')) return;
  await chrome.runtime.sendMessage({ type: 'relayForget' });
};

chrome.runtime.onMessage.addListener((m) => {
  if (m.type === 'state' && m.state.relay) renderRelay(m.state.relay);
});
{
  const r = await chrome.runtime.sendMessage({ type: 'getState' });
  if (r?.ok) renderRelay(r.state.relay, { prefill: true });
}
