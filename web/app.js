'use strict';
// burrow front end: UniFi-style topology map + Pulse-style workload rows. No dependencies.

const $ = (s) => document.querySelector(s);
const NODE_W = 112, NODE_H = 104, GAP_X = 12, GAP_Y = 64, CELL_W = 112, CELL_H = 104, PAD = 6;

const ICONS = {
  gateway: '<rect x="3" y="9" width="18" height="6" rx="1.5"/><circle cx="7" cy="12" r=".6"/><path d="M11 12h7"/>',
  switch: '<rect x="2" y="8" width="20" height="8" rx="1.5"/><path d="M6 11v2M9 11v2M12 11v2M15 11v2M18 11v2"/>',
  ap: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="2.5"/>',
  server: '<rect x="4" y="3" width="16" height="7" rx="1.5"/><rect x="4" y="14" width="16" height="7" rx="1.5"/><path d="M8 6.5h.01M8 17.5h.01"/>',
  nas: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 7v6M12 7v6M15 7v6M9 17h.01"/>',
  vm: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/>',
  client: '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/>',
  wifi: '<path d="M5 12.5a10 10 0 0114 0M8 15.5a6 6 0 018 0"/><circle cx="12" cy="18.5" r=".8"/>',
  group: '<circle cx="12" cy="12" r="8" stroke-dasharray="3 3"/>',
  modem: '<rect x="3" y="11" width="18" height="7" rx="1.5"/><path d="M7 14.5h.01M10.5 14.5h.01M14 14.5h4M8 11V7M16 11V5"/>',
};
const PLATFORM = { proxmox: 'Proxmox', docker: 'Docker', esxi: 'ESXi', synology: 'Synology' };
const TYPE = { vm: 'VM', lxc: 'LXC', container: 'CT' };

let S = { nodes: [], sources: [], generated: 0 };
let byId = new Map();
const store = (k, v) => (v === undefined ? localStorage.getItem('burrow.' + k) : localStorage.setItem('burrow.' + k, v));
const ui = {
  view: 'map', selected: null, q: '', collapsed: new Set(), fitted: false, tf: { x: 0, y: 0, k: 1 },
  nest: store('nest') !== '0', clients: store('clients') || 'all',
};
let placed = [];   // nodes with x/y from the last layout
let bounds = { w: 0, h: 0 };

// ---------- helpers ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);  // strings become text nodes
  return el;
}
function icon(name) {
  const s = h('span');
  s.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[name] || ICONS.client}</svg>`;  // constant markup only
  return s.firstChild;
}
const fmtBytes = (b) => (b == null ? '' : b >= 2 ** 30 ? (b / 2 ** 30).toFixed(b >= 10 * 2 ** 30 ? 0 : 1) + ' GB' : Math.round(b / 2 ** 20) + ' MB');
function fmtUptime(s) {
  if (!s) return '';
  const d = Math.floor(s / 86400), hr = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${hr}h` : hr ? `${hr}h ${m}m` : `${m}m`;
}
const statusClass = (s) => (s === 'running' ? 'ok' : ['stopped', 'exited', 'created', 'shutdown'].includes(s) ? 'off' : 'warn');
const dot = (cls) => h('span', { class: 'dot ' + (cls === 'off' ? '' : cls) });
function bar(pct, label) {
  if (pct == null || isNaN(pct)) return h('div', { class: 'bar none' }, '–');
  const p = Math.max(0, Math.min(100, pct));
  return h('div', { class: 'bar' + (p >= 85 ? ' hi' : p >= 60 ? ' mid' : ''), title: label || '' },
    h('i', { style: `width:${p}%` }), h('b', {}, label || p.toFixed(p < 10 ? 1 : 0) + '%'));
}
const memPct = (o) => (o.mem_pct != null ? o.mem_pct : o.mem_max ? (100 * (o.mem_used || 0)) / o.mem_max : null);
const memLabel = (o) => (o.mem_max ? `${fmtBytes(o.mem_used || 0)} / ${fmtBytes(o.mem_max)}` : undefined);
const workloads = (n) => n.platforms.flatMap((p) => p.workloads);
const isInfra = (n) => ['gateway', 'modem', 'switch', 'ap', 'device', 'group'].includes(n.kind);
function nodeIcon(n) {
  if (n.kind !== 'client') return n.kind;
  if (n.platforms.some((p) => p.platform === 'synology')) return 'nas';
  if (n.platforms.length) return 'server';
  if (n.hosted_on) return 'vm';
  return n.link.type === 'wireless' ? 'wifi' : 'client';
}
function matches(n, q) {
  if (!q) return true;
  const hay = [n.name, n.ip, n.mac, n.model, ...workloads(n).flatMap((w) => [w.name, w.detail])];
  return hay.some((s) => s && String(s).toLowerCase().includes(q));
}

// ---------- tree + layout ----------
function buildTree() {
  const kids = new Map();
  for (const n of S.nodes) {
    n._p = n.parent; n._virt = false;
    if (ui.nest && n.hosted_on && byId.has(n.hosted_on.node_id)) { n._p = n.hosted_on.node_id; n._virt = true; }
  }
  for (const n of S.nodes) {            // a loop (A hosts B hosts A) falls back to the physical parent
    const seen = new Set([n.id]);
    for (let p = byId.get(n._p); p; p = byId.get(p._p)) {
      if (seen.has(p.id)) { n._p = n.parent; n._virt = false; break; }
      seen.add(p.id);
    }
  }
  for (const n of S.nodes) {
    const key = byId.has(n._p) ? n._p : null;
    if (!kids.has(key)) kids.set(key, []);
    kids.get(key).push(n);
  }
  const wanted = (n) => isInfra(n) || ui.clients === 'all' || (ui.clients === 'wired' && n.link.type !== 'wireless')
    || n.platforms.length > 0 || !!n.hosted_on;
  const rank = (n) => (({ gateway: 0, switch: 1, ap: 2 })[n.kind] ?? (n.platforms.length ? 3 : n.hosted_on ? 4 : n.link.type === 'wireless' ? 6 : 5));
  function prune(n) {
    n._kids = (kids.get(n.id) || []).filter(prune).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    return wanted(n) || n._kids.length > 0;
  }
  return (kids.get(null) || []).filter(prune).sort((a, b) => (a.kind === 'group') - (b.kind === 'group'));
}

