const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);
const show = (id, on) => $(id).classList.toggle('hidden', !on);
let state = null;
let actError = ''; // a refused button press; stays until the next press (state.error is the engine's own)

const STATUS = { idle: 'Idle', running: 'Working', waiting_ai: 'Waiting for AI', paused: 'Paused', break: 'On break' };

// Why a run is waiting (state.wait).
const WAIT = {
  daily: ['Done for today', "Today's connections are sent. The run goes on after 6 AM Eastern Time if the browser stays open."],
  done: ['All leads are done', 'Still checking the inbox. Press Stop to end.'],
  hourly: ['Taking a break', 'The hourly action limit is reached. Goes on by itself.'],
};

const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// [headline, detail]: what is going on now, in one line, and what comes next.
function describe() {
  const s = state.status;
  const f = state.inRun ? state.feed : null;
  const lead = state.inRun && state.wait ? 'Checking the inbox' : !f ? 'Working on the linked tab' : f.index < 0 ? 'Opening the first lead' : `Lead ${f.index + 1} of ${f.total}`;
  switch (s) {
    case 'running':
      return [lead, ''];
    case 'waiting_ai':
      return [lead, `Waiting for the AI${state.aiWaitingSince ? ` · ${Math.round((Date.now() - state.aiWaitingSince) / 1000)} s` : ''}`];
    case 'paused':
      return ['Paused', `${lead}. Press Resume to go on.`];
    case 'break':
      if (state.breakUntil) return ['Break between leads', `Next lead at about ${clock(state.breakUntil)}`];
      return WAIT[state.wait] || ['Taking a break', ''];
  }
  if (!state.tabId) return ['Link a tab to begin', 'Open LinkedIn, then press “Link this tab”.'];
  if (state.leads && state.done >= state.leads) return ['All leads are done', 'Add new leads in Settings, or start over.'];
  if (state.done) return ['Ready to start', `${state.done} of ${state.leads} leads are done. Start goes on with the rest.`];
  return ['Ready to start', state.leads ? `${state.leads} lead${state.leads > 1 ? 's' : ''} in your list` : ''];
}

function render() {
  if (!state) return;
  const s = state.status;
  const active = s !== 'idle';
  $('status').textContent = STATUS[s] || s;
  $('status').className = `pill ${s}`;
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

  const { sent, limit } = state.today;
  show('today', !!limit);
  $('sentToday').textContent = sent;
  $('moreToday').textContent = limit ? Math.max(0, limit - sent) : 'No limit';
  $('leadsLeft').textContent = state.inRun ? state.left : state.leads - state.done;
  $('todayBar').max = limit || 1;
  $('todayBar').value = Math.min(sent, limit);

  $('summary').textContent = state.lastSummary || '';
  show('summaryBox', !!state.lastSummary);
  const error = actError || state.error || '';
  $('error').textContent = error;
  show('error', !!error);
  show('setup', !active && !state.leads);
  show('startOver', !active && state.done > 0);

  for (const k of ['cycles', 'analyses', 'actions']) $(k).textContent = state.stats[k];
  const bits = [];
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
// Asks once more on the button itself: the finished leads would all be visited again.
let sure = null;
function askAgain(on) {
  clearTimeout(sure);
  sure = on ? setTimeout(() => askAgain(false), 5000) : null;
  $('startOver').textContent = on ? 'Forget finished leads? Press again' : 'Start over';
}
$('startOver').onclick = () => {
  const confirmed = !!sure;
  askAgain(!confirmed);
  if (confirmed) act('startOver');
};
$('clear').onclick = () => {
  $('log').textContent = '';
  act('clearLogs');
};
$('settings').onclick = () => chrome.runtime.openOptionsPage();
$('setupOpen').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html#leads') });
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
