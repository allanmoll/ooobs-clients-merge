// Build the merged CRM + 1C client dataset for test.ooobs.ru
// Usage: node build.mjs [--min-amount N] [--out public/result.json]
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const BASE = 'https://test.ooobs.ru';
const TOKEN = 'ooobs-task-2026';
const PAGE_SIZE_HINT = 5;

const argv = process.argv.slice(2);
function arg(name, def = null) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : def;
}
const OUT = resolve(arg('--out', 'public/result.json'));
const MIN_AMOUNT = arg('--min-amount') != null ? Number(arg('--min-amount')) : null; // amendment: hide clients below this amount

async function getJson(url) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const r = await fetch(url, { headers: { 'X-Auth-Token': TOKEN } });
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
      return await r.json();
    } catch (e) {
      if (attempt === 5) throw e;
      await new Promise((res) => setTimeout(res, 400 * attempt));
    }
  }
}

async function fetchAll(kind) {
  const first = await getJson(`${BASE}/api/v3/${kind}?page=1&token=${TOKEN}`);
  const pages = first.total_pages;
  const items = [...first.items];
  for (let p = 2; p <= pages; p++) {
    const r = await getJson(`${BASE}/api/v3/${kind}?page=${p}&token=${TOKEN}`);
    items.push(...r.items);
  }
  if (items.length !== first.total) {
    console.warn(`WARN ${kind}: got ${items.length}, total says ${first.total}`);
  }
  return { items, total: first.total, pages };
}

// --- normalization -------------------------------------------------------
export function normalizePhone(raw) {
  if (raw == null) return null;
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length === 11 && (digits[0] === '7' || digits[0] === '8')) return '+7' + digits.slice(1);
  if (digits.length === 10) return '+7' + digits;
  return null; // invalid length -> drop
}
export function normalizeEmail(raw) {
  if (raw == null) return null;
  const e = String(raw).trim().toLowerCase();
  if (!e) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return null;
  return e;
}

// --- service-contact detection ------------------------------------------
// A contact is "service" when removing it leaves the records that share it
// split into >= 3 independent groups, i.e. it glues together 3+ distinct
// people (shared company phone, info@ mailbox).
function detectServiceContacts(records) {
  const index = new Map();
  records.forEach((rec, i) => {
    for (const c of rec.contacts) {
      if (!index.has(c)) index.set(c, []);
      index.get(c).push(i);
    }
  });
  const service = new Map();
  for (const [contact, idxs] of index) {
    if (idxs.length < 3) continue;
    const local = new Set(idxs);
    const parent = new Map(idxs.map((i) => [i, i]));
    const find = (x) => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x))), parent.get(x)));
    const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent.set(a, b); };
    for (const i of idxs) {
      for (const other of records[i].contacts) {
        if (other === contact) continue;
        for (const j of index.get(other) || []) if (local.has(j)) union(i, j);
      }
    }
    const groups = new Set(idxs.map(find));
    if (groups.size >= 3) service.set(contact, { count: idxs.length, groups: groups.size });
  }
  return service;
}

// --- main ---------------------------------------------------------------
const [crm, erp] = await Promise.all([fetchAll('crm'), fetchAll('erp')]);

const raw = [];
for (const x of crm.items) {
  raw.push({
    source: 'crm', name: x.name, ts: Date.parse(x.updated_at), amount: Number(x.amount) || 0,
    status: x.status, phones: [normalizePhone(x.phone)].filter(Boolean), emails: [normalizeEmail(x.email)].filter(Boolean),
  });
}
for (const x of erp.items) {
  raw.push({
    source: 'erp', name: x.full_name, ts: Date.parse(x.changed), amount: Number(x.balance) || 0,
    status: 'active',
    phones: (x.contacts?.phones || []).map(normalizePhone).filter(Boolean),
    emails: (x.contacts?.emails || []).map(normalizeEmail).filter(Boolean),
  });
}

let recordsDropped = 0;
const participating = [];
for (const rec of raw) {
  rec.phones = [...new Set(rec.phones)];
  rec.emails = [...new Set(rec.emails)];
  if (rec.source === 'crm' && rec.status === 'spam') { recordsDropped++; continue; } // spam first
  if (rec.phones.length === 0 && rec.emails.length === 0) { recordsDropped++; continue; }
  rec.contacts = new Set([...rec.phones.map((p) => 'p:' + p), ...rec.emails.map((e) => 'e:' + e)]);
  participating.push(rec);
}

const serviceContacts = detectServiceContacts(participating);
const serviceList = [...serviceContacts.keys()];

// strip service contacts
for (const rec of participating) {
  rec.phones = rec.phones.filter((p) => !serviceContacts.has('p:' + p));
  rec.emails = rec.emails.filter((e) => !serviceContacts.has('e:' + e));
  rec.contacts = new Set([...rec.phones.map((p) => 'p:' + p), ...rec.emails.map((e) => 'e:' + e)]);
}

// union-find over remaining contacts
const parent = new Map();
function find(x) { if (!parent.has(x)) parent.set(x, x); const p = parent.get(x); if (p === x) return x; const r = find(p); parent.set(x, r); return r; }
function union(a, b) { a = find(a); b = find(b); if (a !== b) parent.set(a, b); }

for (const rec of participating) {
  const arr = [...rec.contacts];
  for (let i = 1; i < arr.length; i++) union(arr[0], arr[i]);
  if (arr.length === 1) find(arr[0]);
}

const groups = new Map();
for (const rec of participating) {
  // records with no remaining contacts get their own group
  const key = rec.contacts.size ? find([...rec.contacts][0]) : 'rec:' + participating.indexOf(rec);
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(rec);
}

let clients = [];
for (const recs of groups.values()) {
  const nameRec = recs.reduce((a, b) => (b.ts >= a.ts ? b : a));
  const phones = [...new Set(recs.flatMap((r) => r.phones))].sort();
  const emails = [...new Set(recs.flatMap((r) => r.emails))].sort();
  const sources = [...new Set(recs.map((r) => r.source))].sort();
  clients.push({
    name: nameRec.name,
    phones,
    emails,
    amount: recs.reduce((s, r) => s + r.amount, 0),
    sources,
  });
}

const duplicatesMerged = participating.length - clients.length;

// amendment rule (small clients are hidden from the output)
const beforeFilter = clients.length;
if (MIN_AMOUNT != null) clients = clients.filter((c) => c.amount >= MIN_AMOUNT);

clients.sort((a, b) => a.name.localeCompare(b.name, 'ru'));

const out = {
  clients,
  stats: {
    crm_fetched: crm.items.length,
    erp_fetched: erp.items.length,
    records_dropped: recordsDropped,
    duplicates_merged: duplicatesMerged,
    unique_clients: clients.length,
  },
};

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n', 'utf8');

console.log('service contacts:', JSON.stringify(serviceList));
console.log('records dropped:', recordsDropped, '| participating:', participating.length);
console.log('duplicates merged:', duplicatesMerged, '| unique before amendment filter:', beforeFilter);
console.log('final stats:', JSON.stringify(out.stats));
console.log('clients:');
for (const c of clients) console.log(` - ${c.name} | ${c.amount} | ${c.phones.join(',')} | ${c.emails.join(',')} | ${c.sources.join('+')}`);