function measure(n) {
  n.w = NODE_W; n.h = NODE_H; n._group = null;
  const open = ui.collapsed.has(n.id) ? [] : n._kids;
  const branches = open.filter((k) => k._kids.length);
  const leaves = open.filter((k) => !k._kids.length);
  n._lay = [...branches];
  branches.forEach(measure);
  if (leaves.length > 2) {              // many leaf devices wrap into a grid instead of one very wide row
    const cols = Math.min(8, Math.max(2, Math.ceil(Math.sqrt(leaves.length))));
    const rows = Math.ceil(leaves.length / cols);
    n._group = { group: true, items: leaves, cols, w: cols * CELL_W + PAD * 2, h: rows * CELL_H + PAD * 2,
      wireless: leaves.every((l) => l.link.type === 'wireless'), virtual: leaves.every((l) => l._virt) };
    n._group.sw = n._group.w;
    n._lay.push(n._group);
  } else {
    leaves.forEach(measure);
    n._lay.push(...leaves);
  }
  const total = n._lay.reduce((s, k) => s + k.sw, 0) + GAP_X * Math.max(0, n._lay.length - 1);
  n.sw = Math.max(n.w, total);
  n._total = total;
}

function place(n, x, y, out) {
  n.x = x + (n.sw - n.w) / 2; n.y = y;
  out.nodes.push(n);
  let cx = x + (n.sw - n._total) / 2;
  const cy = y + n.h + GAP_Y;
  for (const k of n._lay) {
    if (k.group) {
      k.x = cx; k.y = cy;
      out.groups.push(k);
      out.links.push({ from: n, to: k, cls: k.virtual ? 'virtual' : k.wireless ? 'wireless' : 'wired' });
      k.items.forEach((leaf, i) => {
        leaf.w = NODE_W; leaf.h = NODE_H; leaf._lay = [];
        leaf.x = k.x + PAD + (i % k.cols) * CELL_W; leaf.y = k.y + PAD + Math.floor(i / k.cols) * CELL_H;
        out.nodes.push(leaf);
      });
    } else {
      place(k, cx, cy, out);
      out.links.push({ from: n, to: k, cls: k._virt ? 'virtual' : k.link.type === 'wireless' ? 'wireless' : 'wired' });
    }
    cx += k.sw + GAP_X;
  }
}

function layout() {
  const out = { nodes: [], groups: [], links: [] };
  let x = 40;
  for (const r of buildTree()) { measure(r); place(r, x, 70, out); x += r.sw + 60; }
  bounds = { w: x, h: Math.max(0, ...out.nodes.map((n) => n.y + n.h), ...out.groups.map((g) => g.y + g.h)) + 60 };
  placed = out.nodes;
  return out;
}

// ---------- map rendering ----------
function signalSpan(sig) {
  return h('span', { class: sig >= -60 ? 'good' : sig >= -72 ? 'fair' : 'weak' }, `${sig} dBm`);
}
function nodeEl(n, q) {
  const wl = workloads(n);
  const sub = n.link.type === 'wireless' && n.link.signal != null
    ? h('div', { class: 'sub' }, signalSpan(n.link.signal), n.link.band ? ', ' + n.link.band : '')
    : h('div', { class: 'sub' }, n.ip || (n.kind === 'group' ? '' : n.model || ''));
  const badges = n.platforms.map((p) => {
    const run = p.workloads.filter((w) => w.status === 'running').length;
    const bad = p.workloads.some((w) => statusClass(w.status) === 'warn');
    return h('span', { class: `pf p-${p.platform}` + (bad ? ' warn' : ''), title: `${PLATFORM[p.platform] || p.platform}: ${run} of ${p.workloads.length} running` },
      h('i'), `${run}/${p.workloads.length}`);
  });
  const cls = ['node', n.id === ui.selected && 'sel', !n.online && 'off', q && !matches(n, q) && 'dim'].filter(Boolean).join(' ');
  const state = !n.online ? 'bad' : wl.some((w) => statusClass(w.status) === 'warn') ? 'warn' : 'ok';
  return h('div', { class: cls, style: `left:${n.x}px;top:${n.y}px`, 'data-id': n.id, title: n.name },
    h('div', { class: 'ico' }, icon(nodeIcon(n)), n.kind === 'group' ? null : dot(state)),
    h('div', { class: 'nm' }, n.name), sub, badges);
}

function renderMap() {
  const out = layout();
  const q = ui.q.trim().toLowerCase();
  const frag = document.createDocumentFragment();
  for (const g of out.groups) frag.append(h('div', { class: 'grp', style: `left:${g.x}px;top:${g.y}px;width:${g.w}px;height:${g.h}px` }));
  for (const n of out.nodes) {
    frag.append(nodeEl(n, q));
    if (n._kids.length) {
      const closed = ui.collapsed.has(n.id);
      const b = h('button', { class: 'tog' + (closed ? ' closed' : ''), title: closed ? 'Expand' : 'Collapse',
        'data-tog': n.id }, closed ? `+${n._kids.length}` : '–');
      b.style.cssText = `left:${n.x + n.w / 2}px;top:${n.y + n.h + 6}px;transform:translateX(-50%)`;
      frag.append(b);
    }
  }
  $('#nodes').replaceChildren(frag);
  const svg = $('#links');
  svg.setAttribute('width', bounds.w); svg.setAttribute('height', bounds.h);
  svg.innerHTML = out.links.map(({ from, to, cls }) => {
    const x1 = from.x + from.w / 2, y1 = from.y + from.h + 4, x2 = to.x + to.w / 2, y2 = to.y - (to.group ? 0 : 2);
    const mid = y1 + (GAP_Y - 6) / 2 + 8, r = Math.min(8, Math.abs(x2 - x1) / 2), s = x2 > x1 ? 1 : -1;
    const d = r < 1 ? `M${x1} ${y1}V${y2}`
      : `M${x1} ${y1}V${mid - r}Q${x1} ${mid} ${x1 + s * r} ${mid}H${x2 - s * r}Q${x2} ${mid} ${x2} ${mid + r}V${y2}`;
    return `<path class="${cls}" d="${d}"/>`;
  }).join('');
  if (!ui.fitted && out.nodes.length) { fit(); ui.fitted = true; }
}

function applyTf() { $('#stage').style.transform = `translate(${ui.tf.x}px,${ui.tf.y}px) scale(${ui.tf.k})`; }
function fit() {
  const vp = $('#viewport').getBoundingClientRect();
  const avail = vp.width - ($('#panel').hidden ? 0 : $('#panel').offsetWidth);
  const k = Math.min(1, avail / bounds.w, (vp.height - 50) / bounds.h);
  ui.tf = { k, x: (avail - bounds.w * k) / 2, y: 50 + Math.max(0, (vp.height - 50 - bounds.h * k) / 4) };
  applyTf();
}
function centerOn(n) {
  const vp = $('#viewport').getBoundingClientRect();
  const avail = vp.width - ($('#panel').hidden ? 0 : $('#panel').offsetWidth);
  ui.tf.k = Math.max(ui.tf.k, 0.8);
  ui.tf.x = avail / 2 - (n.x + n.w / 2) * ui.tf.k;
  ui.tf.y = vp.height / 2 - (n.y + n.h / 2) * ui.tf.k;
  applyTf();
}

