// Engine: the run loop (capture → detect change → analyze → act like a human → wait),
// run control, limits/breaks, Telegram, and messaging with popup/options/content.

import { loadSettings } from './lib/settings.js';
import { CdpDom } from './lib/cdpdom.js';
import { resolveProfile, detectHardware } from './lib/profiles.js';
import { RunControl, StopSignal } from './lib/control.js';
import { log, getLogs, clearLogs, setVerbose } from './lib/logger.js';
import { captureTab, diffThumbs, blobToBase64 } from './lib/capture.js';
import { analyze, bridgeHealth, buildUserText, estimateCost, mirrorTurn, API_MODES, INBOX_JOB, activeModel } from './lib/analyzer.js';
import { OUTCOMES } from './lib/schema.js';
import { Telegram } from './lib/telegram.js';
import { CdpBackend, DomBackend, HumanInput } from './lib/input.js';
import { feedLines, leadKey, parseFeed } from './lib/leads.js';
import { easternTime, sendDay } from './lib/eastern.js';
import { HAS_DEBUGGER, IS_FIREFOX, hasSiteAccess } from './lib/platform.js';
import { humanBetween, pointInBox, jitterPoint, chance, rnd, clamp, readingDelayMs } from './lib/human.js';

const state = {
  status: 'idle', // idle | running | paused | break | waiting_ai
  tabId: null,
  tabTitle: '',
  startedAt: null,
  profile: null,
  driver: null,
  analyzer: null,
  stats: { cycles: 0, analyses: 0, actions: 0, cost: 0 },
  lastSummary: '',
  breakUntil: null, // end of the break between leads, while it lasts
  aiWaitingSince: null,
  error: null,
  inRun: false, // a run is going – restored after a worker restart to report it lost
  leads: 0, // URLs in Settings → Leads & job
  left: 0, // leads this run still has to do, with the one it is on
  today: { sent: 0, limit: 0 }, // connections sent since 6 AM Eastern and the daily limit (0 = none)
  wait: null, // why a run is waiting: 'daily' | 'hourly' | 'done' (list done, inbox still checked)
};

const ctl = new RunControl((status) => {
  state.status = status;
  if (status !== 'waiting_ai') state.aiWaitingSince = null;
  publish();
});

let run = null; // per-run context, null while idle
let keepAlive = null;

function publish() {
  chrome.storage.session.set({ state }).catch(() => {});
  chrome.runtime.sendMessage({ type: 'state', state }).catch(() => {});
}

const sendToTab = (tabId, m) => chrome.tabs.sendMessage(tabId, { stl: true, ...m }, { frameId: 0 });

// The browser stops an idle worker and starts it again for the next message: restore the linked tab and the
// last error first. Everything that reads the state waits for this.
const ready = (async () => {
  const { state: saved } = await chrome.storage.session.get('state');
  if (saved) {
    const { tabId, tabTitle, error, lastSummary } = saved;
    Object.assign(state, { tabId, tabTitle, error, lastSummary });
    if (saved.inRun) await halt('extension_error', 'the extension worker restarted, the run was lost');
  }
  // Left over from versions with a lead server and a day schedule (before 0.3.0).
  await chrome.storage.local.remove(['relay', 'relayQueue', 'schedule', 'nextSchedule', 'schedHold', 'weekRep']);
  await refreshInfo();
})().catch((e) => log.warn(`Restore failed: ${e.message}`));

// What the popup shows besides the run: how many leads are in the list, and today's count.
async function refreshInfo() {
  const s = await loadSettings();
  state.leads = new Set(feedLines(s.task.feed).map(leadKey)).size;
  state.today = { sent: await sentToday(), limit: Number(s.human.dailySends) || 0 };
  publish();
}

// ---------- messaging ----------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.stl || msg.type === 'log' || msg.type === 'state') return;
  handle(msg)
    .then((r) => sendResponse({ ok: true, ...r }))
    .catch((e) => sendResponse({ ok: false, error: e.message }));
  return true;
});

async function handle(msg) {
  await ready;
  switch (msg.type) {
    case 'getState':
      await refreshInfo();
      return { state, logs: await getLogs(), hardware: detectHardware(), autoProfile: resolveProfile('auto').name };
    case 'linkTab': {
      if (ctl.active) throw new Error('Stop the run before linking another tab.');
      const tab = await chrome.tabs.get(msg.tabId);
      state.tabId = tab.id;
      state.tabTitle = tab.title;
      state.error = null;
      log.info(`Linked tab: ${tab.title}`);
      publish();
      return {};
    }
    case 'unlinkTab':
      if (ctl.active) throw new Error('Stop the run before dropping the linked tab.');
      log.info(`Dropped linked tab: ${state.tabTitle}`);
      Object.assign(state, { tabId: null, tabTitle: '', error: null });
      publish();
      return {};
    case 'start':
      state.error = null; // a human checked and starts again
      await start().catch((e) => {
        state.error = e.message; // kept in the state, so the popup still shows it after an update or a reopen
        publish();
        throw e;
      });
      return {};
    case 'stop':
      await stop('stopped by user');
      return {};
    case 'pause':
      ctl.pause();
      log.info('Paused');
      return {};
    case 'resume':
      // Settings changed while paused (analyzer mode, model, job, messages…) apply from here on;
      // what cannot change in the middle of an action follows in the loop.
      if (!run) return {};
      await reloadRunSettings(false);
      ctl.resume();
      log.info('Resumed');
      return {};
    case 'clearLogs':
      clearLogs();
      return {};
    case 'testTelegram': {
      const s = await loadSettings();
      // msg.telegram: the token / chat id typed in Settings but not saved yet.
      const ok = await new Telegram({ ...s.telegram, ...msg.telegram, enabled: true }).send('✅ Telegram test message', null, { dedupe: false });
      if (!ok) throw new Error('Send failed – check bot token / chat id (see log).');
      return {};
    }
    case 'testBridge': {
      const s = await loadSettings();
      return { health: await bridgeHealth(msg.url || s.analyzer.bridgeUrl) };
    }
  }
  throw new Error(`unknown message ${msg.type}`);
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  if (tabId !== state.tabId) return;
  if (ctl.active) stop('linked tab was closed');
  else {
    Object.assign(state, { tabId: null, tabTitle: '' });
    publish();
  }
});

// ---------- lifecycle ----------

