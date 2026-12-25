// Analyzer providers. All return the same sanitized result shape (see schema.js).
//  - bridge:    debug mode. POSTs to the local bridge; Claude Code reads the request and answers.
//  - anthropic: production. Calls the Claude Messages API directly with an API key.
//  - gemini:    production. Calls the Gemini API (generateContent) directly with a Google AI Studio key.
//  - none:      no AI: the run only looks and does nothing (testing; not offered in Settings).
// Both API modes get the same system text, per-turn text, screenshot and JSON schema, so a run behaves
// the same whichever model answers.

import { RESULT_SCHEMA, SYSTEM_PROMPT, sanitizeResult } from './schema.js';

// Replaces the job's note steps, so it also works with a job text the user wrote for sending notes.
const noNoteText = (auto) => `${auto ? 'auto – send the invitation yourself.' : 'review – do NOT send the invitation: notify the human and pause; they send it and resume.'}

NOTES: off – invitations go out WITHOUT a note. This replaces every job step about adding, typing or sending a note;
add_note, note and send_invite are refused. The other job steps (browse, connect, limits, errors, outcomes) stay.
- Invitation modal open after "connect": ${auto
    ? 'answer {"type":"send_without_note"} – the extension clicks "Send without a note". If it FAILED with "no invitation modal found" although the modal is on the screenshot, click the "Send without a note" button by box.'
    : 'notify "Review: invitation ready for <Full Name> – click Send without a note, then Resume" (photo) and pause. Never click "Send without a note" yourself.'}
- A note box is open instead: press Escape, then "connect" again.
- No modal, but a toast says the invitation was sent or the row shows Pending after "clicked Connect": it was sent
  right away – answer next with outcome "sent".
- A missing "Add a note" button or a Premium offer for notes is not an error here.
- After sending, verify as the job says (toast / Pending), then next with outcome "sent".`;

// The job while the lead work is over for now: only the inbox is checked.
export const INBOX_JOB = `Inbox check only. The lead work is finished or waiting, so do nothing on the profile or page itself.
Read LinkedIn's Messaging panel as the prompt's INBOX CHECK says and report it in "inbox".
If the panel is collapsed, click its header once to open it; the next screenshot shows the list. Never open a
conversation, write, connect, or answer "next". Allowed actions: click, scroll, wait, key Escape, notify.
If a login page, captcha or security check is shown: notify with alert "linkedin_error" (photo).`;

export function buildUserText(req) {
  const hist = req.history.length
    ? req.history.map((h) => `- ${new Date(h.t).toLocaleTimeString()} ${h.summary} → ${h.actions.join(', ') || 'no actions'}`).join('\n')
    : '(none)';
  const last = req.lastActions.length
    ? req.lastActions.map((a) => `- ${a.type}: ${a.ok ? `ok${a.note ? ' – ' + a.note : ''}` : 'FAILED ' + a.error}`).join('\n')
    : '(none)';
  const f = req.feed;
  const feed = req.inboxOnly
    ? '(lead work is finished or waiting – inbox check only)'
    : !f
    ? '(no feed – working on the linked tab as it is)'
    : f.index < 0
      ? `not opened yet (${f.total} pages) – "next" opens page 1: ${f.url}`
      : `page ${f.index + 1} of ${f.total} – ${f.url}${f.index + 1 === f.total ? ' (last)' : ''}`;
  const noNote = req.addNote === false;
  const first = !noNote && !req.inboxOnly && req.firstMessages?.length
    ? `\n\nSAVED FIRST MESSAGES (use only when the job asks for one):\n${req.firstMessages.map((m, i) => `${i + 1}. ${m.replace(/\n/g, '\n   ')}`).join('\n')}`
    : '';
  const pick = !noNote && !req.inboxOnly && req.firstMessages?.length && req.pickedMessage != null
    ? `\n\nMESSAGE FOR THIS PAGE: #${req.pickedMessage + 1} (picked at random for this page)`
    : '';
  const auto = req.sendMode === 'auto';
  const send = noNote
    ? noNoteText(auto)
    : auto
    ? 'auto – after typing a message, click Send yourself.'
    : 'review – after typing a message, do NOT click Send: notify the human and pause; they send it and resume.';
  const ib = req.inbox;
  const inbox = !ib
    ? ''
    : `\n\nINBOX CHECK DUE: look at the Messaging panel (docked on the right). Besides your job actions, add
"inbox": {"top": first real conversation's name (skip "Sponsored" ads), "unread": names shown blue/bold, "accepted": [...]}.
Previous top: ${ib.lastTop ? `"${ib.lastTop}" (${new Date(ib.lastAt).toLocaleString()})` : '(none – first check, accepted = [])'}.
Conversations listed above the previous top that are NOT unread are people who accepted the invitation
(put them in accepted). If the panel is collapsed, click its header to open it and leave "inbox" out this turn.`;
  return `FEED: ${feed}${first}${pick}${req.inboxOnly ? '' : `\n\nSEND MODE: ${send}`}${inbox}\n\nPAGE: ${req.page.title}\nURL: ${req.page.url}\nLOCAL TIME: ${new Date(req.created).toString()}\n\nRESULT OF YOUR LAST ACTIONS:\n${last}\n\nRECENT HISTORY:\n${hist}`;
}