// ---------- side panel ----------
function workloadRow(w) {
  const sub = [w.detail, w.ports && w.ports.length ? w.ports.join(', ') : null, w.note || fmtUptime(w.uptime),
    w.dup_mac ? `same MAC as ${w.dup_mac.others.join(', ')}` : null].filter(Boolean).join(' · ');
  return h('div', { class: 'row' },
    h('span', { title: w.status }, dot(statusClass(w.status))),
    h('div', {},
      h('div', { class: 'nm', title: w.name }, w.name, h('span', { class: 'chip' }, TYPE[w.type] || w.type),
        w.node_id && byId.has(w.node_id) ? h('button', { class: 'lnk', style: 'margin-left:6px;font-weight:400', onclick: () => select(w.node_id, true) }, 'on map →') : null),
      h('div', { class: 'sm', title: sub }, sub || w.status)),
    w.status === 'running' ? bar(w.cpu) : h('div', { class: 'bar none' }, w.status),
    w.status === 'running' ? bar(memPct(w), memLabel(w)) : h('div'));
}
function platformBlock(p) {
  const run = p.workloads.filter((w) => w.status === 'running').length;
  const groups = new Map();
  const order = { vm: 0, lxc: 1, container: 2 };
  [...p.workloads].sort((a, b) => order[a.type] - order[b.type] || (statusClass(a.status) === 'off') - (statusClass(b.status) === 'off') || a.name.localeCompare(b.name))
    .forEach((w) => { const g = w.group || ''; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(w); });
  const rows = [];
  for (const [g, ws] of [...groups].sort((a, b) => (a[0] === '') - (b[0] === '') || a[0].localeCompare(b[0]))) {
    if (groups.size > 1) rows.push(h('div', { class: 'stack' }, g || 'no stack'));
    rows.push(...ws.map(workloadRow));
  }
  const st = p.stats || {};
  return h('div', { class: 'plat' },
    h('div', { class: 'plat-h' },
      h('span', { class: `pf p-${p.platform}` }, h('i'), PLATFORM[p.platform] || p.platform),
      h('h3', {}, p.name), h('span', { class: 'count' }, `${run} of ${p.workloads.length} running`),
      h('span', { class: 'spacer', style: 'flex:1' }),
      p.url ? h('a', { href: p.url, target: '_blank', rel: 'noopener' }, 'Open ↗') : null),
    st.cpu != null || memPct(st) != null ? h('div', { class: 'hoststats' },
      h('div', {}, h('span', {}, `CPU${st.cpus ? ` · ${st.cpus} cores` : ''}`), bar(st.cpu)),
      h('div', {}, h('span', {}, 'Memory'), bar(memPct(st), memLabel(st)))) : null,
    st.error ? h('div', { class: 'note' }, 'No containers listed: ' + st.error) : null,
    p.workloads.length ? h('div', { class: 'rows' }, rows) : h('div', { class: 'sm' }, 'Nothing running here.'));
}
function renderPanel() {
  const n = byId.get(ui.selected), panel = $('#panel');
  panel.hidden = !n;
  if (!n) return;
  const l = n.link || {}, up = byId.get(n.parent);
  const fact = (k, v) => (v == null || v === '' ? null : h('div', {}, h('span', {}, k), String(v)));
  const uplink = up ? [up.name, l.port ? `port ${l.port}` : null, l.ssid].filter(Boolean).join(' · ') : null;
  const kind = n.platforms.length && !n.hosted_on ? n.platforms.map((p) => PLATFORM[p.platform] || p.platform).join(' + ') + ' host' : n.hosted_on ? `${TYPE[n.hosted_on.type] || 'Guest'} on ${n.hosted_on.host}` : ({ gateway: 'Router', modem: 'Modem', switch: 'Switch', ap: 'Access point', group: '' })[n.kind] ?? (l.type === 'wireless' ? 'Wireless client' : 'Wired client');
  const kidsCount = S.nodes.filter((c) => c.parent === n.id).length;
  const scroll = panel.scrollTop;
  panel.replaceChildren(...[
    h('button', { class: 'ghost close', onclick: () => select(null) }, '✕'),
    h('h2', {}, n.name),
    h('div', { class: 'kicker' }, dot(n.online ? 'ok' : 'bad'), n.online ? 'Online' : 'Offline', kind ? ' · ' + kind : '', n.model ? ' · ' + n.model : ''),
    n.kind === 'group' ? h('div', { class: 'sm' }, 'Hosts that answered an API but could not be matched to a device on the network map. Check the IP in the source config.') :
    h('div', { class: 'facts' },
      fact('IP address', n.ip), fact('MAC', n.mac), fact('Uplink', uplink),
      fact('Link', l.type === 'wireless' ? [l.signal != null ? l.signal + ' dBm' : null, l.band].filter(Boolean).join(' · ') : l.speed ? (l.speed >= 1000 ? l.speed / 1000 + ' GbE' : l.speed + ' Mb') : null),
      fact('Uptime', fmtUptime(n.meta && n.meta.uptime)), fact('Connected', isInfra(n) && kidsCount ? kidsCount + ' devices' : null),
      fact('Network', n.meta && n.meta.network), fact('Placed', n.meta && n.meta.matched_by), fact('Firmware', n.meta && n.meta.version)),
    n.url ? h('div', { style: 'margin-top:10px' }, h('a', { href: n.url, target: '_blank', rel: 'noopener' }, 'Open web UI ↗')) : null,
    n.hosted_on ? h('div', { class: 'note' }, `Runs as ${TYPE[n.hosted_on.type] || 'guest'} “${n.hosted_on.workload}” on `,
      h('button', { class: 'lnk', onclick: () => select(n.hosted_on.node_id, true) }, n.hosted_on.host), ` (${PLATFORM[n.hosted_on.platform] || n.hosted_on.platform}).`) : null,
    n.platforms.map(platformBlock)].flat().filter(Boolean));
  panel.scrollTop = panel.dataset.for === n.id ? scroll : 0;
  panel.dataset.for = n.id;
}
function select(id, center) {
  ui.selected = id;
  if (ui.view !== 'map' && id) setView('map');
  renderPanel(); renderMap();
  const n = id && placed.find((p) => p.id === id);
  if (center && n) centerOn(n);
}