async function start() {
  if (ctl.active) return;
  if (!state.tabId) throw new Error('Link a tab first.');
  const tab = await chrome.tabs.get(state.tabId).catch(() => null);
  if (!tab) throw new Error('Linked tab no longer exists – link a tab again.');

  // Firefox MV3 may leave host access ungranted: no content script, screenshot, or bridge without it.
  if (!(await hasSiteAccess())) {
    throw new Error('The extension has no access to websites yet – open Settings and press "Grant site access" at the top.');
  }
  const settings = await loadSettings();
  if (settings.analyzer.mode === 'bridge') {
    const url = settings.analyzer.bridgeUrl;
    await bridgeHealth(url).catch(() => {
      throw new Error(`Debug mode: the bridge is not reachable at ${url}. Start it with "python bridge/bridge.py" and check Settings → Analyzer → Bridge URL (Test bridge).`);
    });
  }
  if (settings.analyzer.mode === 'anthropic' && !String(settings.analyzer.apiKey || '').trim()) {
    throw new Error('Claude API mode needs an API key: enter it in Settings → Analyzer and press Save key (or switch the AI to Debug).');
  }
  if (settings.analyzer.mode === 'gemini' && !String(settings.analyzer.geminiKey || '').trim()) {
    throw new Error('Gemini API mode needs a Gemini API key: enter it in Settings → Analyzer and press Save key (or switch the AI to Debug).');
  }
  const { urls: list, bad } = parseFeed(settings.task.feed);
  if (bad.length) throw new Error(`This line in Settings → Leads & job is not a web address: ${bad[0]}`);
  // An empty list is fine once leads were finished (they leave it): then only the inbox is left to check.
  const worked = Object.keys(await leadResults()).length > 0;
  if (!list.length && settings.analyzer.mode !== 'none' && !(worked && monitorsAfterWork(settings))) {
    throw new Error('Add at least one lead in Settings → Leads & job first.');
  }
  const feed = await failedLast(list);
  if (/^(chrome|edge|about|chrome-extension|moz-extension|view-source|resource|devtools):/.test(tab.url || '')) throw new Error('Browser internal pages cannot be automated.');

  setVerbose(settings.debug.verbose);
  const profile = resolveProfile(settings.performance.profile);
  if (settings.input.driver !== 'dom' && !HAS_DEBUGGER) {
    log.info(`No debugger API in this browser${IS_FIREFOX ? ' (Firefox)' : ''} – using the DOM input driver`);
  }
  const backend = makeBackend(settings, tab.id);
  await backend.init(); // fails if DevTools is open on that tab

  const telegram = new Telegram(settings.telegram);
  run = {
    settings,
    profile,
    backend,
    telegram,
    input: new HumanInput(backend, { profile, human: settings.human, ctl, tabId: tab.id, showCursor: settings.input.showCursor }),
    feed,
    feedText: settings.task.feed, // the list as it was last read, see updateLeads()
    tried: new Set(), // leads this run has opened (failed ones stay in the list, but wait for the next run)
    feedIndex: -1, // nothing opened yet; the first "next" opens feed[0]
    leadsDone: 0,
    nextPage: false, // set by the "next" action, handled at the end of the cycle
    pick: pickMessage(settings), // saved first message to use on the current page (random per page)
    history: [],
    lastThumb: null,
    lastAnalysisAt: 0,
    lastActions: [],
    actionTimes: [],
    results: { sent: 0, pending: 0, error: 0 }, // for the report at the end of the list
    waiting: null, // what the run waits for, see loop()
    done: !feed.length && settings.analyzer.mode !== 'none', // all leads are done; the run goes on for the inbox only
    inboxOnly: false, // an inbox check outside the lead work is going on
    inboxRetryAt: 0, // no such check before this time (the last one could not read the panel)
  };
  Object.assign(state, {
    startedAt: Date.now(),
    profile: profile.name,
    driver: backend.kind,
    analyzer: settings.analyzer.mode,
    error: null,
    lastSummary: '',
    stats: { cycles: 0, analyses: 0, actions: 0, cost: 0 },
    left: feed.length,
    feed: feed.length ? { index: -1, total: feed.length, url: feed[0] } : null,
  });
  state.inRun = true;
  ctl.start();
  keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 20_000); // keeps the MV3 worker alive while running

  log.info(`Started · profile=${profile.name} · analyzer=${settings.analyzer.mode} · driver=${backend.kind}`);

  loop()
    .catch((e) => {
      if (e instanceof StopSignal || ctl.stopped) return;
      return halt('extension_error', `loop crashed: ${e.message}`);
    })
    .finally(cleanup);
}

// Firefox has no debugger API: the DOM driver (synthetic events) is the only one there.
const makeBackend = (settings, tabId) =>
  settings.input.driver === 'dom' || !HAS_DEBUGGER ? new DomBackend(tabId) : new CdpBackend(tabId, onDebuggerDetached);

async function stop(reason) {
  if (!ctl.active) return;
  log.info(`Stopped: ${reason}`);
  ctl.stop();
}

// Error alarms. Each one stops the run (whether or not its Telegram alarm is on), so a human
// checks what happened and presses Start again.
const ALERTS = {
  weekly_limit: ['weeklyLimit', '⛔ Weekly limit'],
  linkedin_error: ['linkedinError', '⚠️ LinkedIn error'],
  extension_error: ['extensionError', '❌ Extension error'],
};

async function halt(kind, text, photo = null) {
  const [key, label] = ALERTS[kind];
  (kind === 'extension_error' ? log.error : log.warn)(`${label}: ${text}`);
  state.error = `${label}: ${text} – check, then press Start.`;
  const settings = run?.settings ?? (await loadSettings());
  if (settings.telegram.alerts[key]) {
    const tg = run?.telegram ?? new Telegram(settings.telegram);
    await tg.send(`${label}: ${text}\nThe run stopped – check and press Start again.`, photo, { dedupe: false }).catch(() => {});
    if (kind === 'weekly_limit') await sendWeeklySummary(tg);
  }
  await stop(label);
  publish(); // also when no run was going (e.g. lost in a worker restart)
}

// ---------- weekly summary ----------
// Lead results since the last weekly-limit stop. When LinkedIn's weekly limit stops the run, they go to
// Telegram as a table and start again from zero for the next week.