// The job is fixed for a run, so it belongs with the system prompt (cacheable), not the per-turn text.
const jobText = (req) => `JOB (what to do on each page):\n${req.job || '(none given – observe and report only)'}`;

// The API modes (they cost money, report usage and can be mirrored to the bridge).
export const API_MODES = ['anthropic', 'gemini'];

// The model the current mode calls (null in bridge / none mode).
export const activeModel = (a) => (a.mode === 'anthropic' ? a.model : a.mode === 'gemini' ? a.geminiModel : null);

// Returns the sanitized result, plus { usage, model } in the API modes (usage in Claude's field names).
export async function analyze(req, settings, signal) {
  const a = settings.analyzer;
  if (a.mode === 'none') return { summary: '(watch-only mode)', actions: [], next_check_sec: null };
  if (a.mode === 'bridge') return sanitizeResult(await viaBridge(req, a, signal));
  if (API_MODES.includes(a.mode)) {
    const { result, usage, model } = await (a.mode === 'gemini' ? viaGemini : viaAnthropic)(req, a, signal);
    return { ...sanitizeResult(result), usage, model };
  }
  throw new Error(`unknown analyzer mode ${a.mode}`);
}

// A bridge error (HTTP 500, e.g. a data file OneDrive held) is tried once more before it stops the run.
async function viaBridge(req, a, signal) {
  try {
    return await bridgeOnce(req, a, signal);
  } catch (e) {
    if (signal.aborted || !/^bridge: bridge error/.test(e.message)) throw e;
    await new Promise((r) => setTimeout(r, 3000));
    return bridgeOnce(req, a, signal);
  }
}

async function bridgeOnce(req, a, signal) {
  const timeout = AbortSignal.timeout((a.bridgeTimeoutSec + 15) * 1000);
  const url = a.bridgeUrl.replace(/\/$/, '');
  const res = await fetch(`${url}/analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...req, system: `${SYSTEM_PROMPT}\n\n${jobText(req)}`, prompt: buildUserText(req), timeoutSec: a.bridgeTimeoutSec }),
    signal: AbortSignal.any([signal, timeout]),
  }).catch((e) => {
    if (signal.aborted || timeout.aborted) throw e;
    throw new Error(`bridge not reachable at ${url} (${e.message}) – is bridge/bridge.py running? Check Settings → Analyzer → Bridge URL.`);
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) throw new Error(`bridge: ${body.error || res.status}`);
  return body.result;
}

async function viaAnthropic(req, a, signal) {
  if (!a.apiKey) throw new Error('No Claude API key – enter it in Settings → Analyzer and press Save key');
  // Server-side refusal fallback: a declined request is retried on a suitable model. Haiku has none.
  const fallback = !a.model.startsWith('claude-haiku');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': a.apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
      ...(fallback && { 'anthropic-beta': 'server-side-fallback-2026-07-01' }),
    },
    body: JSON.stringify({
      model: a.model,
      max_tokens: 16000,
      ...(fallback && { fallbacks: 'default' }),
      // Same bytes every turn → cached after the first call (the breakpoint covers both blocks).
      system: [
        { type: 'text', text: SYSTEM_PROMPT },
        { type: 'text', text: jobText(req), cache_control: { type: 'ephemeral' } },
      ],
      output_config: { effort: a.effort, format: { type: 'json_schema', schema: RESULT_SCHEMA } },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: req.image.mime, data: req.image.base64 } },
            { type: 'text', text: buildUserText(req) },
          ],
        },
      ],
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
  });
  const msg = await res.json();
  if (!res.ok) throw new Error(`API ${res.status}: ${msg?.error?.message || 'error'}`);
  if (msg.stop_reason === 'refusal') throw new Error(`API refusal: ${msg.stop_details?.explanation || ''}`);
  if (msg.stop_reason === 'max_tokens') throw new Error('API output truncated (max_tokens)');
  const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return { result: JSON.parse(text), usage: msg.usage, model: msg.model };
}

// ---------- Gemini ----------

// The Gemini API takes JSON Schema in responseJsonSchema, but an enum holding null without a type
// (notify's "alert") is spelled as an explicit union there: anyOf [string enum, null].
function geminiSchema(s) {
  if (Array.isArray(s)) return s.map(geminiSchema);
  if (!s || typeof s !== 'object') return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) out[k] = k === 'enum' ? v : geminiSchema(v);
  if (Array.isArray(out.enum) && out.enum.includes(null) && !out.type) {
    const { enum: values, ...rest } = out;
    return { ...rest, anyOf: [{ type: 'string', enum: values.filter((v) => v !== null) }, { type: 'null' }] };
  }
  return out;
}
const GEMINI_SCHEMA = geminiSchema(RESULT_SCHEMA);

async function viaGemini(req, a, signal) {
  if (!a.geminiKey) throw new Error('No Gemini API key – enter it in Settings → Analyzer and press Save key');
  const model = a.geminiModel;
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': a.geminiKey },
    body: JSON.stringify({
      // Same bytes every turn and first in the request → Gemini's implicit cache can reuse it.
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }, { text: jobText(req) }] },
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: req.image.mime, data: req.image.base64 } },
            { text: buildUserText(req) },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        responseJsonSchema: GEMINI_SCHEMA,
        maxOutputTokens: 16000, // thinking tokens count toward it
        thinkingConfig: { thinkingLevel: a.effort }, // low | medium | high – accepted by every model listed in Settings
      },
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
  });
  const msg = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Gemini API ${res.status}: ${msg?.error?.message || msg?.error?.status || 'error'}`);
  if (msg.promptFeedback?.blockReason) throw new Error(`Gemini API refusal: prompt blocked (${msg.promptFeedback.blockReason})`);
  const cand = msg.candidates?.[0];
  if (!cand) throw new Error('Gemini API returned no answer');
  if (cand.finishReason === 'MAX_TOKENS') throw new Error('Gemini API output truncated (MAX_TOKENS)');
  if (cand.finishReason && cand.finishReason !== 'STOP') throw new Error(`Gemini API stopped: ${cand.finishReason}`);
  const text = (cand.content?.parts || []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    throw new Error(`Gemini API answer is not JSON: ${text.slice(0, 120)}`);
  }
  // Usage in Claude's field names, so the cost estimate, the log and the mirror read both the same way.
  // promptTokenCount includes the cached part; thinking is billed as output.
  const u = msg.usageMetadata || {};
  const cached = u.cachedContentTokenCount || 0;
  const usage = {
    input_tokens: Math.max(0, (u.promptTokenCount || 0) - cached),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
    output_tokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0),
  };
  return { result, usage, model };
}