// ---------- workloads view ----------
// Columns can be resized by dragging a header's right edge and hidden from the Columns menu.
// `host` is what the column shows on a host's own row; the host's label spans the columns before the first of those.
const up = (o) => h('span', { class: 'sm', style: 'margin:0' }, fmtUptime(o.uptime));
const WLCOLS = [
  { id: 'name', label: 'Name', w: 240, cell: (w) => [dot(statusClass(w.status)), ' ', w.name], tip: (w) => w.name },
  { id: 'type', label: 'Type', w: 70, cell: (w) => h('span', { class: 'chip', style: 'margin:0' }, TYPE[w.type] || w.type) },
  { id: 'status', label: 'Status', w: 100, cell: (w) => w.status },
  { id: 'cpu', label: 'CPU', w: 130, cell: (w) => (w.status === 'running' ? bar(w.cpu) : ''), host: (st) => (st.cpu != null ? bar(st.cpu) : '') },
  { id: 'mem', label: 'Memory', w: 130, cell: (w) => (w.status === 'running' ? bar(memPct(w), memLabel(w)) : ''),
    host: (st) => (memPct(st) != null ? bar(memPct(st), memLabel(st)) : '') },
  { id: 'uptime', label: 'Uptime', w: 150, cell: (w) => w.note || fmtUptime(w.uptime), host: up },
  { id: 'detail', label: 'Image / detail', w: 280, cell: (w) => w.detail || '', tip: (w) => w.detail },
  { id: 'group', label: 'Stack', w: 130, cell: (w) => w.group || '', tip: (w) => w.group },
  { id: 'ports', label: 'Ports', w: 160, cell: (w) => (w.ports || []).join(', '), tip: (w) => (w.ports || []).join(', ') },
];
const WL_MIN = 50;
const wlPrefs = (() => {
  try { const p = JSON.parse(store('wlcols') || '{}'); return { hidden: p.hidden || [], w: p.w || {} }; } catch (e) { return { hidden: [], w: {} }; }
})();
const saveWl = () => store('wlcols', JSON.stringify(wlPrefs));
const wlWidth = (c) => Math.max(WL_MIN, wlPrefs.w[c.id] || c.w);
const wlVisible = () => WLCOLS.filter((c) => c.id === 'name' || !wlPrefs.hidden.includes(c.id));
let wlDrag = null;   // a column being resized

function renderWorkloads() {
  if (wlDrag) return;   // a refresh must not replace the header under the pointer
  const q = ui.q.trim().toLowerCase(), type = $('#wltype').value, status = $('#wlstatus').value;
  const cols = wlVisible();
  const lead = Math.max(1, cols.findIndex((c) => c.host) < 0 ? cols.length : cols.findIndex((c) => c.host));
  const body = [];
  let shown = 0, total = 0;
  for (const n of S.nodes) for (const p of n.platforms) {
    total += p.workloads.length;
    const ws = p.workloads.filter((w) => (type === 'all' || w.type === type) && (status === 'all' || statusClass(w.status) === status)
      && (!q || [w.name, w.detail, w.group, n.name].some((s) => s && s.toLowerCase().includes(q))))
      .sort((a, b) => (statusClass(a.status) === 'off') - (statusClass(b.status) === 'off') || a.name.localeCompare(b.name));
    if (!ws.length) continue;
    shown += ws.length;
    const st = p.stats || {};
    body.push(h('tr', { class: 'host' },
      h('td', { colspan: lead }, h('span', { class: `pf p-${p.platform}` }, h('i'), PLATFORM[p.platform] || p.platform), ' ',
        h('button', { class: 'lnk', style: 'font-weight:600', onclick: () => select(n.id, true) }, n.name), h('span', { class: 'sm' }, n.ip || '')),
      ...cols.slice(lead).map((c) => h('td', {}, c.host ? c.host(st) : ''))));
    for (const w of ws) body.push(h('tr', {}, ...cols.map((c) => h('td', { title: (c.tip && c.tip(w)) || null }, ...[].concat(c.cell(w))))));
  }
  $('#wlcount').textContent = `${shown} of ${total}`;
  if (!body.length) {
    return $('#wltable').replaceChildren(h('div', { class: 'empty' }, total ? 'Nothing matches these filters.' : 'No hypervisors or container hosts configured yet.'));
  }
  const width = () => cols.reduce((sum, c) => sum + wlWidth(c), 0);
  const table = h('table', { class: 'wl', style: `width:${width()}px` },
    h('colgroup', {}, ...cols.map((c) => h('col', { 'data-col': c.id, style: `width:${wlWidth(c)}px` }))),
    h('thead', {}, h('tr', {}, ...cols.map((c) => h('th', {}, c.label,
      h('span', { class: 'grip', title: 'Drag to resize', onpointerdown: (e) => {
        e.preventDefault();
        wlDrag = { c, x: e.clientX, w: wlWidth(c), col: table.querySelector(`col[data-col="${c.id}"]`), table, width };
        document.body.classList.add('colresize');
      } }))))),
    h('tbody', {}, body));
  $('#wltable').replaceChildren(table);
}
window.addEventListener('pointermove', (e) => {
  if (!wlDrag) return;
  wlPrefs.w[wlDrag.c.id] = Math.max(WL_MIN, Math.round(wlDrag.w + e.clientX - wlDrag.x));
  wlDrag.col.style.width = wlWidth(wlDrag.c) + 'px';
  wlDrag.table.style.width = wlDrag.width() + 'px';
});
const endWlDrag = () => { if (!wlDrag) return; wlDrag = null; document.body.classList.remove('colresize'); saveWl(); };
window.addEventListener('pointerup', endWlDrag);
window.addEventListener('pointercancel', endWlDrag);

function renderWlMenu() {
  $('#wlcols').replaceChildren(
    ...WLCOLS.map((c) => h('label', {}, h('input', {
      type: 'checkbox', checked: c.id === 'name' || !wlPrefs.hidden.includes(c.id) ? '' : null, disabled: c.id === 'name' ? '' : null,
      onchange: (e) => {
        wlPrefs.hidden = wlPrefs.hidden.filter((id) => id !== c.id);
        if (!e.target.checked) wlPrefs.hidden.push(c.id);
        saveWl(); renderWorkloads();
      },
    }), ' ', c.label)),
    h('button', { class: 'lnk', onclick: () => { wlPrefs.hidden = []; wlPrefs.w = {}; saveWl(); renderWlMenu(); renderWorkloads(); } }, 'Reset columns and widths'));
}
function toggleWlMenu(open) {
  $('#wlcols').hidden = !open;
  $('#wlcolbtn').setAttribute('aria-expanded', String(open));
  if (open) renderWlMenu();
}