let statsOp = Promise.resolve();
// Counts go to the week (weekStats) and to the day (dayStats, started over at 6 AM Eastern).
function bumpStats(field) {
  statsOp = statsOp.then(async () => {
    const got = await chrome.storage.local.get(['weekStats', 'dayStats']);
    const w = got.weekStats ?? { since: Date.now(), sent: 0, pending: 0, error: 0 };
    const d = got.dayStats?.day === sendDay() ? got.dayStats : { day: sendDay(), sent: 0, pending: 0, error: 0 };
    w[field] = (w[field] || 0) + 1;
    d[field] = (d[field] || 0) + 1;
    await chrome.storage.local.set({ weekStats: w, dayStats: d });
  }).catch((e) => log.warn(`Lead stats not saved: ${e.message}`));
  return statsOp;
}

// The last result of every lead ever worked on (leadKey → outcome).
async function leadResults() {
  await statsOp;
  return (await chrome.storage.local.get('leadResults')).leadResults ?? {};
}
const finished = (outcome) => outcome === 'sent' || outcome === 'pending';
function rememberLead(url, outcome) {
  statsOp = statsOp.then(async () => {
    const { leadResults = {} } = await chrome.storage.local.get('leadResults');
    await chrome.storage.local.set({ leadResults: { ...leadResults, [leadKey(url)]: outcome } });
  }).catch((e) => log.warn(`Lead result not saved: ${e.message}`));
  return statsOp;
}

// New leads first, then the ones that failed before.
async function failedLast(urls) {
  const results = await leadResults();
  const failed = (u) => results[leadKey(u)] === 'error';
  return [...urls.filter((u) => !failed(u)), ...urls.filter(failed)];
}

// A finished lead (request sent, or already pending) leaves the list in Settings; every other line stays as it is.
async function removeLead(url) {
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings?.task?.feed) return;
  const key = leadKey(url);
  const feed = settings.task.feed.split('\n').filter((l) => !l.trim() || l.trim().startsWith('#') || leadKey(l.trim()) !== key).join('\n');
  if (feed !== settings.task.feed) await chrome.storage.local.set({ settings: { ...settings, task: { ...settings.task, feed } } });
}

async function sentToday() {
  await statsOp;
  const { dayStats } = await chrome.storage.local.get('dayStats');
  return dayStats?.day === sendDay() ? dayStats.sent || 0 : 0;
}

// The result of the page that is done.
async function countResult(outcome) {
  run.results[outcome]++;
  await rememberLead(run.feed[run.feedIndex], outcome);
  if (finished(outcome)) await removeLead(run.feed[run.feedIndex]).then(() => run.tried.delete(leadKey(run.feed[run.feedIndex])), (e) => log.warn(`Lead not removed from the list: ${e.message}`));
  await bumpStats(outcome);
  const limit = Number(run.settings.human.dailySends) || 0;
  state.today = { sent: await sentToday(), limit };
  publish();
  if (outcome === 'sent' && limit && state.today.sent === limit && run.feedIndex + 1 < run.feed.length) {
    log.info(`Today's ${limit} connections are sent`);
    await run.telegram.send(`✅ Today's ${limit} connections are sent. The run goes on after 6 AM Eastern Time if the browser stays open.`).catch(() => {});
  }
}

// Leads not done yet, with the one the run stopped on.
const leadsLeft = () => (run ? run.feed.length - run.leadsDone : 0);

// A monospace table for Telegram: cols = [[header, [cell, …]], …].
function tgTable(cols) {
  const width = cols.map(([h, v]) => Math.max(h.length, ...v.map((x) => x.length)));
  const row = (cells) => `| ${cells.map((c, i) => c.padEnd(width[i])).join(' | ')} |`;
  const lines = [row(cols.map(([h]) => h)), row(width.map((n) => '-'.repeat(n)))];
  const rows = Math.max(...cols.map(([, v]) => v.length));
  for (let i = 0; i < rows; i++) lines.push(row(cols.map(([, v]) => v[i] ?? '')));
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<pre>${esc(lines.join('\n'))}</pre>`;
}

// The results of a finished list, as a Telegram table.
async function sendRunReport() {
  const r = run.results;
  const cols = [['Sent', [String(r.sent)]], ['Already pending', [String(r.pending)]], ['Failed', [String(r.error)]]];
  await run.telegram.send(`🏁 <b>All ${run.feed.length} leads are done</b>\n${tgTable(cols)}${monitorsAfterWork(run.settings) ? '\nThe inbox is still checked until you press Stop.' : ''}`, null, { dedupe: false, html: true }).catch(() => false);
  log.info('Run report', { ...r });
}

async function sendWeeklySummary(tg) {
  await statsOp;
  const { weekStats: w = { since: Date.now(), sent: 0, pending: 0, error: 0 } } = await chrome.storage.local.get('weekStats');
  const notSent = [`${w.error} error`, `${w.pending} pending`, `${leadsLeft()} left`];
  const cols = [['Sent', [String(w.sent)]], ['Not sent', notSent]];
  const since = new Date(w.since).toLocaleDateString([], { month: 'short', day: 'numeric' });
  const ok = await tg.send(`📊 <b>This week's connections</b> (since ${since})\n${tgTable(cols)}`, null, { dedupe: false, html: true });
  log.info('Weekly summary', { ...w, left: notSent[2] });
  if (ok) await chrome.storage.local.set({ weekStats: { since: Date.now(), sent: 0, pending: 0, error: 0 } });
}

async function cleanup() {
  clearInterval(keepAlive);
  keepAlive = null;
  const r = run;
  run = null;
  state.inRun = false;
  state.wait = null;
  if (ctl.active) ctl.stop();
  if (r) {
    r.telegram.stopPolling();
    await r.backend.dispose();
  }
  await refreshInfo();
}

function onDebuggerDetached(reason) {
  log.warn(`Debugger detached (${reason})`);
  if (!ctl.active) return;
  halt('extension_error', reason === 'target_closed' ? 'the linked tab was closed' : `debugger detached (${reason})`);
}

// ---------- feed ----------

// Open a URL in the linked tab and wait until it has loaded (or give up after 45 s).
async function navigate(tabId, url) {
  const loaded = new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const onUpdated = (id, info) => id === tabId && info.status === 'complete' && done();
    const timer = setTimeout(() => {
      log.warn(`Page still loading after 45 s, continuing: ${url}`);
      done();
    }, 45_000);
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
  await chrome.tabs.update(tabId, { url });
  await loaded;
}

