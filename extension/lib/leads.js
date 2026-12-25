// The lead list of Settings → Leads & job: one URL per line; blank lines and #comments are skipped, a
// missing scheme means https.

export const feedLines = (text) => String(text || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

function toUrl(line) {
  if (/\s/.test(line)) return null; // Chrome would accept "John Smith" as a host name
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(line) ? line : `https://${line}`);
    return /^https?:$/.test(u.protocol) && /\.|^localhost$/.test(u.hostname) ? u : null;
  } catch {
    return null;
  }
}

// One key per page, however its link is written: www, a final slash, and on LinkedIn also capitals and
// ?parameters make no difference.
export function leadKey(line) {
  const u = toUrl(line);
  if (!u) return line;
  const page = u.host.replace(/^www\./, '') + u.pathname.replace(/\/+$/, '');
  return /(^|\.)linkedin\.com$/.test(u.hostname) ? page.toLowerCase() : page + u.search;
}

// { urls: the lead pages in order, each one once, bad: the lines that are not a web address }
export function parseFeed(text) {
  const urls = new Map();
  const bad = [];
  for (const l of feedLines(text)) {
    const u = toUrl(l);
    if (!u) bad.push(l);
    else if (!urls.has(leadKey(l))) urls.set(leadKey(l), u.href);
  }
  return { urls: [...urls.values()], bad };
}