// ---------- devices view ----------
// Every device with its address. Click a heading to sort by it; click again to reverse.
const KIND = { gateway: 'Router', modem: 'Modem', switch: 'Switch', ap: 'Access point', device: 'Network device', client: 'Client' };
const ipKey = (ip) => (ip ? ip.split('.').reduce((sum, part) => sum * 256 + (+part || 0), 0) : null);
function devConnection(n) {
  const l = n.link || {}, up = byId.get(n.parent);
  if (l.type === 'wireless') return [l.ssid, l.band, l.signal != null ? l.signal + ' dBm' : null].filter(Boolean).join(' · ') || 'Wireless';
  if (l.type === 'wired') return [up && up.kind !== 'group' ? up.name : null, l.port != null ? 'port ' + l.port : null].filter(Boolean).join(' · ') || 'Wired';
  return '';
}
const devType = (n) => (n.hosted_on ? TYPE[n.hosted_on.type] || 'Guest' : n.platforms.length ? n.platforms.map((p) => PLATFORM[p.platform] || p.platform).join(', ') + ' host' : KIND[n.kind] || n.kind);
const DEVCOLS = [
  { id: 'ip', label: 'IP address', num: true, key: (n) => ipKey(n.ip), cell: (n) => n.ip || '' },
  { id: 'name', label: 'Name', key: (n) => (n.name || '').toLowerCase(), cell: (n) => [dot(n.online ? 'ok' : 'bad'), ' ', n.name] },
  { id: 'type', label: 'Type', key: (n) => devType(n).toLowerCase(), cell: devType },
  { id: 'network', label: 'Network', key: (n) => ((n.meta || {}).network || '').toLowerCase() || null, cell: (n) => (n.meta || {}).network || '' },
  { id: 'link', label: 'Connected to', key: (n) => devConnection(n).toLowerCase() || null, cell: devConnection },
  { id: 'signal', label: 'Signal', key: (n) => (n.link || {}).signal ?? null, cell: (n) => ((n.link || {}).signal != null ? n.link.signal + ' dBm' : '') },
  { id: 'host', label: 'Runs on', key: (n) => (n.hosted_on ? n.hosted_on.host.toLowerCase() : null), cell: (n) => (n.hosted_on ? n.hosted_on.host : '') },
  { id: 'model', label: 'Maker / model', key: (n) => (n.model || '').toLowerCase() || null, cell: (n) => n.model || '' },
  { id: 'mac', label: 'MAC address', num: true, key: (n) => n.mac || null, cell: (n) => n.mac || '' },
  { id: 'uptime', label: 'Uptime', key: (n) => (n.meta || {}).uptime ?? null, cell: (n) => fmtUptime((n.meta || {}).uptime) },
];
const devSort = (() => { const [id, dir] = (store('devsort') || 'ip:asc').split(':'); return { id: DEVCOLS.some((c) => c.id === id) ? id : 'ip', desc: dir === 'desc' }; })();
// Column order: drag a heading onto another to move it there. Remembered in the browser.
let devOrder = (() => { try { return JSON.parse(store('devcols') || '[]'); } catch (e) { return []; } })();
const devColumns = () => [...devOrder.map((id) => DEVCOLS.find((c) => c.id === id)).filter(Boolean), ...DEVCOLS.filter((c) => !devOrder.includes(c.id))];
let devDrag = null;   // id of the heading being dragged
function moveDevColumn(id, onto, after) {
  if (!id || id === onto) return;
  const ids = devColumns().map((c) => c.id).filter((x) => x !== id);
  ids.splice(ids.indexOf(onto) + (after ? 1 : 0), 0, id);
  devOrder = ids.join() === DEVCOLS.map((c) => c.id).join() ? [] : ids;
  store('devcols', JSON.stringify(devOrder));
}
function renderDevices() {
  if (devDrag) return;   // a refresh must not replace the headings mid-drag
  const cols = devColumns();
  $('#devreset').hidden = !devOrder.length;
  const q = ui.q.trim().toLowerCase(), state = $('#devstate').value, link = $('#devlink').value;
  const all = S.nodes.filter((n) => n.kind !== 'group');
  const col = DEVCOLS.find((c) => c.id === devSort.id);
  const rows = all.filter((n) => (state === 'all' || (state === 'on') === !!n.online) && (link === 'all' || (n.link || {}).type === link)
    && (!q || [n.name, n.ip, n.mac, n.model, (n.meta || {}).network, devConnection(n)].some((s) => s && String(s).toLowerCase().includes(q))))
    .sort((a, b) => {
      const x = col.key(a), y = col.key(b);
      if (x == null || y == null) return (x == null) - (y == null) || (ipKey(a.ip) || 0) - (ipKey(b.ip) || 0);   // blanks last, whichever way round
      const d = typeof x === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
      return (devSort.desc ? -d : d) || (ipKey(a.ip) || 0) - (ipKey(b.ip) || 0);
    });
  $('#devcount').textContent = `${rows.length} of ${all.length}`;
  if (!rows.length) return $('#devtable').replaceChildren(h('div', { class: 'empty' }, all.length ? 'Nothing matches these filters.' : 'No devices yet.'));
  const side = (e, th) => e.clientX > th.getBoundingClientRect().left + th.offsetWidth / 2;   // dropped on the right half: goes after
  const mark = (th, cls) => { th.classList.remove('drop-before', 'drop-after'); if (cls) th.classList.add(cls); };
  const head = cols.map((c) => h('th', { 'aria-sort': c.id === devSort.id ? (devSort.desc ? 'descending' : 'ascending') : null,
    draggable: 'true', title: 'Drag to move this column',
    ondragstart: (e) => { devDrag = c.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', c.id); e.currentTarget.classList.add('dragging'); },
    ondragend: () => { devDrag = null; renderDevices(); },
    ondragover: (e) => { if (!devDrag || devDrag === c.id) return; e.preventDefault(); mark(e.currentTarget, side(e, e.currentTarget) ? 'drop-after' : 'drop-before'); },
    ondragleave: (e) => mark(e.currentTarget),
    ondrop: (e) => { e.preventDefault(); const id = devDrag; devDrag = null; moveDevColumn(id, c.id, side(e, e.currentTarget)); renderDevices(); } },
    h('button', { class: 'sort', onclick: () => {
      devSort.desc = c.id === devSort.id ? !devSort.desc : false; devSort.id = c.id;
      store('devsort', `${devSort.id}:${devSort.desc ? 'desc' : 'asc'}`); renderDevices();
    } }, c.label, h('span', { class: 'arrow' }, c.id === devSort.id ? (devSort.desc ? ' ▼' : ' ▲') : ''))));
  $('#devtable').replaceChildren(h('table', { class: 'dev' }, h('thead', {}, h('tr', {}, head)),
    h('tbody', {}, rows.map((n) => h('tr', { class: n.online ? '' : 'offline', title: 'Show on the map', onclick: () => select(n.id, true) },
      cols.map((c) => h('td', { class: c.num ? 'num' : null }, ...[].concat(c.cell(n)))))))));
}

// ---------- header ----------
// Everything counted under "need attention": devices that are offline and guests in an odd state.
function attention() {
  const out = [], macs = new Set();
  for (const n of S.nodes) {
    if (!n.online) out.push({ node: n, cls: 'bad', title: n.name, sub: ['Offline', n.ip].filter(Boolean).join(' · ') });
    for (const w of workloads(n)) {
      if (statusClass(w.status) === 'warn') out.push({ node: n, cls: 'warn', title: w.name, sub: `${w.status} · ${TYPE[w.type] || w.type} on ${n.name}` });
      if (w.dup_mac && !macs.has(w.dup_mac.mac)) {   // one entry per shared address, not one per guest
        macs.add(w.dup_mac.mac);
        out.push({ node: n, cls: 'warn', title: 'Two guests share a MAC address',
          sub: `${w.name} on ${n.name} and ${w.dup_mac.others.join(', ')} both use ${w.dup_mac.mac}. The network lists one device per MAC, so only one of them can be on the map. Give one a new MAC.` });
      }
    }
  }
  return out;
}
function renderAttention() {
  const box = $('#attn'), btn = $('#attnbtn');
  if (box.hidden) return;
  const items = attention();
  if (!items.length || !btn) return toggleAttention(false);
  const r = btn.getBoundingClientRect();
  box.style.left = Math.max(8, Math.min(r.left, innerWidth - 340)) + 'px'; box.style.top = r.bottom + 8 + 'px';
  box.replaceChildren(...items.map((it) => h('button', { onclick: () => { toggleAttention(false); select(it.node.id, true); } },
    dot(it.cls), h('span', { class: 'grow' }, h('b', {}, it.title), h('span', { class: 'sm' }, it.sub)))));
}
function toggleAttention(open) {
  $('#attn').hidden = !open;
  const btn = $('#attnbtn');
  if (btn) btn.setAttribute('aria-expanded', String(open));
  renderAttention();
}
let summaryWas = '';
function renderHeader() {
  const all = S.nodes.flatMap(workloads);
  const count = (t) => { const ws = all.filter((w) => w.type === t); return ws.length ? `${ws.filter((w) => w.status === 'running').length}/${ws.length}` : null; };
  const warn = attention().length;
  const item = (label, v, cls) => (v == null ? null : h('span', { class: cls || '' }, h('b', {}, String(v)), ' ' + label));
  const parts = [['devices', S.nodes.filter((n) => n.kind !== 'group').length], ['VMs', count('vm')], ['LXC', count('lxc')], ['containers', count('container')]];
  const sig = JSON.stringify([parts, warn]);
  if (sig !== summaryWas) {   // only when it changes, so the button is not swapped out mid-click
    summaryWas = sig;
    $('#summary').replaceChildren(...[...parts.map(([label, v]) => item(label, v)),
      warn ? h('button', { id: 'attnbtn', class: 'warn', title: 'Show what needs attention', 'aria-haspopup': 'true', 'aria-expanded': String(!$('#attn').hidden),
        onclick: () => toggleAttention($('#attn').hidden) }, h('b', {}, String(warn)), warn === 1 ? ' needs attention' : ' need attention') : null].filter(Boolean));
  }
  renderAttention();
  const age = Math.max(0, Math.round(Date.now() / 1000 - S.generated));
  $('#sources').replaceChildren(...S.sources.map((s) => h('span', { class: 'src', title: s.ok ? `${s.type} · ${s.ms} ms` : s.error, style: s.ok === false ? 'color:var(--red)' : '' },
    dot(s.ok ? 'ok' : s.ok === null ? '' : 'bad'), s.name + (s.stale ? ' (stale)' : ''))), h('span', {}, S.generated ? `· ${age}s ago` : ''));
  $('#demo').hidden = !S.demo;
}

function render() {
  renderHeader();
  if (ui.view === 'map') { renderMap(); renderPanel(); }
  else if (ui.view === 'workloads') renderWorkloads();
  else if (ui.view === 'devices') renderDevices();
  else if (st.mode === 'list' && st.auth && st.auth.authed && st.data) renderSettings();   // keeps the status dots live; never redraws an open form
}
function setView(v) {
  ui.view = v;
  $('#mapview').hidden = v !== 'map'; $('#wlview').hidden = v !== 'workloads'; $('#devview').hidden = v !== 'devices'; $('#setview').hidden = v !== 'settings';
  if (v === 'settings') openSettings();
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  render();
}

async function refresh() {
  try {
    const r = await fetch('api/state');
    S = await r.json();
    byId = new Map(S.nodes.map((n) => [n.id, n]));
    if (ui.selected && !byId.has(ui.selected)) ui.selected = null;
    render();
  } catch (e) {
    $('#sources').replaceChildren(h('span', { class: 'src' }, dot('bad'), 'burrow server unreachable'));
  }
}

// ---------- settings ----------
const st = { auth: null, data: null, mode: 'list', type: null, id: null, values: {}, has: [], result: null, busy: false, error: null };

async function api(method, path, body) {
  const r = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 401 && st.auth && path !== 'api/auth/login') st.auth.authed = false;
    throw new Error(typeof j.detail === 'string' ? j.detail : `Request failed (${r.status})`);
  }
  return j;
}
async function openSettings() {
  st.mode = 'list'; st.error = null;
  try {
    st.auth = await api('GET', 'api/auth');
    if (st.auth.authed) st.data = await api('GET', 'api/sources');
  } catch (e) { st.error = e.message; }
  renderSettings();
  if (st.auth && st.auth.authed) pollScan();   // a search that is running, or the last one's result
}
function renderSettings() {
  const root = $('#setview .wrap');
  if (!st.auth) return root.replaceChildren(h('p', { class: 'sm' }, st.error || 'Loading…'));
  if (!st.auth.authed || !st.data) return root.replaceChildren(passwordForm(!st.auth.configured));
  root.replaceChildren(st.mode === 'pick' ? typePicker() : st.mode === 'form' ? sourceForm() : sourceList());
}
function passwordForm(first) {
  const pw = h('input', { type: 'password', autocomplete: first ? 'new-password' : 'current-password', placeholder: 'Password' });
  const again = first ? h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'Repeat password' }) : null;
  const msg = h('div', { class: 'result bad', hidden: true });
  const fail = (t) => { msg.textContent = t; msg.hidden = false; };
  const form = h('form', { class: 'card narrow', onsubmit: async (e) => {
    e.preventDefault();
    if (first && pw.value !== again.value) return fail('The two passwords are different.');
    try { await api('POST', first ? 'api/auth/setup' : 'api/auth/login', { password: pw.value }); await openSettings(); }
    catch (err) { fail(err.message); }
  } },
    h('h2', {}, first ? 'Set an admin password' : 'Sign in'),
    h('p', { class: 'sm' }, first
      ? 'Settings hold the logins for your network gear, so they sit behind a password. The map itself stays open to anyone on your network. At least 8 characters.'
      : 'Enter the admin password to change settings.'),
    pw, again, msg, h('button', { class: 'primary' }, first ? 'Set password' : 'Sign in'));
  setTimeout(() => pw.focus());
  return form;
}
function sourceList() {
  const types = st.data.types;
  const cards = st.data.sources.map((src) => {
    const live = S.sources.find((x) => x.id === src.id) || {};
    const status = live.ok ? `Working · answered in ${live.ms} ms` : live.ok === false ? live.error : 'Waiting for its first answer…';
    return h('div', { class: 'card src-card' },
      dot(live.ok ? 'ok' : live.ok === false ? 'bad' : ''),
      h('div', { class: 'grow' },
        h('div', { class: 'nm' }, src.name || (types[src.type] || {}).label || src.type, h('span', { class: 'chip' }, (types[src.type] || {}).label || src.type)),
        h('div', { class: 'sm' }, src.url || src.host || ''),
        h('div', { class: 'sm' + (live.ok === false ? ' err' : '') }, status)),
      h('button', { class: 'ghost', onclick: () => editSource(src) }, 'Edit'),
      h('button', { class: 'ghost', onclick: async () => {
        if (!confirm(`Remove "${src.name || src.type}" from Burrow?`)) return;
        try { await api('DELETE', 'api/sources/' + src.id); } catch (e) { alert(e.message); }
        await openSettings(); refresh();
      } }, 'Remove'));
  });
  return h('div', {},
    h('div', { class: 'set-h' }, h('h2', {}, 'Sources'), h('span', { class: 'grow' }),
      h('button', { class: 'primary', onclick: () => { st.mode = 'pick'; renderSettings(); } }, 'Add source'),
      h('button', { class: 'ghost', onclick: async () => { await api('POST', 'api/auth/logout').catch(() => {}); openSettings(); } }, 'Sign out')),
    cards.length ? cards : h('div', { class: 'card empty' }, 'No sources yet, so the map is showing demo data. Add UniFi first: it draws the map. Then add the hosts you want to click into.'),
    cards.length ? finder() : null);
}
// Suggestions for sources: the server goes through the networks in the background and this draws how far it is.
let scanTimer = null;
async function pollScan() {
  clearTimeout(scanTimer);
  try { st.scan = await api('GET', 'api/discover'); } catch (e) { st.scan = { error: e.message }; }
  if (st.mode === 'list' && ui.view === 'settings') renderSettings();   // never redraws an open form
  if (st.scan.running) scanTimer = setTimeout(pollScan, 400);
}
async function findServices() {
  try { st.scan = await api('POST', 'api/discover'); } catch (e) { st.scan = { error: e.message }; }
  renderSettings();
  if (st.scan.running) scanTimer = setTimeout(pollScan, 400);
}
function scanPicture(sc) {
  const steps = sc.steps || [], alive = new Set(sc.alive || []), hits = new Map((sc.hits || []).map((x) => [x.ip, x.type]));
  const types = st.data.types, over = !sc.running;
  const text = [
    (d, t) => `${alive.size} in use · ${d} of ${t} tried`,
    (d, t) => `${d} of ${t} checked`,
    (d, t) => `${hits.size} recognised · ${d} of ${t} asked`,
  ];
  const step = (label, i) => {
    const [d, t] = steps[i] || [0, 0], done = over || sc.phase > i + 1, on = !over && sc.phase === i + 1;
    return h('div', { class: 'step' + (done ? ' done' : on ? ' on' : '') },
      h('b', {}, `${i + 1}. ${label}`),
      h('div', { class: 'pbar' }, h('i', { style: `width:${done ? 100 : t ? (100 * d) / t : 0}%` })),
      h('div', { class: 'sm' }, done || on ? text[i](d, t) : 'Waiting'));
  };
  const nets = (sc.networks || []).map((net) => {
    const base = net.split('.').slice(0, 3).join('.');
    const cells = [];
    let used = 0;
    for (let n = 1; n < 255; n++) {
      const ip = `${base}.${n}`, kind = hits.get(ip), up = alive.has(ip);
      if (up) used++;
      cells.push(h('i', { class: kind ? 'hit' : up ? 'up' : '', title: ip + (kind ? ' · ' + ((types[kind] || {}).label || kind) : up ? ' · in use' : '') }));
    }
    return h('div', {}, h('div', { class: 'sm' }, `${net} · ${used} in use`), h('div', { class: 'netgrid' }, cells));
  });
  return h('div', { class: 'scan', role: 'status', 'aria-label': sc.running ? 'Looking for services' : 'Search finished' },
    h('div', { class: 'steps' }, ['Addresses in use', 'Open ports', 'What they are'].map(step)),
    nets,
    h('div', { class: 'sm key' }, h('i', {}), 'no answer', h('i', { class: 'up' }), 'in use', h('i', { class: 'hit' }), 'a service Burrow can show'));
}
function finder() {
  const sc = st.scan || {}, types = st.data.types, res = sc.result;
  const taken = new Set(st.data.sources.map((s) => `${s.type}|${s.url || s.host + (s.port && String(s.port) !== '443' ? ':' + s.port : '')}`));
  const found = ((res && res.found) || []).filter((f) => !taken.has(f.key));
  const dismiss = async (body) => {
    try { await api('POST', 'api/discover/dismiss', body); } catch (e) { return alert(e.message); }
    pollScan();
  };
  const rows = found.map((f) => h('div', { class: 'found' },
    h('div', { class: 'grow' },
      h('div', { class: 'nm' }, f.name, h('span', { class: 'chip' }, (types[f.type] || {}).label || f.type)),
      h('div', { class: 'sm' }, (f.url || f.host + (f.port ? ':' + f.port : '')) + (f.on_map ? '' : ' · not a device on the map'))),
    h('button', { class: 'primary', onclick: () => editSource({ type: f.type, name: f.name === f.ip ? '' : f.name, url: f.url, host: f.host, port: f.port }) }, 'Add login'),
    h('button', { class: 'ghost', title: 'Do not suggest this again', onclick: () => dismiss({ key: f.key }) }, 'Dismiss')));
  const summary = sc.error ? sc.error
    : res ? `${found.length ? found.length + ' without a source yet' : 'Nothing new found'}. Tried ${res.addresses} addresses; ${res.answered} are in use.`
    : null;
  return h('div', { class: 'card' },
    h('div', { class: 'set-h', style: 'margin:0' },
      h('div', { class: 'grow' }, h('h2', {}, 'Find services'),
        h('p', { class: 'sm', style: 'margin:0' }, 'Goes through every address on your networks for Proxmox, Synology, Portainer and ESXi that have no source yet. It only asks each one what it is; you add the login.')),
      h('button', { class: 'ghost', disabled: sc.running ? '' : null, onclick: findServices }, sc.running ? 'Looking…' : res ? 'Look again' : 'Find services')),
    sc.running || res ? scanPicture(sc) : null,
    summary ? h('div', { class: 'sm' + (sc.error ? ' err' : ''), style: 'margin-top:10px' }, summary,
      res && res.dismissed ? [' ', h('button', { class: 'lnk', onclick: () => dismiss({ restore: true }) }, `Show ${res.dismissed} dismissed`)] : null) : null,
    rows);
}
function typePicker() {
  return h('div', {},
    h('div', { class: 'set-h' }, h('h2', {}, 'Add a source'), h('span', { class: 'grow' }),
      h('button', { class: 'ghost', onclick: () => { st.mode = 'list'; renderSettings(); } }, 'Cancel')),
    h('div', { class: 'picker' }, Object.entries(st.data.types).map(([key, t]) =>
      h('button', { class: 'card pick', onclick: () => editSource({ type: key }) }, h('b', {}, t.label), h('span', { class: 'sm' }, t.blurb)))));
}
function editSource(src) {
  const spec = st.data.types[src.type];
  st.mode = 'form'; st.type = src.type; st.id = src.id || null; st.has = src._has || []; st.result = null; st.busy = false;
  st.values = {};
  for (const f of spec.fields) st.values[f.key] = src[f.key] ?? f.default ?? (f.kind === 'checkbox' ? false : '');
  renderSettings();
}
function fieldEl(f) {
  const v = st.values[f.key];
  let input;
  if (f.kind === 'select') {
    input = h('select', { onchange: (e) => { st.values[f.key] = e.target.value; renderSettings(); } },
      f.options.map(([val, label]) => h('option', { value: val, selected: String(v) === val ? '' : null }, label)));
  } else if (f.kind === 'checkbox') {
    input = h('input', { type: 'checkbox', checked: v ? '' : null, onchange: (e) => { st.values[f.key] = e.target.checked; } });
    return h('label', { class: 'field check' }, input, h('span', {}, f.label), f.hint ? h('small', {}, f.hint) : null);
  } else {
    const saved = f.kind === 'password' && st.has.includes(f.key);
    input = h('input', { type: f.kind === 'password' ? 'password' : 'text', value: v, autocomplete: 'off', spellcheck: 'false',
      placeholder: saved ? 'Saved. Leave blank to keep it.' : f.placeholder || '', oninput: (e) => { st.values[f.key] = e.target.value; } });
  }
  return h('label', { class: 'field' }, h('span', {}, f.label + (f.required ? '' : ' (optional)')), input, f.hint ? h('small', {}, f.hint) : null);
}
function sourceForm() {
  const spec = st.data.types[st.type];
  const shown = spec.fields.filter((f) => Object.entries(f.show_if || {}).every(([k, val]) => String(st.values[k]) === val));
  const send = () => ({ id: st.id, type: st.type, values: st.values });
  const run = async (fn) => { st.busy = true; st.result = null; renderSettings(); try { await fn(); } catch (e) { st.result = { ok: false, message: e.message }; } st.busy = false; renderSettings(); };
  const test = () => run(async () => { st.result = await api('POST', 'api/sources/test', send()); });
  const save = () => run(async () => {
    await api(st.id ? 'PUT' : 'POST', 'api/sources' + (st.id ? '/' + st.id : ''), send());
    await openSettings(); refresh();
  });
  return h('form', { class: 'card form', onsubmit: (e) => { e.preventDefault(); save(); } },
    h('h2', {}, (st.id ? 'Edit ' : 'Add ') + spec.label),
    h('p', { class: 'sm' }, spec.blurb),
    h('details', { class: 'help', open: st.id ? null : '' }, h('summary', {}, 'Where to get these details'),
      spec.help.map((line) => (line.startsWith('$ ') ? h('code', {}, line.slice(2)) : h('p', {}, line)))),
    shown.filter((f) => !f.advanced).map(fieldEl),
    h('details', { class: 'adv' }, h('summary', {}, 'Advanced'), shown.filter((f) => f.advanced).map(fieldEl)),
    st.busy ? h('div', { class: 'result' }, 'Trying it now… this can take up to 25 seconds.') : null,
    st.result ? h('div', { class: 'result ' + (st.result.ok ? 'good' : 'bad') }, (st.result.ok ? 'It works. ' : 'It did not work. ') + st.result.message) : null,
    h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'ghost', disabled: st.busy ? '' : null, onclick: test }, 'Test connection'),
      h('button', { class: 'primary', disabled: st.busy ? '' : null }, 'Save'),
      h('button', { type: 'button', class: 'ghost', onclick: () => { st.mode = 'list'; renderSettings(); } }, 'Cancel')));
}