// The break between leads (Settings → Human behaviour). Pausing freezes it; Stop ends it.
// Settings saved meanwhile apply at once; a changed break length replaces the one going on.
async function leadBreak() {
  const range = () => `${run.settings.human.leadBreakMinMin}-${run.settings.human.leadBreakMaxMin}`;
  const pick = () => humanBetween(run.settings.human.leadBreakMinMin, run.settings.human.leadBreakMaxMin) * 60_000;
  let ms = pick();
  let pickedFrom = range();
  let spent = 0;
  const announce = () => {
    state.breakUntil = Date.now() + Math.max(0, ms - spent);
    log.info(`Break between leads: ~${(ms / 60_000).toFixed(1)} min`);
    ctl.set('break');
  };
  announce();
  try {
    while (spent < ms) {
      const step = Math.min(1000, ms - spent);
      await ctl.sleep(step);
      spent += step;
      if (settingsChanged) await reloadRunSettings();
      if (range() === pickedFrom) continue; // (Resume may have applied new settings already)
      ms = pick();
      pickedFrom = range();
      announce();
    }
  } finally {
    state.breakUntil = null;
  }
  ctl.set('running');
}

// Whether the inbox is still checked once the leads are done or the daily limit is reached.
const monitorsAfterWork = (s) => s.monitor.afterWork && Number(s.monitor.inboxEveryMin) > 0 && s.analyzer.mode !== 'none';

async function endUnlessMonitoring() {
  if (monitorsAfterWork(run.settings)) return;
  await stop('all leads are done');
  throw new StopSignal();
}

// Move the linked tab to feed entry i, or end the run after the last one.
async function openFeedPage(i) {
  run.leadsDone = i;
  state.left = leadsLeft();
  if (settingsChanged) await reloadRunSettings();
  if (i > 0 && i < run.feed.length) await leadBreak(); // a person takes a break before the next lead
  const { feed } = run; // the list may have changed until now
  if (i >= feed.length) {
    log.info(`All leads are done (${feed.length})`);
    run.done = true;
    await sendRunReport();
    return endUnlessMonitoring();
  }
  run.feedIndex = i;
  run.tried.add(leadKey(feed[i]));
  const total = feed.length;
  state.feed = { index: i, total, url: feed[i] };
  log.info(`Feed ${i + 1}/${total}: ${feed[i]}`);
  await navigate(state.tabId, feed[i]);
  // Fresh page, fresh short-term memory; analyze it right away.
  Object.assign(run, { history: [], lastActions: [], lastThumb: null, lastAnalysisAt: 0, pick: pickMessage(run.settings) });
  publish();
}

// ---------- settings, limits ----------

chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local' || !ch.settings) return;
  settingsChanged = true; // a run picks them up at its next cycle
  refreshInfo();
});

// Saved Settings reach a running run at its next cycle (and on Resume), in every
// analyzer mode: job, messages, send mode, analyzer mode and model, human timing, Telegram…
// The lead list, the input driver and the hardware profile change only between two steps (atRest).
let settingsChanged = false;
async function reloadRunSettings(atRest = true) {
  settingsChanged = !atRest;
  const s = await loadSettings();
  applySettings(s);
  if (!atRest) return;
  const profile = resolveProfile(s.performance.profile);
  if (profile.name !== run.profile.name) {
    run.profile = run.input.profile = profile;
    state.profile = profile.name;
    run.lastThumb = null; // thumbnails of two profiles differ in size
    log.info(`Performance profile: ${profile.name}`);
  }
  await switchDriver(s);
  if (s.task.feed !== run.feedText) await updateLeads(s.task.feed);
}

async function switchDriver(s) {
  const next = makeBackend(s, state.tabId);
  if (next.kind === run.backend.kind) return;
  await run.backend.dispose();
  await next.init(); // fails if DevTools is open on that tab
  run.backend = run.input.backend = next;
  state.driver = next.kind;
  log.info(`Input driver: ${next.kind}`);
}

// The list was changed in Settings: the leads already opened stay, the rest is replaced. Leads added after the
// last one was done start a new round, with a report of its own.
async function updateLeads(text) {
  run.feedText = text;
  const { urls, bad } = parseFeed(text);
  if (bad.length) log.warn(`Not a web address, skipped: ${bad.join(', ')}`);
  const rest = await failedLast(urls.filter((u) => !run.tried.has(leadKey(u))));
  const before = leadsLeft();
  if (run.done && rest.length) {
    Object.assign(run, { done: false, feed: [], feedIndex: -1, leadsDone: 0, results: { sent: 0, pending: 0, error: 0 } });
    Object.assign(run, { history: [], lastActions: [], lastThumb: null, lastAnalysisAt: 0 });
  }
  run.feed = [...run.feed.slice(0, run.feedIndex + 1), ...rest];
  state.left = leadsLeft();
  const total = run.feed.length;
  state.feed = total ? { index: run.feedIndex, total, url: run.feed[Math.max(run.feedIndex, 0)] } : null;
  if (state.left !== before) log.info(`Lead list changed: ${state.left} left`);
  publish();
}

function applySettings(s) {
  const old = run.settings;
  if (JSON.stringify(s) === JSON.stringify(old)) return;
  run.settings = s;
  run.input.human = s.human;
  run.input.showCursor = s.input.showCursor;
  setVerbose(s.debug.verbose);
  if (JSON.stringify(s.telegram) !== JSON.stringify(old.telegram)) {
    run.telegram.stopPolling();
    run.telegram = new Telegram(s.telegram);
  }
  const changed = Object.keys(s).filter((k) => JSON.stringify(s[k]) !== JSON.stringify(old[k]));
  log.info(`Settings applied to the run: ${changed.join(', ')}`);
  state.analyzer = s.analyzer.mode;
  if (s.analyzer.mode !== old.analyzer.mode) log.info(`Analyzer mode: ${old.analyzer.mode} → ${s.analyzer.mode}`);
  if (run.pick != null && run.pick >= s.messages.first.length) run.pick = pickMessage(s); // the picked message was removed
}

function pickMessage(settings) {
  const n = settings.messages.first.length;
  return n ? Math.floor(Math.random() * n) : null;
}

