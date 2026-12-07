// API keys of the analyzer providers (Claude, Gemini): their check and status line (Settings → Analyzer).
// Each provider has its own key, so both can be saved and the mode picks one.
// A key is never shown back, only its last 4 characters and where it comes from.

export const mask = (k) => (k ? `…${k.slice(-4)}` : '');

// field: settings.analyzer.<field> · env: .env key · store: storage key of the last check
export const PROVIDERS = {
  anthropic: {
    name: 'Claude API',
    vendor: 'Anthropic',
    field: 'apiKey',
    env: 'ANTHROPIC_API_KEY',
    store: 'apiKeyCheck',
    placeholder: 'sk-ant-…',
    looksRight: (k) => /^sk-ant-/.test(k),
    hint: 'a Claude API key starts with sk-ant-',
    // Listing the models needs a valid key and costs no tokens.
    probe: (key) =>
      fetch('https://api.anthropic.com/v1/models?limit=1', {
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
        signal: AbortSignal.timeout(10_000),
      }),
    rejected: (res) => res.status === 401 || res.status === 403,
  },
  gemini: {
    name: 'Gemini API',
    vendor: 'Google',
    field: 'geminiKey',
    env: 'GEMINI_API_KEY',
    store: 'geminiKeyCheck',
    placeholder: 'AIza… (Google AI Studio)',
    looksRight: (k) => /^[A-Za-z0-9_.-]{30,}$/.test(k),
    hint: 'a Gemini API key from Google AI Studio is one long string of letters, digits, - and _',
    probe: (key) =>
      fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', {
        headers: { 'x-goog-api-key': key },
        signal: AbortSignal.timeout(10_000),
      }),
    // A bad key is a 400 "API key not valid" (INVALID_ARGUMENT), a blocked one 401/403.
    rejected: (res) => [400, 401, 403].includes(res.status),
  },
};

// A cheap check that costs no tokens. The result is kept (PROVIDERS[p].store), matched to the key by
// its last 4 characters.
export async function checkKey(key, provider = 'anthropic') {
  const p = PROVIDERS[provider];
  let r;
  try {
    const res = await p.probe(key);
    if (p.rejected(res)) r = { ok: false, error: 'the API rejected this key' };
    else r = { ok: true, verified: res.ok, note: res.ok ? 'key works' : `could not fully check it (HTTP ${res.status})` };
  } catch (e) {
    r = { ok: true, verified: false, note: `could not check it (${e.message})` };
  }
  await chrome.storage.local.set({ [p.store]: { ...r, last4: key.slice(-4), at: Date.now() } });
  return r;
}

const MODE_TEXT = {
  bridge: 'Debug mode – Claude Code answers through the bridge',
  none: 'No AI mode',
  anthropic: 'Claude API mode',
  gemini: 'Gemini API mode',
};

// { text, cls } for the provider's saved key in the given mode. cls: good | warn | bad | muted
export async function keyStatus(key, mode, env, where = 'in Settings → Analyzer', provider = 'anthropic') {
  const p = PROVIDERS[provider];
  const { [p.store]: chk } = await chrome.storage.local.get(p.store);
  key = String(key || '').trim();
  if (mode !== provider) {
    const note = key ? ` (a key ${mask(key)} is saved for ${p.name} mode)` : '';
    return { text: `${MODE_TEXT[mode] || mode}; this key is not used${note}.`, cls: 'muted' };
  }
  if (!key) return { text: `⚠ No ${p.name} key saved – enter it ${where} and press Save key. Start will not run without it.`, cls: 'bad' };
  const from = key === env[p.env] ? 'from .env' : 'saved';
  const checked = chk && chk.last4 === key.slice(-4) ? chk : null;
  const when = checked && new Date(checked.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  if (checked?.ok === false) return { text: `✗ API key ${mask(key)} ${from} – rejected by the API (${when}). Enter a new one.`, cls: 'bad' };
  if (checked?.verified) return { text: `✓ API key ${mask(key)} ${from} – verified ${when}. ${p.name} mode is ready.`, cls: 'good' };
  return { text: `✓ API key ${mask(key)} ${from} – not verified yet (${checked?.note || 'press Save key to check it'}).`, cls: 'warn' };
}