// ---------- events ----------
$('#tabs').addEventListener('click', (e) => e.target.dataset.view && setView(e.target.dataset.view));
$('#search').addEventListener('input', (e) => { ui.q = e.target.value; render(); });
$('#search').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || ui.view !== 'map') return;
  const q = ui.q.trim().toLowerCase(), hit = q && placed.find((n) => matches(n, q));
  if (hit) select(hit.id, true);
});
$('#nest').checked = ui.nest;
$('#nest').addEventListener('change', (e) => { ui.nest = e.target.checked; store('nest', ui.nest ? '1' : '0'); renderMap(); fit(); });
$('#clients').value = ui.clients;
$('#clients').addEventListener('change', (e) => { ui.clients = e.target.value; store('clients', ui.clients); renderMap(); fit(); });
$('#fit').addEventListener('click', fit);
$('#wltype').addEventListener('change', renderWorkloads);
$('#wlstatus').addEventListener('change', renderWorkloads);
$('#devstate').addEventListener('change', renderDevices);
$('#devlink').addEventListener('change', renderDevices);
$('#devreset').addEventListener('click', () => { devOrder = []; store('devcols', '[]'); renderDevices(); });
$('#wlcolbtn').addEventListener('click', () => toggleWlMenu($('#wlcols').hidden));
window.addEventListener('pointerdown', (e) => { if (!$('#wlcols').hidden && !e.target.closest('#wlcolwrap')) toggleWlMenu(false); });
window.addEventListener('pointerdown', (e) => { if (!$('#attn').hidden && !e.target.closest('#attn, #attnbtn')) toggleAttention(false); });
const setTheme = (t) => { document.documentElement.dataset.theme = t; store('theme', t); };
setTheme(store('theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
$('#theme').addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));