function inWindow(from, to, now) {
  const toMin = (s) => {
    const [a, b] = String(s).split(':').map(Number);
    return (a || 0) * 60 + (b || 0);
  };
  const cur = toMin(now);
  const s = toMin(from);
  const e = toMin(to);
  return s <= e ? cur >= s && cur <= e : cur >= s || cur <= e; // supports overnight windows
}

function overActionBudget() {
  const cutoff = Date.now() - 3_600_000;
  run.actionTimes = run.actionTimes.filter((t) => t > cutoff);
  return run.actionTimes.length >= run.settings.human.maxActionsPerHour;
}

// ---------- main loop ----------

// Sleeps, but not past a change in Settings.
async function restUntil(ms) {
  for (let left = ms; left > 0 && !settingsChanged; left -= 1000) await ctl.sleep(Math.min(1000, left));
}

// An error in a step stops the run with an alarm.
async function guarded(step) {
  try {
    return await step();
  } catch (e) {
    if (e instanceof StopSignal || ctl.stopped) throw new StopSignal();
    await halt('extension_error', e.message);
    throw new StopSignal();
  }
}

async function loop() {
  while (true) {
    await ctl.checkpoint();
    if (settingsChanged) await guarded(reloadRunSettings);
    const { settings, profile } = run;
    const h = settings.human;

    // Why the run must wait now, if it must. It goes on by itself, with the latest Settings.
    const limit = Number(h.dailySends) || 0;
    const limitReached = !!limit && (await sentToday()) >= limit;
    const wait = run.done ? 'done' : limitReached ? 'daily' : overActionBudget() ? 'hourly' : null;
    if (wait) {
      if (run.waiting !== wait) log.info({ done: 'The leads are done – still checking the inbox', daily: "Today's connections are sent – waiting for 6 AM Eastern", hourly: 'Hourly action limit reached – waiting' }[wait]);
      run.waiting = state.wait = wait;
      if (run.done) await endUnlessMonitoring(); // switched off in Settings meanwhile
      if ((run.done || limitReached) && monitorsAfterWork(settings)) await guarded(checkInboxOnly);
      ctl.set('break');
      await restUntil(30_000);
      continue;
    }
    if (run.waiting) {
      run.waiting = state.wait = null;
      await refreshInfo(); // a new day starts the count over
      await guarded(reloadRunSettings);
      continue;
    }

    ctl.set('running');
    const delay = await guarded(cycle);
    ctl.set('running');
    publish();
    const base = delay ?? humanBetween(h.loopMinSec, h.loopMaxSec) * 1000;
    await restUntil(Math.max(profile.minLoopSec * 1000, base * rnd(0.85, 1.2)));
  }
}

async function ensureContent(tabId, settings) {
  const pong = await sendToTab(tabId, { cmd: 'ping' }).catch(() => null);
  if (pong?.ok) return;
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content/content.js'] });
  await sendToTab(tabId, { cmd: 'configure', cfg: { showCursor: settings.input.showCursor } });
  log.debug('Content scripts injected');
}

// One observe → decide → act pass. Returns the suggested delay in ms (or null for default pacing).
async function cycle() {
  const { settings, profile, input, backend } = run;
  state.stats.cycles++;

  const tab = await chrome.tabs.get(state.tabId).catch(() => null);
  if (!tab) {
    await halt('extension_error', 'the linked tab was closed');
    throw new StopSignal();
  }
  if (backend.kind === 'debugger' && !backend.attached) {
    log.info('Re-attaching debugger');
    await backend.init();
  }
  await ensureContent(tab.id, settings);
  const vp = await sendToTab(tab.id, { cmd: 'viewport' });
  input.setViewport(vp);
  state.tabTitle = vp.title;

  let shot;
  try {
    shot = await captureTab(tab, { backend, profile, scale: Number(settings.analyzer.imageScale) || 1 });
  } catch (e) {
    if (e.message !== 'TAB_NOT_VISIBLE') throw e;
    log.warn(`Linked tab is not visible – bring it to the front${HAS_DEBUGGER ? ' (or use the debugger driver)' : ''}`);
    return 10_000;
  }

  const diff = diffThumbs(run.lastThumb, shot.thumb);
  run.lastThumb = shot.thumb;
  const stale = Date.now() - run.lastAnalysisAt > settings.task.forceAnalyzeEverySec * 1000;
  const inbox = await inboxDue(settings);
  if (run.inboxOnly && !inbox) return null;
  log.debug(`cycle ${state.stats.cycles}: diff=${Number.isFinite(diff) ? diff.toFixed(1) : '∞'} stale=${stale} inbox=${!!inbox}`);

  if (diff < settings.task.changeThreshold && !stale && !inbox) {
    await idleBehavior();
    return null;
  }
  if (settings.analyzer.mode === 'none') {
    run.lastAnalysisAt = Date.now();
    return null;
  }

  const req = {
    id: `${Date.now().toString(36)}-${state.stats.cycles}`,
    created: Date.now(),
    feed: state.feed,
    job: run.inboxOnly ? INBOX_JOB : settings.task.job,
    inboxOnly: run.inboxOnly,
    addNote: settings.messages.addNote,
    firstMessages: settings.messages.first,
    pickedMessage: run.pick,
    sendMode: settings.messages.sendMode,
    inbox,
    page: { url: vp.url, title: vp.title, viewport: { w: vp.w, h: vp.h } },
    history: run.history.slice(-settings.task.historyLength),
    lastActions: run.lastActions,
    image: { mime: 'image/jpeg', width: shot.width, height: shot.height, base64: await blobToBase64(shot.blob) },
  };

  ctl.set('waiting_ai');
  state.aiWaitingSince = Date.now();
  publish();
  log.info(`→ analyzer (${settings.analyzer.mode}) request ${req.id}`);
  const mirror = API_MODES.includes(settings.analyzer.mode) && settings.analyzer.mirrorToBridge;
  const model = activeModel(settings.analyzer);
  let result;
  try {
    result = await analyze(req, settings, ctl.signal);
  } catch (e) {
    if (mirror && !ctl.stopped) mirrorTurn(settings, { ...req, model, prompt: buildUserText(req), error: e.message });
    throw e;
  }
  ctl.set('running');
  if (result.usage) {
    const cost = estimateCost(model, result.usage);
    state.stats.cost += cost;
    const u = result.usage;
    log.debug(`tokens in=${u.input_tokens} cache_read=${u.cache_read_input_tokens || 0} cache_write=${u.cache_creation_input_tokens || 0} out=${u.output_tokens} ≈ $${cost.toFixed(4)}`);
  }
  if (mirror) {
    const { usage, model, ...answer } = result;
    mirrorTurn(settings, { ...req, model, usage, prompt: buildUserText(req), result: answer });
  }

  if (run.inboxOnly) {
    const refused = result.actions.filter((a) => !inboxAction(a));
    if (refused.length) log.warn(`Inbox check: ignored ${refused.map((a) => a.type).join(', ')}`);
    result.actions = result.actions.filter(inboxAction);
  }
  run.lastAnalysisAt = Date.now();
  state.stats.analyses++;
  state.lastSummary = result.summary;
  log.info(`← ${result.summary}`, result.actions);
  run.history.push({ t: Date.now(), summary: result.summary, actions: result.actions.map((a) => a.type) });
  if (run.history.length > 20) run.history.shift();
  if (inbox && result.inbox) await onInboxReport(result.inbox); // no report (panel closed) → still due next cycle

  if (result.actions.length) {
    await ctl.sleep(humanBetween(400, 1500)); // look at the screen before moving
    run.lastActions = await executeActions(result.actions, vp, shot);
    run.lastThumb = null; // force a verification look next cycle
  } else {
    run.lastActions = [];
  }
  if (run.nextPage) {
    run.nextPage = false;
    await openFeedPage(run.feedIndex + 1);
    return null;
  }
  return result.next_check_sec != null ? result.next_check_sec * 1000 : null;
}

