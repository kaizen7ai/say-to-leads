const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);
const show = (id, on) => $(id).classList.toggle('hidden', !on);
let state = null;
let actError = ''; // a refused button press; stays until the next press (state.error is the engine's own)

const STATUS = { idle: 'Idle', running: 'Working', waiting_ai: 'Waiting for AI', paused: 'Paused', break: 'On break', watching: 'Watching' };

// Registration state, shown when it keeps the extension from getting leads.
const SETUP = {
  none: 'Register this extension with the server to receive leads.',
  rejected: 'The server declined the registration. Register again.',
  pending: 'Waiting for the server to approve this extension.',
  registered: 'Registered. The server has not assigned a channel yet.',
};
// Why the schedule does not start anything by itself.
const HOLD = {
  stop: 'Stopped by you. The schedule waits until you press Start, or until tomorrow.',
  error: 'Stopped by an error. Check it, then press Start.',
  done: 'The URL list is finished. Press Start to run it again.',
};

const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// [headline, detail]: what is going on now, in one line, and what comes next.
function describe() {
  const s = state.status;
  const sc = state.sched?.on ? state.sched : null;
  const f = state.inRun ? state.feed : null;
  const lead = !f ? (state.inRun ? 'Working on the linked tab' : '') : f.index < 0 ? 'Opening the first page' : `Page ${f.index + 1} of ${f.total}`;
  const later = sc && sc.slot < 0 ? (sc.next ? `The next interval starts at ${sc.next}.` : 'Done for today.') : '';
  switch (s) {
    case 'running':
      return [lead, sc?.until ? `Working until ${sc.until}` : ''];
    case 'waiting_ai':
      return [lead, `Waiting for the AI${state.aiWaitingSince ? ` · ${Math.round((Date.now() - state.aiWaitingSince) / 1000)} s` : ''}`];
    case 'paused':
      return ['Paused', lead ? `${lead}. Press Resume to go on.` : 'Press Resume to go on.'];
    case 'watching':
      return ['Waiting for new leads', 'Starts by itself when the server sends some.'];
    case 'break':
      if (state.breakUntil) return ['Break between leads', `Next lead at about ${clock(state.breakUntil)}`];
      return later ? ['Outside the schedule', later] : ['Taking a break', 'Outside the work hours, or the hourly action limit is reached.'];
  }
  if (!state.tabId) return ['Link a tab to begin', 'Open the page to work in, then press “Link this tab”.'];
  if (sc?.hold && HOLD[sc.hold]) return ['Not running', HOLD[sc.hold]];
  return ['Ready to start', later];
}

function render() {
  if (!state) return;
  const s = state.status;
  const active = s !== 'idle';
  $('status').textContent = STATUS[s] || s;
  $('status').className = `pill ${s}`;
  $('name').textContent = state.relay?.name || '';
  const [headline, detail] = describe();
  $('headline').textContent = headline;
  $('detail').textContent = detail;

  $('tabTitle').textContent = state.tabTitle || (state.tabId ? `Tab #${state.tabId}` : 'None');
  $('tabTitle').title = state.tabTitle || '';
  $('link').textContent = state.tabId ? 'Unlink' : 'Link this tab';
  $('link').disabled = active;
  $('link').title = active ? 'Press Stop first' : '';

  // Only the buttons that do something now.
  show('start', !active);
  $('start').disabled = !state.tabId;
  $('start').title = state.tabId ? '' : 'Link a tab first';
  show('resume', s === 'paused');
  show('pause', active && s !== 'paused');
  show('stop', active);

  const sc = state.sched;
  $('schedOn').checked = !!sc?.on;
  $('schedNote').textContent = !sc
    ? ''
    : !sc.on
      ? 'Off. Works whenever you press Start, with no daily limit.'
      : sc.slot >= 0
        ? `Current interval ends at ${sc.until}`
        : sc.next
          ? `Next interval at ${sc.next}`
          : 'Done for today';
  show('today', !!(sc?.on && sc.target));
  if (sc?.on && sc.target) {
    $('todayText').textContent = `${sc.sent} of ${sc.target}`;
    $('todayBar').max = sc.target;
    $('todayBar').value = Math.min(sc.sent, sc.target);
  }

  $('summary').textContent = state.lastSummary || '';
  show('summaryBox', !!state.lastSummary);
  const error = actError || state.error || '';
  $('error').textContent = error;
  show('error', !!error);
  const setup = state.source === 'server' && SETUP[state.relay?.status];
  $('setupText').textContent = setup || '';
  show('setup', !!setup);

  for (const k of ['cycles', 'analyses', 'actions', 'events']) $(k).textContent = state.stats[k];
  const bits = [];
  if (state.source === 'server') bits.push(`${state.queued || 0} in queue`);
  if (state.stats.cost) bits.push(`about $${state.stats.cost.toFixed(2)} spent`);
  if (state.analyzer) bits.push(`AI: ${state.analyzer}`);
  if (state.driver) bits.push(`input: ${state.driver}`);
  if (state.profile) bits.push(`profile: ${state.profile}`);
  $('meta').textContent = bits.join(' · ');
}

function addLog(line) {
  const el = document.createElement('div');
  el.className = line.level;
  const t = new Date(line.t).toLocaleTimeString();
  el.textContent = `${t} ${line.msg}${line.data !== undefined ? ' ' + JSON.stringify(line.data) : ''}`;
  const box = $('log');
  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
  box.appendChild(el);
  while (box.children.length > 200) box.firstChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight;
}

async function act(type, extra = {}) {
  actError = '';
  const r = await send({ type, ...extra }).catch((e) => ({ error: e.message }));
  // A failed Start is kept by the engine (state.error), so it is not shown from here as well.
  if (!r?.ok && type !== 'start') actError = r?.error || 'That did not work. Try again.';
  render();
}

$('start').onclick = () => act('start');
$('pause').onclick = () => act('pause');
$('resume').onclick = () => act('resume');
$('stop').onclick = () => act('stop');
$('clear').onclick = () => {
  $('log').textContent = '';
  act('clearLogs');
};
$('settings').onclick = () => chrome.runtime.openOptionsPage();
$('setupOpen').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html#registration') });
$('schedOn').onchange = (e) => act('setSchedule', { enabled: e.target.checked });
$('link').onclick = async () => {
  if (state?.tabId) return act('unlinkTab');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) act('linkTab', { tabId: tab.id });
};

$('version').textContent = `Version ${chrome.runtime.getManifest().version}`;

// The log stays open or closed as it was left.
$('more').open = localStorage.getItem('more') === '1';
$('more').ontoggle = () => {
  localStorage.setItem('more', $('more').open ? '1' : '0');
  $('log').scrollTop = $('log').scrollHeight;
};

chrome.runtime.onMessage.addListener((m) => {
  if (m.type === 'state') {
    state = m.state;
    render();
  } else if (m.type === 'log') addLog(m.line);
});

setInterval(() => state?.aiWaitingSince && render(), 1000);

(async () => {
  const r = await send({ type: 'getState' });
  if (!r?.ok) return;
  state = r.state;
  render();
  r.logs.slice(-150).forEach(addLog);
})();