const vp = $('#viewport');
let drag = null;
vp.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, tx: ui.tf.x, ty: ui.tf.y, moved: false }; });
window.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  drag.moved = true; vp.classList.add('drag');
  ui.tf.x = drag.tx + dx; ui.tf.y = drag.ty + dy; applyTf();
});
window.addEventListener('pointerup', (e) => {
  const d = drag; drag = null; vp.classList.remove('drag');
  if (!d || d.moved || !vp.contains(e.target)) return;
  const tog = e.target.closest('[data-tog]'), node = e.target.closest('.node');
  if (tog) { const id = tog.dataset.tog; ui.collapsed.has(id) ? ui.collapsed.delete(id) : ui.collapsed.add(id); renderMap(); }
  else if (node) select(node.dataset.id);
  else if (ui.selected) select(null);
});
vp.addEventListener('wheel', (e) => {
  e.preventDefault();
  const r = vp.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
  const k = Math.min(2.5, Math.max(0.15, ui.tf.k * Math.exp(-e.deltaY * 0.0015)));
  ui.tf.x = mx - ((mx - ui.tf.x) / ui.tf.k) * k; ui.tf.y = my - ((my - ui.tf.y) / ui.tf.k) * k; ui.tf.k = k;
  applyTf();
}, { passive: false });
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('#attn').hidden) toggleAttention(false);
  else if (!$('#wlcols').hidden) toggleWlMenu(false);
  else if (ui.selected) select(null);
});

refresh();
setInterval(refresh, 10000);
setInterval(renderHeader, 1000);