// ---------- browsing ----------
// "browse": read the page like a person, with no screenshots or AI calls. Scrolls to random depths
// anywhere in the page (the height is re-read each stop, since sections load lazily), pauses to
// "read", drifts the mouse, sometimes backtracks, and ends back at the top.

async function browsePage(sec) {
  const { input } = run;
  const vp = await sendToTab(state.tabId, { cmd: 'viewport' });
  // Keep the wheel over the main column, away from docked side panels.
  await input.move({ x: rnd(vp.w * 0.22, vp.w * 0.45), y: rnd(vp.h * 0.35, vp.h * 0.8) });
  // Measured at the mouse: the page may scroll an inner container rather than the document.
  const geo = () => sendToTab(state.tabId, { cmd: 'scrollInfo', x: input.pos.x, y: input.pos.y });
  const end = Date.now() + clamp(sec ?? rnd(25, 70), 5, 300) * 1000;
  let g = await geo();
  let first = true;
  while (Date.now() < end) {
    g = await geo();
    const maxY = Math.max(0, g.height - g.view);
    if (maxY < 50) {
      log.warn('browse: nothing to scroll here');
      break;
    }
    // The first stop goes deep so the whole page gets covered; later stops land anywhere.
    const target = first ? rnd(0.55, 1) * maxY : rnd(0, 1) * maxY;
    first = false;
    // Travel there a screen or so at a time, glancing at each part on the way.
    let left = target - g.top;
    while (Math.abs(left) > 60 && Date.now() < end) {
      const step = Math.sign(left) * Math.min(Math.abs(left), rnd(0.5, 1.1) * g.view);
      await input.scroll(step);
      left -= step;
      await ctl.sleep(humanBetween(700, 2500));
    }
    await ctl.sleep(humanBetween(1500, 6000)); // read this part
    if (chance(0.4)) await input.fidget();
    if (chance(0.25)) {
      await input.scroll(-rnd(120, 320)); // re-read something just above
      await ctl.sleep(humanBetween(800, 2500));
    }
  }
  g = await geo();
  if (g.top > 0) {
    await input.scroll(-(g.top + 200));
    await ctl.sleep(humanBetween(300, 900));
    g = await geo();
    if (g.top > 0) await input.scroll(-(g.top + 200)); // smooth-scroll lag or lazy content
  }
  await ctl.sleep(humanBetween(1000, 3000));
  log.info(`Browsed the page (${(g.height / g.view).toFixed(1)} screens)`);
}

// ---------- inbox monitor ----------
// The last seen top of the Messaging list is kept in storage, so it survives Stop/Start.

async function inboxDue(settings) {
  const min = Number(settings.monitor.inboxEveryMin) || 0;
  if (min <= 0) return null;
  if (!inWindow(settings.monitor.windowStart, settings.monitor.windowEnd, easternTime())) return null;
  const { inbox } = await chrome.storage.local.get('inbox');
  if (inbox?.at && Date.now() - inbox.at < min * 60_000) return null;
  return { lastTop: inbox?.top || null, lastAt: inbox?.at || null };
}

// What the AI may do while only the inbox is checked: nothing that touches a lead or writes to anyone.
const inboxAction = (a) => ['click', 'scroll', 'wait', 'notify'].includes(a.type) || (a.type === 'key' && a.key === 'Escape');
const LEAD_BUTTON = /^\+?\s*(connect|follow|message|more|pending|send|add a note|accept|ignore|withdraw)\b/i;

// The inbox check while the leads are done or the daily limit is reached. A few looks, since the panel may
// have to be opened first; if it stays unreadable, try again later instead of asking the AI every cycle.
async function checkInboxOnly() {
  if (Date.now() < run.inboxRetryAt) return;
  const { history, lastActions } = run;
  Object.assign(run, { inboxOnly: true, history: [], lastActions: [] });
  try {
    for (let i = 0; i < 3; i++) {
      if (!(await inboxDue(run.settings))) return;
      const asked = state.stats.analyses;
      await cycle();
      if (state.stats.analyses === asked) return; // no screenshot (tab in the background): next time
      await ctl.sleep(humanBetween(1500, 4000));
    }
    if (await inboxDue(run.settings)) {
      run.inboxRetryAt = Date.now() + 15 * 60_000;
      log.warn('The Messaging panel could not be read – trying again in 15 minutes');
    }
  } finally {
    Object.assign(run, { inboxOnly: false, history, lastActions });
  }
}

async function onInboxReport(r) {
  await chrome.storage.local.set({ inbox: { top: r.top, at: Date.now() } });
  log.info(`Inbox check: top=${r.top} unread=[${r.unread.join(', ')}] accepted=[${r.accepted.join(', ')}]`);
  const { alerts } = run.settings.telegram;
  const lines = [];
  if (r.unread.length && alerts.newMessage) lines.push(`💬 New message${r.unread.length > 1 ? 's' : ''} from: ${r.unread.join(', ')}`);
  if (r.accepted.length && alerts.accepted) lines.push(`🤝 Accepted your invitation: ${r.accepted.join(', ')}`);
  if (lines.length) await run.telegram.send(lines.join('\n'));
}