export async function bridgeHealth(url) {
  const res = await fetch(`${url.replace(/\/$/, '')}/health`, { signal: AbortSignal.timeout(3000) });
  return res.json();
}

// USD per 1M tokens [input, output, cache read?] – for the rough cost shown in the popup (Settings lists
// the same). `next` = scheduled new prices from a date on (Google pricing page, checked 2026-11-17).
const PRICES = {
  'claude-opus-5-5': [4, 20],
  'claude-sonnet-5-5': [2, 10],
  'claude-haiku-5-5': [0.1, 0.5],
  'claude-fable-5-1': [10, 50],
  'gemini-4-argon': [2, 10, 0.1, { from: '2026-12-01', p: [4, 20, 0.2] }],
  'gemini-4-hydrogen': [1.5, 7.5, 0.075],
  'gemini-3.8-flash': [0.75, 3.75, 0.075, { from: '2027-01-01', p: [1.5, 7.5, 0.15] }],
  'gemini-3.5-flash-lite': [0.3, 2.5, 0.03],
};

function priceOf(model, now = new Date()) {
  const row = PRICES[model] || (String(model).startsWith('gemini') ? PRICES['gemini-3.8-flash'] : PRICES['claude-opus-5-5']);
  const next = row[3];
  return next && now >= new Date(`${next.from}T00:00`) ? next.p : row;
}

// Approximate: cache writes billed at 1.25× input (Claude), cache reads at the listed price or 0.1× input.
export function estimateCost(model, u) {
  const [pin, pout, pcache = pin * 0.1] = priceOf(model);
  if (!u) return 0;
  const input = ((u.input_tokens || 0) + 1.25 * (u.cache_creation_input_tokens || 0)) * pin + (u.cache_read_input_tokens || 0) * pcache;
  return (input + (u.output_tokens || 0) * pout) / 1e6;
}

// Fire-and-forget copy of a finished Claude/Gemini API turn to the bridge (/mirror), for watching a run.
export function mirrorTurn(settings, turn) {
  const url = settings.analyzer.bridgeUrl.replace(/\/$/, '');
  fetch(`${url}/mirror`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(turn),
    signal: AbortSignal.timeout(5000),
  }).catch(() => {}); // bridge not running → nothing to do
}