// While nothing changes, act like a person reading: a small mouse drift, or a short scroll
// down and back up. Both go through the humanized input layer (curved paths, scroll bursts).
async function idleBehavior() {
  const h = run.settings.human;
  if (chance(h.idleMoveChance)) await run.input.fidget();
  else if (chance(h.idleScrollChance)) {
    const d = rnd(80, 240);
    await run.input.scroll(d);
    await ctl.sleep(humanBetween(800, 3000));
    await run.input.scroll(-d);
  }
}

async function targetPoint(a, vp) {
  let box = null;
  if (a.selector) {
    const r = await sendToTab(state.tabId, { cmd: 'resolve', selector: a.selector });
    if (!r?.ok) throw new Error(r?.error || 'resolve failed');
    if (!r.inView) throw new Error('target is outside the viewport – scroll first');
    box = r.box;
  } else if (a.box) {
    box = [a.box[0] * vp.w, a.box[1] * vp.h, a.box[2] * vp.w, a.box[3] * vp.h];
  } else if (a.x != null && a.y != null) {
    return jitterPoint({ x: a.x * vp.w, y: a.y * vp.h }, 4);
  } else {
    throw new Error('no target (x/y, box or selector)');
  }
  const [x1, y1, x2, y2] = box;
  return pointInBox([Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]);
}

// "connect" on a LinkedIn profile: the page finds the header's Connect (or More → Connect) in the DOM,
// and the human mouse clicks it. Never throws for a missing button – the model gets the reason
// (with the button labels that were there) and decides; only a broken page connection throws.
async function connectOnProfile(vp) {
  const { input } = run;
  const ask = (step) => sendToTab(state.tabId, { cmd: 'liConnect', step });
  const seen = (r) => (r.seen?.length ? ` (buttons seen: ${r.seen.join(' | ')})` : '');
  const clickBox = (box) => input.click(pointInBox(box));

  let r = await ask('row');
  if (!r?.ok) throw new Error(r?.error || 'the page did not answer');
  // The header may be scrolled away (e.g. after reading the page): wheel back to it like a person.
  for (let i = 0; i < 3 && r.box && !r.inView; i++) {
    await input.move({ x: rnd(vp.w * 0.22, vp.w * 0.45), y: rnd(vp.h * 0.35, vp.h * 0.7) });
    await input.scroll(r.box[1] < 0 ? r.box[1] - vp.h * 0.3 : r.box[3] - vp.h * 0.6);
    await ctl.sleep(humanBetween(500, 1200));
    r = await ask('row');
  }
  if (r.box && !r.inView) return { ok: false, error: 'the profile header button stays out of view' };
  if (r.state === 'pending') return { ok: true, note: 'the header shows Pending – already invited, nothing clicked' };
  if (r.state === 'connect') {
    await clickBox(r.box);
    return { ok: true, note: 'clicked Connect in the profile header' };
  }
  if (r.state !== 'more') return { ok: false, error: `no Connect, More or … button in the profile header${seen(r)}` };

  await clickBox(r.box);
  let m = { state: 'closed' };
  for (let i = 0; i < 6 && m.state === 'closed'; i++) {
    await ctl.sleep(humanBetween(450, 900)); // the menu animates open
    m = await ask('menu');
  }
  if (m.state === 'pending') {
    await input.press('Escape');
    return { ok: true, note: 'the More menu shows Pending – already invited, nothing clicked' };
  }
  if (m.state !== 'connect' || !m.inView) {
    if (m.state !== 'closed') await input.press('Escape');
    const why = m.state === 'closed' ? 'the More menu did not open' : m.state === 'connect' ? 'Connect in the More menu is off screen' : 'the More menu has no Connect';
    return { ok: false, error: `${why} (opened the ${r.how} button)${seen(m)} – menu closed` };
  }
  await ctl.sleep(readingDelayMs(m.seen?.join(' ') || '')); // read the menu items
  await clickBox(m.box);
  return { ok: true, note: `clicked Connect in the More/… menu (${r.how} button)` };
}

// The invitation modal, found in the DOM like "connect": "add_note" clicks Add a note (never "Send
// without a note"), "note" types into the note box and reports the counter, "send_invite" clicks the
// modal's Send once it is enabled. "send_without_note" is the only step when notes are off in Settings,
// and is refused otherwise. A missing button comes back as the reason, not as a crash.
async function inviteStep(a) {
  const { input } = run;
  const { addNote, sendMode } = run.settings.messages;
  const plain = a.type === 'send_without_note';
  if (plain && addNote) return { ok: false, error: 'refused – Settings say every invitation carries a note; nothing clicked' };
  if (plain && sendMode !== 'auto') return { ok: false, error: 'refused – SEND MODE is review: notify the human and pause; nothing clicked' };
  if (!plain && !addNote) return { ok: false, error: 'refused – notes are off in Settings; nothing clicked' };
  // The debugger sees iframes and closed shadow roots, where the content script found no modal; the
  // content script stays the fallback (DOM driver, or a CDP error) and a second opinion.
  const cdp = run.backend.kind === 'debugger' ? new CdpDom(run.backend) : null;
  const ask = async (step) => {
    let c = null;
    if (cdp) {
      c = await cdp.invite(step).catch((e) => ({ ok: true, state: 'no_dialog', seen: [`cdp: ${e.message}`] }));
      if (c.state !== 'no_dialog') return c;
    }
    const d = await sendToTab(state.tabId, { cmd: 'liInvite', step });
    if (d?.ok && d.state === 'no_dialog' && c) d.seen = [...(c.seen || []), ...(d.seen || [])];
    return d;
  };
  const seen = (r) => (r.seen?.length ? ` (buttons seen: ${r.seen.join(' | ')})` : '');
  const r = await ask({ add_note: 'add_note', note: 'field', send_invite: 'send', send_without_note: 'send_without_note' }[a.type]);
  if (!r?.ok) throw new Error(r?.error || 'the page did not answer');
  if (r.state === 'no_dialog') return { ok: false, error: `no invitation modal found in the page${seen(r)}` };
  if (r.state === 'none') {
    const what = { add_note: 'no "Add a note" button in the modal', note: 'no note box in the modal', send_invite: 'no Send button in the modal', send_without_note: 'no "Send without a note" button in the modal' }[a.type];
    return { ok: false, error: `${what}${seen(r)}` };
  }
  if (!r.inView) return { ok: false, error: 'the modal button is off screen' };
  if (a.type === 'add_note') {
    await input.click(pointInBox(r.box));
    return { ok: true, note: 'clicked Add a note' };
  }
  if (plain) {
    if (r.state === 'disabled') return { ok: false, error: '"Send without a note" is disabled – the modal may ask for an email address' };
    await input.click(pointInBox(r.box));
    return { ok: true, note: 'clicked Send without a note' };
  }
  if (a.type === 'send_invite') {
    if (r.state === 'disabled') return { ok: false, error: `Send is still disabled (counter ${r.counter || '?'}) – type the note first` };
    await input.click(pointInBox(r.box));
    return { ok: true, note: `clicked Send (counter was ${r.counter || '?'})` };
  }
  // note
  const text = String(a.text || '');
  await input.click(pointInBox(r.box));
  await ctl.sleep(humanBetween(200, 700));
  if (r.length) await input.clearField(); // something is in the box already (e.g. a retry)
  await input.type(text);
  await ctl.sleep(humanBetween(300, 800));
  const after = await ask('field');
  const typed = after?.length ?? -1;
  const match = typed === text.length ? 'matches the text' : `the text has ${text.length}`;
  return { ok: true, note: `typed the note – the box holds ${typed} characters (${match}), counter ${after?.counter || '?'}` };
}

// Buttons a box click must never hit (a mis-guessed box sends without a note / opens a Sales Navigator list).
// "Send without a note" is allowed only when the user turned notes off and lets the AI send.
const forbiddenClick = (label, m) =>
  /save in sales navigator/i.test(label) || (/send without a note/i.test(label) && (m.addNote || m.sendMode !== 'auto'));

const COUNTED = new Set(['click', 'double_click', 'type', 'key', 'scroll', 'connect', 'add_note', 'note', 'send_invite', 'send_without_note']);

async function executeActions(actions, vp, shot) {
  const { input, settings, telegram } = run;
  const h = settings.human;
  const report = [];
  for (const a of actions) {
    await ctl.checkpoint();
    const rec = { type: a.type, ok: true };
    try {
      if (COUNTED.has(a.type) || a.type === 'hover') await ctl.sleep(humanBetween(h.thinkMinMs, h.thinkMaxMs));
      switch (a.type) {
        case 'click':
        case 'double_click':
        case 'hover': {
          const pt = await targetPoint(a, vp);
          if (a.type === 'hover') {
            await input.move(pt);
            break;
          }
          // Look under the point first (debugger: through iframes/shadow roots; DOM driver: the content
          // script, through shadow roots): a guessed box must never land on a button the job forbids,
          // and the label tells the model what it really clicked.
          const hit = run.backend.kind === 'debugger'
            ? await new CdpDom(run.backend).labelAt(pt.x, pt.y).catch(() => null)
            : await sendToTab(state.tabId, { cmd: 'labelAt', x: pt.x, y: pt.y }).then((r) => (r?.ok ? r.label : null), () => null);
          if (hit && (forbiddenClick(hit, settings.messages) || (run.inboxOnly && LEAD_BUTTON.test(hit)))) {
            Object.assign(rec, { ok: false, error: `refused – the box is on "${hit}", which must not be clicked; nothing clicked` });
            log.warn(`click refused on "${hit}"`);
            rec.abort = true; // the rest of this turn was planned on top of that click
            break;
          }
          await input.click(pt, { double: a.type === 'double_click' });
          if (hit != null) rec.note = hit ? `clicked "${hit}"` : 'clicked page content (no button there)';
          break;
        }
        case 'type':
          if (a.selector || a.box || a.x != null) {
            await input.click(await targetPoint(a, vp));
            await ctl.sleep(humanBetween(200, 700));
          }
          if (a.clear) await input.clearField();
          await input.type(a.text || '');
          break;
        case 'key':
          await input.press(a.key || 'Enter');
          break;
        case 'scroll':
          await input.scroll(clamp(a.dy ?? 300, -5000, 5000));
          break;
        case 'browse':
          await browsePage(a.sec);
          break;
        case 'connect': {
          const r = await connectOnProfile(vp);
          Object.assign(rec, r);
          (r.ok ? log.info : log.warn)(`connect: ${r.ok ? r.note : r.error}`);
          break;
        }
        case 'add_note':
        case 'note':
        case 'send_invite':
        case 'send_without_note': {
          const r = await inviteStep(a);
          Object.assign(rec, r);
          (r.ok ? log.info : log.warn)(`${a.type}: ${r.ok ? r.note : r.error}`);
          break;
        }
        case 'wait':
          await ctl.sleep(clamp(a.ms ?? 1000, 0, 600_000));
          break;
        case 'notify':
          if (ALERTS[a.alert]) {
            await halt(a.alert, a.text || state.lastSummary, a.photo ? shot.blob : null);
            throw new StopSignal();
          }
          await telegram.send(`💬 ${a.text || state.lastSummary}`, a.photo ? shot.blob : null);
          break;
        case 'next':
          // The API schema makes "outcome" required, so the "next" that only opens page 1 carries one too.
          if (OUTCOMES.includes(a.outcome) && run.feedIndex >= 0) await countResult(a.outcome);
          if (run.feed.length) run.nextPage = true;
          else log.warn('"next" ignored – the feed is empty');
          break;
        case 'pause':
          log.warn(`Analyzer paused the run: ${a.reason || a.text || ''}`);
          ctl.pause();
          break;
        case 'stop':
          await stop(`analyzer: ${a.reason || a.text || 'done'}`);
          break;
      }
      if (COUNTED.has(a.type)) {
        run.actionTimes.push(Date.now());
        state.stats.actions++;
      }
    } catch (e) {
      if (e instanceof StopSignal || ctl.stopped) throw new StopSignal();
      await halt('extension_error', `action ${a.type} failed: ${e.message}`);
      throw new StopSignal();
    }
    report.push(rec);
    if (rec.abort) break;
    if (run.nextPage) break; // the page is done; anything after "next" is skipped
  }
  return report;
}
