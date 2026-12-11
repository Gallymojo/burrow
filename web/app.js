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
function fmtAgo(t) {
  if (!t) return '';
  const s = Math.max(0, Date.now() / 1000 - t);
  return s < 90 ? 'a minute' : s < 5400 ? Math.round(s / 60) + ' minutes' : s < 129600 ? Math.round(s / 3600) + ' hours' : Math.round(s / 86400) + ' days';
}
const fmtWhen = (t) => (t ? new Date(t * 1000).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const pct = (used, max) => (max ? (100 * (used || 0)) / max : null);
// How much of the last week a device was online, from the on/off changes Burrow recorded: { pct, parts: [[from, to, online]] }
function availability(n) {
  const t = n.track, now = Date.now() / 1000;
  if (!t || now - t.from < 3600) return null;
  const parts = [];
  let at = t.from, on = t.changes.length ? !t.changes[0][1] : !!n.online;
  for (const [when, online] of t.changes) { if (when > at) parts.push([at, when, on]); at = Math.max(at, when); on = online; }
  parts.push([at, now, on]);
  const up = parts.reduce((sum, [a, b, o]) => sum + (o ? b - a : 0), 0);
  return { pct: (100 * up) / (now - t.from), parts, from: t.from, to: now };
}
const fmtPct = (v) => (v >= 99.95 ? '100%' : v.toFixed(v >= 99 ? 2 : 1) + '%');
async function renameNode(n) {
  const name = prompt(`Name for this device in Burrow.\nLeave empty to go back to "${n.own_name || n.name}".`, n.name);
  if (name == null) return;
  try { await api('POST', 'api/name', { id: n.id, name }); await refresh(); }
  catch (e) { alert(/sign in/i.test(e.message) ? 'Sign in under Settings first, then rename it here.' : e.message); }
}
// A guest is named by its hypervisor, the same machine on the map by the network controller. Say both.
function alias(w) {
  const n = w.node_id && byId.get(w.node_id);
  return n && !w.dup_mac && n.name.toLowerCase() !== w.name.toLowerCase() ? `on the map as ${n.name}${n.ip ? ', ' + n.ip : ''}` : null;
}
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
  const cls = ['node', n.id === ui.selected && 'sel', !n.online && 'off', q && !matches(n, q) && 'dim', issueBy.has(n.id) && 'issue-' + issueBy.get(n.id), n.id === ui.focus && 'focus'].filter(Boolean).join(' ');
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
  const panel = $('#panel'), sheet = !panel.hidden && panel.offsetWidth >= vp.width - 2;   // on a phone the panel covers the bottom, not the side
  const avail = vp.width - (panel.hidden || sheet ? 0 : panel.offsetWidth), tall = vp.height - (sheet ? panel.offsetHeight : 0);
  ui.tf.k = Math.max(ui.tf.k, 0.8);
  ui.tf.x = avail / 2 - (n.x + n.w / 2) * ui.tf.k;
  ui.tf.y = tall / 2 - (n.y + n.h / 2) * ui.tf.k;
  applyTf();
}
// Points the map at a device without leaving the panel that is open (used from a switch's port list).
function focusNode(id) {
  ui.focus = id;
  renderMap(); renderPanel();
  const n = placed.find((p) => p.id === id);
  if (n) centerOn(n); else select(id, true);   // not drawn with the current filter: open it instead
}

// ---------- side panel ----------
function workloadRow(w) {
  const sub = [w.detail, w.ports && w.ports.length ? w.ports.join(', ') : null, w.note || fmtUptime(w.uptime),
    alias(w), w.dup_mac ? `same MAC as ${w.dup_mac.others.map((o) => o.name).join(', ')}` : null].filter(Boolean).join(' · ');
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
      h('div', {}, h('span', {}, p.platform === 'docker' ? 'Memory used by containers' : 'Memory'), bar(memPct(st), memLabel(st))),
      st.disk_max ? h('div', {}, h('span', {}, 'Disk'), bar(pct(st.disk_used, st.disk_max), `${fmtBytes(st.disk_used || 0)} / ${fmtBytes(st.disk_max)}`)) : null) : null,
    st.docker_disk != null ? h('div', { class: 'sm', style: 'margin:0 0 8px' }, `Docker uses ${fmtBytes(st.docker_disk)} of disk` + (st.docker_free > 2 ** 30 ? ` · about ${fmtBytes(st.docker_free)} of that is unused (old images, volumes, build cache)` : '')) : null,
    st.error ? h('div', { class: 'note' }, 'No containers listed: ' + st.error) : null,
    p.workloads.length ? h('div', { class: 'rows' }, rows) : h('div', { class: 'sm' }, 'Nothing running here.'));
}
function svg(tag, attrs, ...kids) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, v);
  el.append(...kids.flat().filter(Boolean));
  return el;
}
// A strip for the last week: green while the device was online, red while it was not.
function timeline(a) {
  const W = 420, span = a.to - a.from;
  return h('div', { class: 'tline', title: 'Online (green) and offline (red) over the last 7 days' },
    svg('svg', { viewBox: `0 0 ${W} 10`, preserveAspectRatio: 'none' }, a.parts.map(([from, to, on]) =>
      svg('rect', { x: ((from - a.from) / span) * W, y: 0, width: Math.max(1.5, ((to - from) / span) * W), height: 10, class: on ? 'on' : 'off' }))),
    h('div', { class: 'sm ends' }, h('span', {}, fmtWhen(a.from)), h('span', {}, 'now')));
}
// Latency (line) and packet loss (red bars) for one gateway, from the five-minute averages the server keeps.
const hist = {};   // node id -> { at, series }
function gatewayChart(name, pts, hours) {
  const to = Date.now() / 1000, from = to - hours * 3600, W = 420, H = 70;
  const rows = pts.filter((p) => p[0] >= from);
  if (rows.length < 2) return h('div', { class: 'sm' }, `${name}: not enough history yet. Burrow adds a point every five minutes.`);
  const ms = rows.map((p) => p[1]).filter((v) => v != null), top = Math.max(20, ...ms) * 1.15;
  const x = (t) => ((t - from) / (to - from)) * W, y = (v) => H - (v / top) * H;
  let d = '', pen = false;
  for (const [t, v] of rows) { if (v == null) { pen = false; continue; } d += `${pen ? 'L' : 'M'}${x(t).toFixed(1)},${y(v).toFixed(1)}`; pen = true; }
  const lossy = rows.filter((p) => p[2] > 0), avg = ms.length ? ms.reduce((a, b) => a + b, 0) / ms.length : null;
  return h('div', { class: 'chart' },
    h('div', { class: 'sm', style: 'margin:0' }, h('b', {}, name), ` · ${avg != null ? `average ${Math.round(avg)} ms, worst ${Math.round(Math.max(...ms))} ms` : 'no answer'} · `,
      lossy.length ? h('span', { class: 'lossy' }, `packet loss in ${lossy.length} of ${rows.length} five-minute periods`) : 'no packet loss'),
    svg('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none' },
      lossy.map((p) => svg('rect', { x: x(p[0]), y: H - Math.max(4, (p[2] / 100) * H), width: Math.max(1.5, (300 / (to - from)) * W), height: Math.max(4, (p[2] / 100) * H), class: 'loss' })),
      svg('path', { d, class: 'ms' })),
    h('div', { class: 'sm ends' }, h('span', {}, fmtWhen(from)), h('span', {}, `top of chart ${Math.round(top)} ms`), h('span', {}, 'now')));
}
function gatewayCharts(n) {
  const c = hist[n.id];
  if (!c || Date.now() - c.at > 300000) {
    hist[n.id] = { at: Date.now(), series: c ? c.series : null };
    fetch('api/history?id=' + encodeURIComponent(n.id)).then((r) => r.json()).then((j) => { hist[n.id].series = j.series || {}; if (ui.selected === n.id) renderPanel(); }).catch(() => {});
  }
  const series = hist[n.id].series;
  if (!series) return null;
  const hours = store('histrange') === '168' ? 168 : 24;
  return h('div', { class: 'rows' }, h('div', { class: 'stack', style: 'display:flex;gap:10px;align-items:center' }, 'Internet connection',
    h('span', { style: 'flex:1' }), [[24, '24 hours'], [168, '7 days']].map(([v, label]) => h('button', { class: 'lnk' + (v === hours ? ' on' : ''), onclick: () => { store('histrange', String(v)); renderPanel(); } }, label))),
    Object.keys(series).length ? Object.entries(series).map(([name, pts]) => gatewayChart(name, pts, hours)) : h('div', { class: 'sm' }, 'No history yet. Burrow adds a point every five minutes.'));
}
const fmtW = (w) => (w == null ? '' : w >= 1000 ? (w / 1000).toFixed(2) + ' kW' : (w >= 100 ? Math.round(w) : w.toFixed(1)) + ' W');
const fmtRate = (b) => (b == null ? '' : b * 8 >= 1e6 ? ((b * 8) / 1e6).toFixed(b * 8 >= 1e7 ? 0 : 1) + ' Mb/s' : b * 8 >= 1e3 ? Math.round((b * 8) / 1e3) + ' kb/s' : '0');
const fmtSpeed = (m) => (m == null ? '' : m >= 1000 ? m / 1000 + ' GbE' : m + ' Mb');
// What a Shelly, Tasmota or WLED says about itself.
function smartBlock(n) {
  const i = n.web.info, fact = (k, v) => (v == null || v === '' ? null : h('div', {}, h('span', {}, k), v));
  return h('div', { class: 'plat' },
    h('div', { class: 'plat-h' }, h('span', { class: 'pf p-smart' }, h('i'), n.web.kind), h('h3', {}, i.model || ''), h('span', { class: 'spacer', style: 'flex:1' }),
      h('a', { href: n.web.url, target: '_blank', rel: 'noopener' }, 'Open ↗')),
    i.locked ? h('div', { class: 'sm' }, 'It asks for a login, so Burrow cannot read its details.') : h('div', { class: 'facts' },
      fact('Firmware', i.fw), fact('Switched', i.on == null ? null : i.on ? 'On' : 'Off'),
      fact('Power now', i.power == null ? null : fmtW(i.power)), fact('Temperature', i.temp == null ? null : Math.round(i.temp) + ' °C'),
      fact('Its own name', i.name && i.name !== n.name ? i.name : null)),
    i.update ? h('div', { class: 'note' }, `Firmware ${i.update} is available. Open its web page to install it.`) : null);
}
// A switch drawn as its sockets, then a line for each one in use.
function portsBlock(n) {
  const ports = n.meta.ports, on = new Map();
  for (const c of S.nodes) if (c.parent === n.id && c.link && c.link.type !== 'wireless' && c.link.port != null) on.set(c.link.port, [...(on.get(c.link.port) || []), c]);
  const up = byId.get(n.parent), poe = ports.reduce((sum, p) => sum + (p.poe || 0), 0);
  const who = (p) => (p.uplink && up ? [up] : on.get(p.idx) || []);
  const cls = (p) => (p.off ? 'disabled' : !p.up ? 'down' : p.speed >= 1000 ? 'fast' : 'slow');
  const tip = (p) => [`Port ${p.idx}`, p.name && p.name !== `Port ${p.idx}` ? p.name : null, p.off ? 'switched off' : p.up ? fmtSpeed(p.speed) : 'nothing connected',
    p.poe ? `PoE ${p.poe.toFixed(1)} W` : null, who(p).map((c) => c.name).join(', ') || null].filter(Boolean).join(' · ');
  const used = ports.filter((p) => p.up);
  return h('div', { class: 'plat' },
    h('div', { class: 'plat-h' }, h('h3', {}, 'Ports'), h('span', { class: 'count' }, `${used.length} of ${ports.length} in use` + (poe ? ` · PoE ${poe.toFixed(1)} W` : ''))),
    h('div', { class: 'ports' }, ports.map((p) => h('button', { class: `port ${cls(p)}${p.sfp ? ' sfp' : ''}${p.uplink ? ' uplink' : ''}${who(p).some((c) => c.id === ui.focus) ? ' picked' : ''}`, title: tip(p),
      onclick: () => { const c = who(p)[0]; if (c) focusNode(c.id); } }, String(p.idx), p.poe ? h('i', { title: 'Feeding power' }, '⚡') : null))),
    h('div', { class: 'sm legend2' }, h('i', { class: 'port fast' }), '1 GbE or faster', h('i', { class: 'port slow' }), 'slower', h('i', { class: 'port down' }), 'empty', h('span', { style: 'margin-left:6px' }, '⚡ feeding power (PoE)')),
    h('div', { class: 'sm', style: 'margin:0 0 8px' }, 'Click a port or a name to find it on the map. Click the device on the map to open it.'),
    used.length ? h('div', { class: 'rows' }, used.map((p) => h('div', { class: 'row portrow' }, h('span', { class: 'pnum' }, String(p.idx)),
      h('div', { class: 'grow' }, h('div', { class: 'nm' }, ...(who(p).length ? who(p).flatMap((c, k) => [k ? ', ' : null, h('button', { class: 'lnk' + (c.id === ui.focus ? ' on' : ''), title: 'Show on the map', onclick: () => focusNode(c.id) }, c.name)]).filter(Boolean) : [h('span', { class: 'sm', style: 'margin:0' }, 'something Burrow has no name for')]),
        p.uplink ? h('span', { class: 'chip' }, 'uplink') : null),
        h('div', { class: 'sm' }, [fmtSpeed(p.speed), p.poe ? `PoE ${p.poe.toFixed(1)} W` : null, p.rx != null || p.tx != null ? `↓ ${fmtRate(p.rx) || 0} ↑ ${fmtRate(p.tx) || 0}` : null].filter(Boolean).join(' · ')))))) : null);
}
function routerBlock(n) {
  const pf = n.meta.pf, gwOk = (g) => (g.status || 'online') === 'online';
  return h('div', { class: 'plat' },
    h('div', { class: 'plat-h' }, h('span', { class: 'pf p-pfsense' }, h('i'), 'pfSense'), h('h3', {}, n.meta.version || ''),
      h('span', { class: 'count' }, [pf.wan_ip ? 'WAN ' + pf.wan_ip : null, pf.temp ? Math.round(pf.temp) + ' °C' : null, n.meta.uptime_text ? 'up ' + n.meta.uptime_text : null].filter(Boolean).join(' · '))),
    pf.cpu != null || pf.mem != null ? h('div', { class: 'hoststats' },
      h('div', {}, h('span', {}, `CPU${pf.cpus ? ` · ${pf.cpus} cores` : ''}`), bar(pf.cpu)),
      h('div', {}, h('span', {}, 'Memory'), bar(pf.mem)),
      pf.disk != null ? h('div', {}, h('span', {}, 'Disk'), bar(pf.disk)) : null) : null,
    pf.gateways.length ? h('div', { class: 'rows' }, h('div', { class: 'stack' }, 'Gateways'), pf.gateways.map((g) => h('div', { class: 'row' }, dot(gwOk(g) ? 'ok' : 'bad'),
      h('div', { class: 'grow' }, h('div', { class: 'nm' }, g.name), h('div', { class: 'sm' }, [g.status || 'online', g.delay != null ? Math.round(g.delay) + ' ms' : null, g.loss != null ? g.loss + '% loss' : null, g.monitor ? 'checks ' + g.monitor : null].filter(Boolean).join(' · ')))))) : null,
    gatewayCharts(n),
    (pf.pools || []).length ? h('div', { class: 'rows' }, h('div', { class: 'stack' }, `Addresses handed out${pf.fixed ? ` · ${pf.fixed} more are fixed` : ''}`), pf.pools.map((p) => h('div', { class: 'row pool' }, dot(p.used / p.size >= 0.9 ? 'warn' : 'ok'),
      h('div', { class: 'grow' }, h('div', { class: 'nm' }, p.name), h('div', { class: 'sm' }, `${p.from} to ${p.to}`)), h('div', { class: 'wide' }, bar((100 * p.used) / p.size, `${p.used} of ${p.size} in use`))))) : null,
    (pf.vpn || []).length ? h('div', { class: 'rows' }, h('div', { class: 'stack' }, 'VPN'), pf.vpn.map((v) => h('div', { class: 'row' }, dot(v.up ? 'ok' : ''),
      h('div', { class: 'grow' }, h('div', { class: 'nm' }, v.name || v.kind), h('div', { class: 'sm' }, [v.kind, v.detail].filter(Boolean).join(' · ')))))) : null,
    pf.interfaces.length ? h('div', { class: 'rows' }, h('div', { class: 'stack' }, 'Interfaces'), pf.interfaces.map((i) => h('div', { class: 'row' }, dot(/^(up|associated)$/.test(i.status || '') ? 'ok' : ''),
      h('div', { class: 'grow' }, h('div', { class: 'nm' }, i.name), h('div', { class: 'sm' }, [i.ip, i.status, i.media].filter(Boolean).join(' · ')))))) : null);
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
  const scroll = panel.scrollTop, avail = n.kind === 'group' ? null : availability(n);
  panel.replaceChildren(...[
    h('button', { class: 'ghost close', onclick: () => select(null) }, '✕'),
    h('h2', {}, n.name, n.kind === 'group' ? null : h('button', { class: 'lnk rename', title: 'Give this device your own name', onclick: () => renameNode(n) }, 'Rename')),
    n.own_name ? h('div', { class: 'sm', style: 'margin:0' }, `Reported as “${n.own_name}”`) : null,
    h('div', { class: 'kicker' }, dot(n.online ? 'ok' : 'bad'), n.online ? 'Online' : 'Offline', kind ? ' · ' + kind : '', n.model ? ' · ' + n.model : ''),
    n.kind === 'group' ? h('div', { class: 'sm' }, 'Hosts that answered an API but could not be matched to a device on the network map. Check the IP in the source config.') :
    h('div', { class: 'facts' },
      fact('IP address', n.ip), fact('MAC', n.mac), fact('Uplink', uplink),
      fact('Link', l.type === 'wireless' ? [l.signal != null ? l.signal + ' dBm' : null, l.band].filter(Boolean).join(' · ') : l.speed ? (l.speed >= 1000 ? l.speed / 1000 + ' GbE' : l.speed + ' Mb') : null),
      fact('Uptime', fmtUptime(n.meta && n.meta.uptime) || (n.meta && n.meta.uptime_text)), fact('Connected', isInfra(n) && kidsCount ? kidsCount + ' devices' : null),
      fact('Network', n.meta && n.meta.network), fact('Placed', n.meta && n.meta.matched_by), fact('Firmware', n.meta && n.meta.version),
      fact(n.online ? 'Online for' : 'Offline for', fmtAgo(n.since)), fact('First seen', fmtWhen(n.first_seen)),
      fact('Address', ({ fixed: 'Fixed (reserved on the router)', dhcp: 'Handed out by the router, can change' })[n.meta && n.meta.address]),
      fact('Online, last 7 days', avail ? fmtPct(avail.pct) : null)),
    avail && avail.parts.length > 1 ? timeline(avail) : null,
    n.url ? h('div', { style: 'margin-top:10px' }, h('a', { href: n.url, target: '_blank', rel: 'noopener' }, 'Open web UI ↗')) : null,
    n.web && !n.web.info ? h('div', { style: 'margin-top:10px' }, h('a', { href: n.web.url, target: '_blank', rel: 'noopener' }, `Open its web page${n.web.kind ? ` (${n.web.kind})` : ''} ↗`), n.web.title && n.web.title !== n.web.kind ? h('span', { class: 'sm', style: 'margin-left:8px' }, n.web.title) : null) : null,
    n.hosted_on ? h('div', { class: 'note' }, `Runs as ${TYPE[n.hosted_on.type] || 'guest'} “${n.hosted_on.workload}” on `,
      h('button', { class: 'lnk', onclick: () => select(n.hosted_on.node_id, true) }, n.hosted_on.host), ` (${PLATFORM[n.hosted_on.platform] || n.hosted_on.platform}).`) : null,
    n.meta && n.meta.pf ? routerBlock(n) : null,
    n.meta && n.meta.ports ? portsBlock(n) : null,
    n.web && n.web.info ? smartBlock(n) : null,
    n.platforms.map(platformBlock)].flat().filter(Boolean));
  panel.scrollTop = panel.dataset.for === n.id ? scroll : 0;
  panel.dataset.for = n.id;
}
function select(id, center) {
  ui.selected = id; ui.focus = null;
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
  { id: 'name', label: 'Name', w: 240, cell: (w) => [dot(statusClass(w.status)), ' ', w.name, alias(w) ? h('span', { class: 'sm aka' }, alias(w)) : null], tip: (w) => [w.name, alias(w)].filter(Boolean).join(' · ') },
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

// Hosts folded shut on the Workloads page, remembered in this browser.
const wlClosed = new Set((() => { try { return JSON.parse(store('wlclosed') || '[]'); } catch (e) { return []; } })());
const saveWlClosed = () => store('wlclosed', JSON.stringify([...wlClosed]));
let wlKeys = [];   // the hosts in the table right now
function foldAll(shut) {
  for (const k of wlKeys) shut ? wlClosed.add(k) : wlClosed.delete(k);
  saveWlClosed(); renderWorkloads();
}
function renderWorkloads() {
  if (wlDrag) return;   // a refresh must not replace the header under the pointer
  const q = ui.q.trim().toLowerCase(), type = $('#wltype').value, status = $('#wlstatus').value;
  const cols = wlVisible();
  const lead = Math.max(1, cols.findIndex((c) => c.host) < 0 ? cols.length : cols.findIndex((c) => c.host));
  const body = [];
  let shown = 0, total = 0;
  wlKeys = [];
  for (const n of S.nodes) for (const p of n.platforms) {
    total += p.workloads.length;
    const ws = p.workloads.filter((w) => (type === 'all' || w.type === type) && (status === 'all' || statusClass(w.status) === status)
      && (!q || [w.name, w.detail, w.group, n.name].some((s) => s && s.toLowerCase().includes(q))))
      .sort((a, b) => (statusClass(a.status) === 'off') - (statusClass(b.status) === 'off') || a.name.localeCompare(b.name));
    if (!ws.length) continue;
    shown += ws.length;
    const st = p.stats || {}, key = `${n.id}|${p.name}`, shut = wlClosed.has(key) && !q;   // a search opens everything it finds
    wlKeys.push(key);
    const flip = () => { wlClosed.has(key) ? wlClosed.delete(key) : wlClosed.add(key); saveWlClosed(); renderWorkloads(); };
    body.push(h('tr', { class: 'host' + (shut ? ' shut' : '') },
      h('td', { colspan: lead }, h('button', { class: 'fold', 'aria-expanded': String(!shut), title: shut ? 'Show its guests' : 'Hide its guests', onclick: flip }, shut ? '▸' : '▾'),
        h('span', { class: `pf p-${p.platform}` }, h('i'), PLATFORM[p.platform] || p.platform), ' ',
        h('button', { class: 'lnk', style: 'font-weight:600', onclick: () => select(n.id, true) }, n.name), h('span', { class: 'sm' }, n.ip || ''),
        h('span', { class: 'sm' }, `${ws.filter((w) => w.status === 'running').length} of ${ws.length} running`)),
      ...cols.slice(lead).map((c) => h('td', {}, c.host ? c.host(st) : ''))));
    if (!shut) for (const w of ws) body.push(h('tr', {}, ...cols.map((c) => h('td', { title: (c.tip && c.tip(w)) || null }, ...[].concat(c.cell(w))))));
  }
  $('#wlcount').textContent = `${shown} of ${total}`;
  $('#wlfold').hidden = wlKeys.length < 2;
  $('#wlfold').textContent = wlKeys.every((k) => wlClosed.has(k)) ? 'Expand all' : 'Collapse all';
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
  $('#wlview').style.setProperty('--tw', table.style.width);
}
window.addEventListener('pointermove', (e) => {
  if (!wlDrag) return;
  wlPrefs.w[wlDrag.c.id] = Math.max(WL_MIN, Math.round(wlDrag.w + e.clientX - wlDrag.x));
  wlDrag.col.style.width = wlWidth(wlDrag.c) + 'px';
  wlDrag.table.style.width = wlDrag.width() + 'px'; wlDrag.table.closest('section').style.setProperty('--tw', wlDrag.table.style.width);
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
  { id: 'ip', label: 'IP address', w: 130, num: true, key: (n) => ipKey(n.ip), cell: (n) => n.ip || '' },
  { id: 'name', label: 'Name', w: 230, key: (n) => (n.name || '').toLowerCase(), text: (n) => n.name,
    cell: (n) => [dot(n.online ? 'ok' : 'bad'), ' ', n.name, n.new ? h('span', { class: 'chip new' }, 'new') : null] },
  { id: 'type', label: 'Type', w: 120, key: (n) => devType(n).toLowerCase(), cell: devType },
  { id: 'network', label: 'Network', w: 100, key: (n) => ((n.meta || {}).network || '').toLowerCase() || null, cell: (n) => (n.meta || {}).network || '' },
  { id: 'link', label: 'Connected to', w: 220, key: (n) => devConnection(n).toLowerCase() || null, cell: devConnection },
  { id: 'signal', label: 'Signal', w: 90, key: (n) => (n.link || {}).signal ?? null, cell: (n) => ((n.link || {}).signal != null ? n.link.signal + ' dBm' : '') },
  { id: 'host', label: 'Runs on', w: 110, key: (n) => (n.hosted_on ? n.hosted_on.host.toLowerCase() : null), cell: (n) => (n.hosted_on ? n.hosted_on.host : '') },
  { id: 'model', label: 'Maker / model', w: 230, key: (n) => (n.model || '').toLowerCase() || null, cell: (n) => n.model || '' },
  { id: 'mac', label: 'MAC address', w: 150, num: true, key: (n) => n.mac || null, cell: (n) => n.mac || '' },
  { id: 'uptime', label: 'Uptime', w: 90, key: (n) => (n.meta || {}).uptime ?? null, cell: (n) => fmtUptime((n.meta || {}).uptime) },
  { id: 'since', label: 'On / off for', w: 150, key: (n) => (n.since ? -n.since : null), cell: (n) => (n.since ? `${n.online ? 'online' : 'offline'} ${fmtAgo(n.since)}` : '') },
  { id: 'avail', label: 'Online, 7 days', w: 120, num: true, key: (n) => { const a = availability(n); return a ? a.pct : null; }, cell: (n) => { const a = availability(n); return a ? fmtPct(a.pct) : ''; } },
  { id: 'addr', label: 'Address type', w: 110, key: (n) => (n.meta || {}).address || null, cell: (n) => ({ fixed: 'Fixed', dhcp: 'DHCP' })[(n.meta || {}).address] || '' },
  { id: 'web', label: 'Web page', w: 130, key: (n) => (n.web ? (n.web.kind || 'page').toLowerCase() : n.url ? 'web ui' : null), text: (n) => (n.web ? n.web.url : n.url || ''),
    cell: (n) => { const u = n.web ? n.web.url : n.url; return u ? h('a', { href: u, target: '_blank', rel: 'noopener', onclick: (e) => e.stopPropagation() }, (n.web && n.web.kind) || 'Open', ' ↗') : ''; } },
  { id: 'fw', label: 'Firmware', w: 130, key: (n) => ((n.web || {}).info || {}).fw || (n.meta || {}).version || null,
    text: (n) => ((n.web || {}).info || {}).fw || (n.meta || {}).version || '',
    cell: (n) => { const i = (n.web || {}).info || {}; return [i.fw || (n.meta || {}).version || '', i.update ? h('span', { class: 'chip new', title: `Firmware ${i.update} is available` }, 'update') : null]; } },
  { id: 'power', label: 'Power', w: 90, num: true, key: (n) => ((n.web || {}).info || {}).power ?? null, cell: (n) => fmtW(((n.web || {}).info || {}).power) },
  { id: 'first', label: 'First seen', w: 140, key: (n) => n.first_seen ?? null, cell: (n) => fmtWhen(n.first_seen) },
];
const devSort = (() => { const [id, dir] = (store('devsort') || 'ip:asc').split(':'); return { id: DEVCOLS.some((c) => c.id === id) ? id : 'ip', desc: dir === 'desc' }; })();
// Columns: drag a heading onto another to move it, drag its right edge to resize, hide it from the Columns menu.
let devOrder = (() => { try { return JSON.parse(store('devcols') || '[]'); } catch (e) { return []; } })();
const devPrefs = (() => { try { const p = JSON.parse(store('devprefs') || '{}'); return { hidden: p.hidden || [], w: p.w || {} }; } catch (e) { return { hidden: [], w: {} }; } })();
const saveDevPrefs = () => store('devprefs', JSON.stringify(devPrefs));
const devWidth = (c) => Math.max(WL_MIN, devPrefs.w[c.id] || c.w);
const devColumns = () => [...devOrder.map((id) => DEVCOLS.find((c) => c.id === id)).filter(Boolean), ...DEVCOLS.filter((c) => !devOrder.includes(c.id))]
  .filter((c) => c.id === 'ip' || c.id === 'name' || !devPrefs.hidden.includes(c.id));
const cellText = (c, n) => (c.text ? c.text(n) : String(c.cell(n) ?? ''));
let devDrag = null;     // id of the heading being moved
let devResize = null;   // a column being resized
function moveDevColumn(id, onto, after) {
  if (!id || id === onto) return;
  const ids = [...devOrder.filter((x) => DEVCOLS.some((c) => c.id === x)), ...DEVCOLS.map((c) => c.id).filter((x) => !devOrder.includes(x))].filter((x) => x !== id);
  ids.splice(ids.indexOf(onto) + (after ? 1 : 0), 0, id);
  devOrder = ids.join() === DEVCOLS.map((c) => c.id).join() ? [] : ids;
  store('devcols', JSON.stringify(devOrder));
}
function devRows() {
  const state = $('#devstate').value, link = $('#devlink').value;
  // every word typed must be found somewhere; a MAC matches however it is written (aa:bb, aa-bb, aabb)
  const words = (ui.q + ' ' + $('#devq').value).toLowerCase().split(/\s+/).filter(Boolean);
  const bare = (t) => t.replace(/[^0-9a-f]/g, '');
  const hit = (n) => { const hay = [n.name, n.own_name, n.web && n.web.kind, n.web && n.web.title, n.ip, n.mac, n.model, (n.meta || {}).network, devConnection(n), devType(n)].filter(Boolean).join(' ').toLowerCase(), mac = bare(n.mac || '');
    return words.every((w) => hay.includes(w) || (/^[0-9a-f:.\-]{4,}$/.test(w) && bare(w).length >= 4 && mac.includes(bare(w)))); };
  const all = S.nodes.filter((n) => n.kind !== 'group');
  const col = DEVCOLS.find((c) => c.id === devSort.id);
  const rows = all.filter((n) => (state === 'all' || (state === 'on') === !!n.online) && (link === 'all' || (n.link || {}).type === link)
    && hit(n))
    .sort((a, b) => {
      const x = col.key(a), y = col.key(b);
      if (x == null || y == null) return (x == null) - (y == null) || (ipKey(a.ip) || 0) - (ipKey(b.ip) || 0);   // blanks last, whichever way round
      const d = typeof x === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
      return (devSort.desc ? -d : d) || (ipKey(a.ip) || 0) - (ipKey(b.ip) || 0);
    });
  return { all, rows };
}
function renderDevices() {
  if (devDrag || devResize) return;   // a refresh must not replace the headings mid-drag
  const cols = devColumns(), { all, rows } = devRows();
  $('#devreset').hidden = !devOrder.length && !devPrefs.hidden.length && !Object.keys(devPrefs.w).length;
  const watts = rows.map((n) => ((n.web || {}).info || {}).power).filter((v) => v != null);
  $('#devcount').textContent = `${rows.length} of ${all.length}` + (watts.length && !devPrefs.hidden.includes('power') ? ` · ${fmtW(watts.reduce((a, b) => a + b, 0))} measured by ${watts.length}` : '');
  if (!rows.length) return $('#devtable').replaceChildren(h('div', { class: 'empty' }, all.length ? 'Nothing matches these filters.' : 'No devices yet.'));
  const side = (e, th) => e.clientX > th.getBoundingClientRect().left + th.offsetWidth / 2;   // dropped on the right half: goes after
  const mark = (th, cls) => { th.classList.remove('drop-before', 'drop-after'); if (cls) th.classList.add(cls); };
  const width = () => cols.reduce((sum, c) => sum + devWidth(c), 0);
  const table = h('table', { class: 'dev wl', style: `width:${width()}px` });
  const head = cols.map((c) => h('th', { 'aria-sort': c.id === devSort.id ? (devSort.desc ? 'descending' : 'ascending') : null,
    draggable: 'true', title: 'Drag to move this column',
    ondragstart: (e) => { if (devResize) return e.preventDefault(); devDrag = c.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', c.id); e.currentTarget.classList.add('dragging'); },
    ondragend: () => { devDrag = null; renderDevices(); },
    ondragover: (e) => { if (!devDrag || devDrag === c.id) return; e.preventDefault(); mark(e.currentTarget, side(e, e.currentTarget) ? 'drop-after' : 'drop-before'); },
    ondragleave: (e) => mark(e.currentTarget),
    ondrop: (e) => { e.preventDefault(); const id = devDrag; devDrag = null; moveDevColumn(id, c.id, side(e, e.currentTarget)); renderDevices(); } },
    h('button', { class: 'sort', onclick: () => {
      devSort.desc = c.id === devSort.id ? !devSort.desc : false; devSort.id = c.id;
      store('devsort', `${devSort.id}:${devSort.desc ? 'desc' : 'asc'}`); renderDevices();
    } }, c.label, h('span', { class: 'arrow' }, c.id === devSort.id ? (devSort.desc ? ' ▼' : ' ▲') : '')),
    h('span', { class: 'grip', title: 'Drag to resize', onpointerdown: (e) => {
      e.preventDefault(); e.stopPropagation();
      e.currentTarget.parentNode.draggable = false;
      devResize = { c, x: e.clientX, w: devWidth(c), col: table.querySelector(`col[data-col="${c.id}"]`), table, width };
      document.body.classList.add('colresize');
    } })));
  table.append(h('colgroup', {}, ...cols.map((c) => h('col', { 'data-col': c.id, style: `width:${devWidth(c)}px` }))),
    h('thead', {}, h('tr', {}, head)),
    h('tbody', {}, rows.map((n) => h('tr', { class: n.online ? '' : 'offline', title: 'Show on the map', onclick: () => select(n.id, true) },
      cols.map((c) => h('td', { class: c.num ? 'num' : null }, ...[].concat(c.cell(n))))))));
  $('#devtable').replaceChildren(table);
  $('#devview').style.setProperty('--tw', table.style.width);
}
window.addEventListener('pointermove', (e) => {
  if (!devResize) return;
  devPrefs.w[devResize.c.id] = Math.max(WL_MIN, Math.round(devResize.w + e.clientX - devResize.x));
  devResize.col.style.width = devWidth(devResize.c) + 'px';
  devResize.table.style.width = devResize.width() + 'px'; devResize.table.closest('section').style.setProperty('--tw', devResize.table.style.width);
});
const endDevResize = () => { if (!devResize) return; devResize = null; document.body.classList.remove('colresize'); saveDevPrefs(); renderDevices(); };
window.addEventListener('pointerup', endDevResize);
window.addEventListener('pointercancel', endDevResize);
function toggleDevMenu(open) {
  $('#devcols').hidden = !open;
  $('#devcolbtn').setAttribute('aria-expanded', String(open));
  if (!open) return;
  $('#devcols').replaceChildren(...DEVCOLS.map((c) => { const fixed = c.id === 'ip' || c.id === 'name'; return h('label', {}, h('input', {
    type: 'checkbox', checked: fixed || !devPrefs.hidden.includes(c.id) ? '' : null, disabled: fixed ? '' : null,
    onchange: (e) => {
      devPrefs.hidden = devPrefs.hidden.filter((id) => id !== c.id);
      if (!e.target.checked) devPrefs.hidden.push(c.id);
      saveDevPrefs(); renderDevices();
    } }), ' ', c.label); }));
}
function exportDevices() {
  const cols = devColumns(), { rows } = devRows();
  const q = (v) => (/[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
  const csv = [cols.map((c) => q(c.label)), ...rows.map((n) => cols.map((c) => q(cellText(c, n))))].map((r) => r.join(',')).join('\r\n');
  const a = h('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: `burrow-devices-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(a.href);
  return csv;
}

// ---------- issues ----------
// Everything that wants a look, worst first. 'bad' and 'warn' count towards the number in the header; 'info' does not.
let issueList = [], issueBy = new Map();
function findIssues() {
  const out = [], macs = new Set(), muted = new Set(S.muted || []);
  const add = (sev, title, detail, todo, go) => out.push({ sev, title, detail, todo, ...go });
  const lim = { cpu: 90, mem: 92, disk: 90, ...(S.limits || {}) };
  if (S.storage_ok === false) {
    add('bad', 'Settings will be lost on the next update', 'Burrow\'s data folder is not on a named Docker volume, so sources and saved logins vanish when the stack is updated.',
      'Settings shows the two lines to add to the stack. Download a backup first.', { view: 'settings' });
  }
  for (const s of S.sources) {
    if (s.ok === false) add(s.stale ? 'warn' : 'bad', s.moved ? `${s.name} has a new address` : `${s.name} is not answering`,
      (s.moved ? movedText(s.moved) + ' Burrow is still asking the old one. ' : (s.error || '')) + (s.stale ? ' The map shows what it last reported.' : ''),
      s.moved ? `Settings has a button to switch it to ${s.moved.ip}.` : 'Check its address and login in Settings.', { view: 'settings', keys: ['source:' + s.id] });
  }
  for (const n of S.nodes) {
    if (n.kind === 'group') continue;
    for (const p of n.platforms || []) {
      if (p.stats && p.stats.temp >= HOT) add('warn', `${n.name} is overheating`, `Its processor is at ${p.stats.temp} °C. Around this point it slows itself down to cool off.`,
        'Check its fan and vents, and what is keeping it busy.', { node: n.id, keys: ['temp:' + n.id] });
    }
    if (!n.online) add('bad', `${n.name} is offline`, [KIND[n.kind] || n.kind, n.ip, n.since ? 'for ' + fmtAgo(n.since) : null].filter(Boolean).join(' · '),
      'Check its power and cable. If it is meant to be off, mute this.', { node: n.id, keys: ['offline:' + n.id] });
    if (n.meta && n.meta.pf) {
      const pf = n.meta.pf;
      for (const g of pf.gateways) {
        if ((g.status || 'online') !== 'online') add('bad', `Gateway ${g.name} is ${g.status}`, [n.name, g.loss != null ? g.loss + '% packet loss' : null, g.monitor ? 'checking ' + g.monitor : null].filter(Boolean).join(' · '),
          'Your internet connection through this gateway may be down. Check the modem and the line.', { node: n.id });
        else if (g.loss >= 10) add('warn', `Gateway ${g.name} is losing packets`, `${n.name} · ${g.loss}% packet loss` + (g.delay != null ? ` · ${Math.round(g.delay)} ms` : ''),
          'A poor line or a struggling modem. Watch whether it clears.', { node: n.id });
      }
      for (const p of pf.pools || []) if (p.size && p.used / p.size >= 0.9) add('warn', `${p.name} is nearly out of addresses`, `${p.used} of ${p.size} handed out (${p.from} to ${p.to})`,
        'New devices will fail to join once it is full. Widen the range in pfSense under Services → DHCP Server.', { node: n.id, keys: [`pool:${n.id}:${p.name}`] });
      const full = [['CPU', pf.cpu, lim.cpu], ['memory', pf.mem, lim.mem], ['disk', pf.disk, lim.disk]].filter(([, v, lim]) => v != null && v >= lim);
      if (full.length) add('warn', `${n.name} is running hot`, 'pfSense: ' + full.map(([k, v]) => `${k} at ${Math.round(v)}%`).join(', '), 'Open it to see what is using it. The limits are in Settings.', { node: n.id, keys: ['hot:' + n.id] });
    }
    if (n.parent === '__unplaced__') add('warn', `${n.name} is not on the network map`, `${n.ip || 'It'} answers, but the network controller lists no device with that address.`,
      'Usually a guest sharing another one\'s MAC address, or a device on a network the controller does not manage. Fix the MAC, or add the device by hand in Settings.', { node: n.id, keys: ['unplaced:' + n.id] });
    for (const p of n.platforms) {
      const st = p.stats || {}, name = PLATFORM[p.platform] || p.platform;
      const full = [['CPU', st.cpu, lim.cpu], ['memory', memPct(st), lim.mem], ['disk', pct(st.disk_used, st.disk_max), lim.disk]].filter(([, v, lim]) => v != null && v >= lim);
      if (full.length) add('warn', `${n.name} is running hot`, `${name} host: ` + full.map(([k, v]) => `${k} at ${Math.round(v)}%`).join(', '),
        'Open it to see which guests use the most. The limits are in Settings.', { node: n.id, keys: ['hot:' + n.id] });
      if (st.docker_free >= 10 * 2 ** 30) add('info', `${fmtBytes(st.docker_free)} of disk could be freed on ${n.name}`, `Docker uses ${fmtBytes(st.docker_disk)}; that much of it belongs to images, volumes and build cache nothing uses.`,
        'In Portainer, remove unused images and volumes.', { node: n.id });
      // Guests and containers Burrow saw running that have since stopped; ones already muted are left out of the card.
      const gone = p.workloads.filter((w) => w.stopped_at && w.status !== 'running').map((w) => ({ w, key: `stopped:${n.id}:${p.name}:${w.name}` }));
      for (const part of [gone.filter((g) => !muted.has(g.key)), gone.filter((g) => muted.has(g.key))]) {
        if (!part.length) continue;
        const names = part.map((g) => g.w.name).sort(), when = Math.max(...part.map((g) => g.w.stopped_at));
        const together = part.length > 2 && part.every((g) => Math.abs(g.w.stopped_at - when) < 300);
        add(together ? 'bad' : 'warn', part.length === 1 ? `${names[0]} has stopped` : `${part.length} ${part[0].w.type === 'container' ? 'containers' : 'guests'} have stopped on ${n.name}`,
          (part.length === 1 ? `${TYPE[part[0].w.type] || part[0].w.type} on ${n.name} · ${part[0].w.status}` : names.join(', ')) + ` · ${fmtAgo(when)} ago`
            + (together ? '. They stopped together, which usually means the host restarted or had a problem.' : ''),
          `Start ${part.length === 1 ? 'it' : 'them'} from ${name}. If ${part.length === 1 ? 'it is' : 'they are'} meant to be off, mute this.`, { node: n.id, keys: part.map((g) => g.key) });
      }
      for (const w of p.workloads) {
        if (w.trouble) add('bad', w.trouble.what === 'restarting' ? `${w.name} keeps restarting` : `${w.name} is failing its health check`,
          `${TYPE[w.type] || w.type} on ${n.name} · ` + (w.trouble.what === 'restarting' ? `it has started ${w.trouble.times} times in the last 15 minutes` : `unhealthy for ${fmtAgo(w.trouble.since)}`),
          w.trouble.what === 'restarting' ? 'It starts, fails and is started again. The last lines of its log usually say why.' : 'It is running, but its own check says it is not working. Its log usually says why.',
          { node: n.id, keys: [`trouble:${n.id}:${w.name}`], link: w.logs });
        else if (statusClass(w.status) === 'warn') add('warn', `${w.name} is ${w.status}`, `${TYPE[w.type] || w.type} on ${n.name}` + (alias(w) ? ` · ${alias(w)}` : ''),
          'Open its host to look at it.', { node: n.id, keys: [`state:${n.id}:${w.name}`] });
        if (w.dup_mac && !macs.has(w.dup_mac.mac)) {   // one entry per shared address, not one per guest
          macs.add(w.dup_mac.mac);
          const shown = w.node_id && byId.get(w.node_id);
          add('warn', 'Two guests share a MAC address',
            [`${w.name} (${w.detail || w.type} on ${n.name})`, ...w.dup_mac.others.map((o) => `${o.name} (${o.detail || 'guest'} on ${o.host})`)].join(' and ')
              + ` both use ${w.dup_mac.mac}.` + (shown ? ` The network lists one device for that address: ${shown.name}${shown.ip ? ', ' + shown.ip : ''}. The other guest cannot appear on the map.` : ''),
            'Give one of them a new MAC address in the hypervisor (Hardware → Network Device), then restart it.', { node: n.id, keys: ['dupmac:' + w.dup_mac.mac] });
        }
      }
    }
    if (n.new) add('info', `${n.name} is new on the network`, [n.ip, n.mac, n.model, 'first seen ' + fmtWhen(n.first_seen)].filter(Boolean).join(' · '),
      'Nothing to do if you recognise it.', { node: n.id });
  }
  // What auto-fix is in the middle of, or could not do. A watched thing that has merely stopped already has its card above.
  for (const r of (S.watch || {}).rules || []) {
    const [, line] = watchLine(r, S.watch.paused), go = r.node && byId.has(r.node) ? { node: r.node } : { view: 'settings' };
    if (r.state === 'gave_up') add('bad', `Burrow could not bring ${r.name} back`, r.gave_up || line,
      `Look at it on ${r.host}. Once it works again Burrow goes back to watching it; to have Burrow try once more, press Try again under Settings → Auto-fix.`, { ...go, keys: ['watch:' + r.id] });
    else if (r.why === 'silent' && ['failing', 'held', 'fixing', 'waiting'].includes(r.state)) add('warn', `${r.name} is running but not answering`, `${r.url} · ${line}`,
      r.state === 'held' ? 'Auto-fix is paused or switched off for it, so restart it yourself or switch it back on in Settings.' : 'Nothing to do yet: Burrow is dealing with it and will say if that does not help.', { ...go, keys: ['watch:' + r.id] });
    else if (r.cannot && r.state !== 'missing') add('warn', `Burrow is not allowed to fix ${r.name} yet`, r.cannot,
      'Burrow asks again every ten minutes and this goes away once it may. To see it at once, press Test permission under Settings → Auto-fix.', { view: 'settings', keys: ['watchperm:' + r.id] });
    else if (r.state === 'missing') add('warn', `${r.name} is watched but is no longer on ${r.host}`, line,
      'If it was renamed or removed, take it off the list under Settings → Auto-fix.', { view: 'settings', keys: ['watch:' + r.id] });
  }
  const stale = S.nodes.filter((n) => n.web && n.web.info && n.web.info.update);
  for (const kind of new Set(stale.map((n) => n.web.kind))) {
    const list = stale.filter((n) => n.web.kind === kind);
    add('info', `${list.length} ${kind} ${list.length === 1 ? 'device has' : 'devices have'} a firmware update waiting`, list.map((n) => `${n.name} (${n.web.info.fw} → ${n.web.info.update})`).join(', '),
      'Open each one\'s web page to install it. The Devices list can be sorted by Firmware.', { node: list[0].id });
  }
  const named = new Map();
  for (const n of S.nodes) if (n.kind !== 'group' && n.name && n.name !== '?') { const k = n.name.trim().toLowerCase(); named.set(k, [...(named.get(k) || []), n]); }
  for (const [k, list] of named) if (list.length > 1) add('warn', `${list.length} devices are both called ${list[0].name}`, list.map((n) => n.ip || n.mac || n.id).join(' and '),
    'Open one on the map and press Rename to tell them apart.', { node: list[0].id, keys: ['dupname:' + k] });
  const rank = { bad: 0, warn: 1, info: 2 };
  for (const i of out) i.muted = !!(i.keys && i.keys.length && i.keys.every((k) => muted.has(k)));
  return out.sort((a, b) => rank[a.sev] - rank[b.sev]);
}
function refreshIssues() {
  issueList = findIssues();
  issueBy = new Map();
  for (const i of issueList) if (i.node && !i.muted && i.sev !== 'info' && issueBy.get(i.node) !== 'bad') issueBy.set(i.node, i.sev);
}
const EVENT = { offline: 'went offline', online: 'came back online', new: 'appeared for the first time', source_down: 'stopped answering Burrow', source_up: 'is answering Burrow again' };
const live = () => issueList.filter((i) => i.sev !== 'info' && !i.muted);
async function setMuted(i, on) {
  try { S.muted = (await api('POST', 'api/mute', { keys: i.keys, muted: on })).muted; render(); }
  catch (e) { alert(/sign in/i.test(e.message) ? 'Sign in under Settings first, then mute it here.' : e.message); }
}
function renderIssues() {
  const real = live(), info = issueList.filter((i) => i.sev === 'info'), quiet = issueList.filter((i) => i.muted && i.sev !== 'info');
  const card = (i) => h('div', { class: 'card issue ' + (i.muted ? 'info muted' : i.sev) },
    dot(i.sev === 'info' ? 'ok' : i.muted ? '' : i.sev),
    h('div', { class: 'grow' }, h('div', { class: 'nm' }, i.title), h('div', { class: 'sm' }, i.detail), i.muted ? null : h('div', { class: 'sm todo' }, i.todo)),
    h('div', { class: 'btns' },
      i.node ? h('button', { class: 'ghost', onclick: () => select(i.node, true) }, 'Show on map')
        : i.view ? h('button', { class: 'ghost', onclick: () => setView(i.view) }, 'Open Settings') : null,
      i.link ? h('a', { class: 'ghost btn', href: i.link, target: '_blank', rel: 'noopener' }, 'Open its log') : null,
      i.keys && i.sev !== 'info' ? h('button', { class: 'ghost', title: i.muted ? 'Count this as an issue again' : 'Hide this and send no messages about it', onclick: () => setMuted(i, !i.muted) }, i.muted ? 'Unmute' : 'Mute') : null));
  const events = [...(S.events || [])].reverse();
  $('#issview .wrap').replaceChildren(...[
    h('div', { class: 'set-h' }, h('h2', {}, real.length ? `${real.length} ${real.length === 1 ? 'thing needs' : 'things need'} attention` : 'Nothing needs attention')),
    real.length ? real.map(card) : h('div', { class: 'card empty' }, S.demo ? 'This is the demo network.' : 'Every device is online and every source is answering.'),
    info.length ? [h('div', { class: 'set-h', style: 'margin-top:22px' }, h('h2', {}, 'Worth knowing')), info.map(card)] : null,
    quiet.length ? [h('div', { class: 'set-h', style: 'margin-top:22px' }, h('h2', {}, 'Muted')), quiet.map(card)] : null,
    h('div', { class: 'set-h', style: 'margin-top:22px' }, h('h2', {}, 'Recent changes'), h('span', { class: 'grow' }),
      events.length ? h('button', { class: 'ghost', onclick: async () => {
        if (!confirm('Clear the list of recent changes?')) return;
        try { await api('POST', 'api/events/clear'); S.events = []; render(); }
        catch (e) { alert(/sign in/i.test(e.message) ? 'Sign in under Settings first, then clear it here.' : e.message); }
      } }, 'Clear') : null),
    h('div', { class: 'card' }, events.length
      ? events.map((e) => h('div', { class: 'event' }, dot(['offline', 'source_down', 'workload_down', 'fix_failed', 'trouble'].includes(e.kind) ? 'bad' : 'ok'),
        h('span', { class: 'when' }, fmtWhen(e.t)), /^fix|^trouble$/.test(e.kind) ? h('span', {}, e.detail) : e.kind === 'wan_ip' ? h('span', {}, h('b', {}, e.name), ` public address changed: ${e.detail}`)
          : /^workload_/.test(e.kind) ? h('span', {}, h('b', {}, e.detail), ` ${e.kind === 'workload_down' ? 'stopped' : 'running again'} on ${e.name}`)
          : h('span', {}, h('b', {}, e.name || e.ip || e.id), ' ' + (EVENT[e.kind] || e.kind) + (e.ip && e.name ? ` (${e.ip})` : ''))))
      : h('div', { class: 'sm' }, 'Nothing has changed since Burrow started keeping track.'))].flat(3).filter(Boolean));
}

// ---------- summary ----------
// One line per machine, from what the sources already report: the fullest of its three bars decides the order.
const HOT = 85;   // °C: about where a small computer starts slowing itself down
function machineStats(n) {
  const pf = n.meta && n.meta.pf;
  if (pf) return { cpu: pf.cpu, mem: pf.mem, disk: pf.disk, type: 'pfSense', up: n.meta.uptime_text };
  const ps = n.platforms.filter((p) => p.stats);
  if (!ps.length) return null;
  const own = ps.find((p) => p.platform !== 'docker') || ps[0], st = own.stats;   // Docker only knows what its containers use
  const ws = workloads(n);
  // A virtual machine has no sensor of its own: it is as hot as the host it runs on.
  const host = n.hosted_on && S.nodes.find((x) => x.id === n.hosted_on.node_id);
  const hostTemp = host && (host.platforms.find((p) => p.stats && p.stats.temp != null) || {}).stats;
  const tempOwn = (ps.find((p) => p.stats.temp != null) || {}).stats;
  return {
    temp: tempOwn ? `${tempOwn.temp} °C` : hostTemp ? `${hostTemp.temp} °C on ${host.name}` : null, hot: (tempOwn || hostTemp || {}).temp >= HOT,
    cpu: st.cpu, mem: memPct(st), memText: memLabel(st), byContainers: own.platform === 'docker',
    disk: pct(st.disk_used, st.disk_max), diskText: st.disk_max ? `${fmtBytes(st.disk_used || 0)} / ${fmtBytes(st.disk_max)}` : undefined,
    type: ps.map((p) => PLATFORM[p.platform] || p.platform).join(', '), up: fmtUptime(st.uptime),
    off: ps.every((p) => p.stats.online === false),
    guests: ws.length ? `${ws.filter((w) => w.status === 'running').length} of ${ws.length} running` : null,
  };
}
// The order you dragged the machines into, kept in this browser; machines not in it follow, fullest first.
let sumOrder = (() => { try { return JSON.parse(store('sumorder') || '[]'); } catch (e) { return []; } })();
let sumDrag = null;   // the row being dragged
function startSumDrag(e, row) {
  if (sumDrag || (e.button != null && e.button > 0)) return;
  e.preventDefault();
  sumDrag = row; row.classList.add('dragging'); document.body.classList.add('sumdragging');
  // Listens on the whole page: moving the row in the list would drop a capture held by its handle.
  const move = (ev) => {
    const over = [...row.parentNode.querySelectorAll('.sumrow[data-id]')].find((r) => { const b = r.getBoundingClientRect(); return r !== row && ev.clientY >= b.top && ev.clientY <= b.bottom; });
    if (!over) return;
    const b = over.getBoundingClientRect();
    over.parentNode.insertBefore(row, ev.clientY > b.top + b.height / 2 ? over.nextSibling : over);
  };
  const end = () => {
    document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', end); document.removeEventListener('pointercancel', end);
    document.body.classList.remove('sumdragging');
    sumOrder = [...row.parentNode.querySelectorAll('.sumrow[data-id]')].map((r) => r.dataset.id);
    store('sumorder', JSON.stringify(sumOrder));
    sumDrag = null; render();
  };
  document.addEventListener('pointermove', move); document.addEventListener('pointerup', end); document.addEventListener('pointercancel', end);
}
function renderSummary() {
  if (sumDrag) return;   // never redraws under a row being dragged
  const real = live(), worst = real.some((i) => i.sev === 'bad') ? 'bad' : real.length ? 'warn' : '';
  const devices = S.nodes.filter((n) => n.kind !== 'group'), all = S.nodes.flatMap(workloads);
  const running = (t) => { const ws = all.filter((w) => w.type === t); return ws.length ? `${ws.filter((w) => w.status === 'running').length} of ${ws.length}` : null; };
  const guests = [[running('vm'), 'VMs'], [running('lxc'), 'LXC'], [running('container'), 'containers']].filter(([v]) => v).map(([v, l]) => `${v} ${l} running`);
  const hi = (v) => (v == null || isNaN(v) ? -1 : v);
  const machines = devices.map((n) => [n, machineStats(n)]).filter(([, m]) => m)
    .sort((a, b) => Math.max(hi(b[1].cpu), hi(b[1].mem), hi(b[1].disk)) - Math.max(hi(a[1].cpu), hi(a[1].mem), hi(a[1].disk)) || a[0].name.localeCompare(b[0].name));
  const at = (n) => { const i = sumOrder.indexOf(n.id); return i < 0 ? Infinity : i; };
  if (sumOrder.length) machines.sort((a, b) => { const x = at(a[0]), y = at(b[0]); return x === y ? 0 : x - y; });
  const mine = machines.some(([n]) => sumOrder.includes(n.id));
  const cell = (v, text, label) => { const b = bar(v, text); b.dataset.l = label; return b; };
  const who = (cls, name, sub, go) => h('div', { class: 'who' }, dot(cls),
    h('div', {}, h('div', { class: 'nm' }, go ? h('button', { class: 'lnk', style: 'font-weight:600;color:inherit', title: 'Show on map', onclick: go }, name) : name), h('div', { class: 'sm', title: sub }, sub)));
  const heavy = S.nodes.flatMap((n) => n.platforms.flatMap((p) => p.workloads.filter((w) => w.status === 'running' && w.mem_used).map((w) => [w, p, n])))
    .sort((a, b) => b[0].mem_used - a[0].mem_used).slice(0, 5);
  const day = (S.events || []).filter((e) => e.t > Date.now() / 1000 - 86400), n = (re) => day.filter((e) => re.test(e.kind)).length;
  const said = [[n(/^offline$/), 'device went offline', 'devices went offline'], [n(/^workload_down$/), 'guest or container stopped', 'guests or containers stopped'],
    [n(/^trouble$/), 'container kept failing', 'containers kept failing'], [n(/^source_down$/), 'source stopped answering', 'sources stopped answering'],
    [n(/^fix(?!_failed)/), 'fixed by Burrow', 'fixed by Burrow'], [n(/^fix_failed$/), 'fix did not work', 'fixes did not work'], [n(/^new$/), 'new device', 'new devices']]
    .filter(([c]) => c).map(([c, one, many]) => `${c} ${c === 1 ? one : many}`);
  if (!S.generated) return $('#sumview .wrap').replaceChildren(h('div', { class: 'card empty' }, 'Loading…'));
  $('#sumview .wrap').replaceChildren(...[
    h('div', { class: 'card sumhead ' + worst },
      h('div', { class: 'grow' }, h('h2', {}, real.length ? `${real.length} ${real.length === 1 ? 'thing needs' : 'things need'} attention` : 'Everything looks fine'),
        h('div', { class: 'sm' }, [`${devices.filter((d) => d.online !== false).length} of ${devices.length} devices online`, ...guests].join(' · '))),
      real.length ? h('button', { class: 'ghost', onclick: () => setView('issues') }, 'See what') : null),
    real.slice(0, 3).map((i) => h('div', { class: 'card issue ' + i.sev }, dot(i.sev), h('div', { class: 'grow' }, h('div', { class: 'nm' }, i.title), h('div', { class: 'sm' }, i.detail)))),
    real.length > 3 ? h('div', { class: 'sm', style: 'margin:0 0 10px 4px' }, `and ${real.length - 3} more under Issues`) : null,
    h('div', { class: 'set-h', style: 'margin-top:22px' }, h('h2', {}, 'Machines')),
    machines.length ? h('div', { class: 'card' },
      h('div', { class: 'sumrow head' }, h('span', {}, mine ? ['Your order · ', h('button', { class: 'lnk', title: 'Back to fullest first', onclick: () => { sumOrder = []; store('sumorder', '[]'); render(); } }, 'Reset')] : 'Fullest first · drag ⠿ to reorder'), h('span', {}, 'CPU'), h('span', {}, 'Memory'), h('span', {}, 'Disk')),
      machines.map(([node, m]) => { const row = h('div', { class: 'sumrow' },
        h('span', { class: 'sumgrip', title: 'Drag to reorder', onpointerdown: (e) => startSumDrag(e, row) }, '⠿'),
        who(m.off || node.online === false ? 'bad' : issueBy.get(node.id) || 'ok', node.name, [m.type, m.guests, m.up ? 'up ' + m.up : null, m.temp].filter(Boolean).join(' · '), () => select(node.id, true)),
        cell(m.cpu, undefined, 'CPU'), cell(m.mem, m.memText, m.byContainers ? 'Containers' : 'Mem'), cell(m.disk, m.diskText, 'Disk')); row.dataset.id = node.id; return row; }),
      machines.some(([, m]) => m.byContainers) ? h('div', { class: 'sm', style: 'margin-top:10px;white-space:normal' }, 'For a Docker host, memory is what its containers use, and Docker does not report how full the disk is.') : null)
      : h('div', { class: 'card empty' }, 'Add a Proxmox, Portainer, Synology or pfSense source in Settings to see how busy each machine is.'),
    heavy.length ? [h('div', { class: 'set-h', style: 'margin-top:22px' }, h('h2', {}, 'Using the most memory')),
      h('div', { class: 'card' }, heavy.map(([w, p]) => h('div', { class: 'sumrow top' },
        who(w.trouble ? 'warn' : 'ok', w.name, `${TYPE[w.type] || w.type} on ${p.name}`, w.node_id && byId.has(w.node_id) ? () => select(w.node_id, true) : null),
        cell(w.cpu, undefined, 'CPU'), h('div', { class: 'bar none', style: 'color:var(--text)' }, fmtBytes(w.mem_used)))))] : null,
    h('div', { class: 'set-h', style: 'margin-top:22px' }, h('h2', {}, 'Last 24 hours')),
    h('div', { class: 'card' }, h('div', {}, said.length ? said.join(' · ') : 'Quiet: nothing went offline or stopped.'),
      said.length ? h('button', { class: 'lnk', style: 'margin-top:6px', onclick: () => setView('issues') }, 'See each change →') : null),
  ].flat(3).filter(Boolean));
}

// ---------- header ----------
let summaryWas = '';
function renderHeader() {
  const all = S.nodes.flatMap(workloads);
  const count = (t) => { const ws = all.filter((w) => w.type === t); return ws.length ? `${ws.filter((w) => w.status === 'running').length}/${ws.length}` : null; };
  const real = live(), warn = real.length, worst = real.some((i) => i.sev === 'bad') ? 'bad' : 'warn';
  const item = (label, v, cls) => (v == null ? null : h('span', { class: cls || '' }, h('b', {}, String(v)), ' ' + label));
  const parts = [['devices', S.nodes.filter((n) => n.kind !== 'group').length], ['VMs', count('vm')], ['LXC', count('lxc')], ['containers', count('container')]];
  const sig = JSON.stringify([parts, warn, worst]);
  if (sig !== summaryWas) {   // only when it changes, so the button is not swapped out mid-click
    summaryWas = sig;
    $('#summary').replaceChildren(...[...parts.map(([label, v]) => item(label, v)),
      warn ? h('button', { id: 'attnbtn', class: 'warn ' + worst, title: 'Show what needs attention', onclick: () => setView('issues') },
        h('b', {}, String(warn)), warn === 1 ? ' needs attention' : ' need attention') : null].filter(Boolean));
    const badge = $('#issbadge');
    badge.textContent = warn || ''; badge.hidden = !warn; badge.className = 'badge ' + worst;
  }
  const age = Math.max(0, Math.round(Date.now() / 1000 - S.generated));
  $('#sources').replaceChildren(...S.sources.map((s) => h('span', { class: 'src', title: s.ok ? `${s.type} · ${s.ms} ms` : s.error, style: s.ok === false ? 'color:var(--red)' : '' },
    dot(s.ok ? 'ok' : s.ok === null ? '' : 'bad'), s.name + (s.stale ? ' (stale)' : ''))), h('span', {}, S.generated ? `· ${age}s ago` : ''));
  $('#demo').hidden = !S.demo;
}

function render() {
  refreshIssues();
  renderHeader();
  if (ui.view === 'map') { renderMap(); renderPanel(); }
  else if (ui.view === 'workloads') renderWorkloads();
  else if (ui.view === 'devices') renderDevices();
  else if (ui.view === 'issues') renderIssues();
  else if (ui.view === 'summary') renderSummary();
  else if (st.mode === 'list' && st.auth && st.auth.authed && st.data && !typing()) renderSettings();   // keeps the status dots live; never redraws an open form
}
function setView(v) {
  ui.view = v;
  $('#mapview').hidden = v !== 'map'; $('#wlview').hidden = v !== 'workloads'; $('#devview').hidden = v !== 'devices'; $('#issview').hidden = v !== 'issues'; $('#sumview').hidden = v !== 'summary'; $('#setview').hidden = v !== 'settings';
  if (v === 'settings') openSettings();
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  render();
}

async function refresh() {
  try {
    const r = await fetch('api/state');
    if (r.status === 401) return gate(true);
    S = await r.json();
    gate(false);
    byId = new Map(S.nodes.map((n) => [n.id, n]));
    if (ui.selected && !byId.has(ui.selected)) ui.selected = null;
    render();
  } catch (e) {
    $('#sources').replaceChildren(h('span', { class: 'src' }, dot('bad'), 'burrow server unreachable'));
  }
}

// ---------- settings ----------
const typing = () => { const a = document.activeElement; return !!(a && a.closest && a.closest('#setview') && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)); };   // do not redraw under someone's cursor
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
// The sign-in screen that covers everything when the site is set to ask for the password.
function gate(show) {
  const g = $('#gate');
  if (!show) { if (!g.hidden) { g.hidden = true; g.replaceChildren(); } return; }
  if (!g.hidden) return;               // already showing: leave what is being typed alone
  const pw = h('input', { type: 'password', autocomplete: 'current-password', placeholder: 'Password' });
  const msg = h('div', { class: 'result bad', hidden: true });
  g.replaceChildren(h('form', { class: 'card narrow', onsubmit: async (e) => {
    e.preventDefault();
    try { await api('POST', 'api/auth/login', { password: pw.value }); await refresh(); if (ui.view === 'settings') openSettings(); }
    catch (err) { msg.textContent = err.message; msg.hidden = false; pw.select(); }
  } }, h('h2', {}, 'Burrow'), h('p', { class: 'sm' }, 'Enter the password to see the network.'), pw, msg, h('button', { class: 'primary' }, 'Sign in')));
  g.hidden = false;
  setTimeout(() => pw.focus());
}
async function openSettings() {
  st.mode = 'list'; st.error = null;
  try {
    st.auth = await api('GET', 'api/auth');
    if (st.auth.authed) { st.data = await api('GET', 'api/sources'); api('GET', 'api/version').then((v) => { st.version = v; if (ui.view === 'settings' && st.mode === 'list' && !typing()) renderSettings(); }).catch(() => {}); }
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
      ? 'Burrow shows your whole network and holds the logins for your gear, so it sits behind a password. You can open the map up again in Settings. At least 8 characters.'
      : 'Enter the admin password to change settings.'),
    pw, again, msg, h('button', { class: 'primary' }, first ? 'Set password' : 'Sign in'));
  setTimeout(() => pw.focus());
  return form;
}
// A source that stopped answering, whose device the map now sees somewhere else.
function movedText(m) { return m.by === 'mac' ? `This device is now at ${m.ip}.` : `A device named "${m.name}" is at ${m.ip}.`; }
async function useNewAddress(src, m, btn) {
  btn.disabled = true; btn.textContent = `Trying ${m.ip}…`;
  try { await api('POST', `api/sources/${src.id}/move`); } catch (e) { alert(e.message); }
  await openSettings(); refresh();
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
        h('div', { class: 'sm' + (live.ok === false ? ' err' : '') }, status),
        live.moved ? h('div', { class: 'sm moved' }, movedText(live.moved) + ' ',
          h('button', { class: 'primary', title: 'Burrow tries the saved login at the new address and switches only if it answers', onclick: (e) => useNewAddress(src, live.moved, e.target) }, `Use ${live.moved.ip}`)) : null),
      h('button', { class: 'ghost', onclick: () => editSource(src) }, 'Edit'),
      h('button', { class: 'ghost', onclick: async () => {
        if (!confirm(`Remove "${src.name || src.type}" from Burrow?`)) return;
        try { await api('DELETE', 'api/sources/' + src.id); } catch (e) { alert(e.message); }
        await openSettings(); refresh();
      } }, 'Remove'));
  });
  const storage = st.data.storage || { ok: true };
  return h('div', {},
    storage.ok ? null : h('div', { class: 'card alert' }, h('h2', {}, 'These settings will not survive an update'), h('p', {}, storage.why), h('p', { class: 'sm' }, 'Download a backup below before you update the stack.')),
    h('div', { class: 'set-h' }, h('h2', {}, 'Sources'), h('span', { class: 'grow' }),
      h('button', { class: 'primary', onclick: () => { st.mode = 'pick'; renderSettings(); } }, 'Add source'),
      h('button', { class: 'ghost', onclick: async () => { await api('POST', 'api/auth/logout').catch(() => {}); await openSettings(); refresh(); } }, 'Sign out')),
    cards.length ? cards : h('div', { class: 'card empty' }, 'No sources yet, so the map is showing demo data. Add UniFi first: it draws the map. Then add the hosts you want to click into.'),
    cards.length ? finder() : null,
    watchCard(), notifyCard(), limitsCard(), webCard(), accessCard(), backupCard(), versionCard());
}
// ---------- auto-fix ----------
// What Burrow can bring back by itself: Proxmox guests and Docker containers, each through the source that reports it.
const watchable = () => S.nodes.flatMap((n) => n.platforms.filter((p) => p.source && ['proxmox', 'docker'].includes(p.platform))
  .flatMap((p) => p.workloads.map((w) => ({ id: `${p.source}|${p.name}|${w.name}`, source: p.source, host: p.name, name: w.name, w }))));
const mins = (s) => { const m = Math.max(1, Math.ceil(s / 60)); return `${m} minute${m === 1 ? '' : 's'}`; };
// One watched thing in words: [dot colour, sentence].
function watchLine(r, paused) {
  const what = r.why === 'stopped' ? 'has stopped' : 'is not answering', fix = r.why === 'stopped' ? 'start' : 'restart';
  const off = r.on === false;
  switch (r.state) {
    case 'ok': return [off ? '' : 'ok', (r.url ? 'Running and answering' : 'Running') + (off ? ' · switched off, so Burrow would not fix it' : paused ? ' · auto-fix is paused' : '')];
    case 'failing': return ['warn', `It ${what}. ` + (off || paused ? `Auto-fix is ${off ? 'switched off for it' : 'paused'}, so Burrow will leave it.` : `Burrow will ${fix} it in ${mins(r.due - Date.now() / 1000)} if it stays that way.`)];
    case 'held': return ['warn', `It ${what}. Burrow would have ${fix}ed it by now, but auto-fix is ${off ? 'switched off for it' : 'paused'}.`];
    case 'fixing': return ['warn', `Burrow is ${r.last && r.last.what === 'start' ? 'starting' : 'restarting'} it now.`];
    case 'waiting': return ['warn', `Burrow ${r.last.what}ed it ${fmtAgo(r.last.t)} ago and is waiting for it to come back.`];
    case 'gave_up': return ['bad', r.gave_up || 'Burrow could not bring it back.'];
    case 'missing': return ['warn', 'It is no longer on its host. It may have been removed or renamed.'];
    case 'blind': return ['', 'Burrow cannot see it right now because its source is not answering, so it will not touch it.'];
    default: return ['', 'It is paused or already restarting, so Burrow is leaving it alone.'];
  }
}
function watchCard() {
  const W = S.watch || { rules: [] }, rules = W.rules || [], can = watchable();
  if (!can.length && !rules.length) return null;      // nothing here that Burrow could start or restart
  if (!st.wf) st.wf = { id: '', url: '', after: 5 };
  const f = st.wf, picked = can.find((c) => c.id === f.id), at = picked && byId.get(picked.w.node_id);
  const say = (ok, message) => { st.watchMsg = { ok, message }; renderSettings(); };
  const change = async (r, what) => { try { await api('POST', 'api/watch/change', { id: r.id, what }); st.watchMsg = null; await refresh(); } catch (e) { alert(e.message); } renderSettings(); };
  const row = (r) => {
    const [was, line] = watchLine(r, W.paused), cls = r.cannot && was === 'ok' ? 'warn' : was;
    return h('div', { class: 'src-card watch-row' }, dot(cls),
      h('div', { class: 'grow' }, h('div', { class: 'nm' }, r.name, h('span', { class: 'chip' }, r.host)),
        h('div', { class: 'sm' }, `Started again if it stays stopped for ${mins(r.after * 60)}` + (r.url ? `, restarted if ${r.url} stops answering for that long` : '')),
        h('div', { class: 'sm' + (cls === 'bad' ? ' err' : '') }, line),
        r.cannot ? h('div', { class: 'sm err' }, 'Burrow could not fix it yet. ' + r.cannot)
          : st.watchOk === r.id ? h('div', { class: 'sm', style: 'color:var(--green)' }, 'Checked just now: Burrow is allowed to start and stop it.') : null),
      r.cannot || r.platform === 'proxmox' ? h('button', { class: 'ghost', title: 'Ask whether Burrow\'s login may start and stop it. Changes nothing.', onclick: async () => {
        try { const a = await api('POST', 'api/watch/change', { id: r.id, what: 'check' }); st.watchOk = a.cannot ? null : r.id; await refresh(); } catch (e) { alert(e.message); }
        renderSettings();
      } }, 'Test permission') : null,
      r.state === 'gave_up' ? h('button', { class: 'ghost', onclick: () => change(r, 'retry') }, 'Try again') : null,
      h('button', { class: 'ghost', onclick: () => { st.wf = { id: r.id, url: r.url, after: r.after }; st.watchMsg = null; renderSettings(); } }, 'Edit'),
      h('button', { class: 'ghost', onclick: () => change(r, r.on === false ? 'on' : 'off') }, r.on === false ? 'Switch on' : 'Switch off'),
      h('button', { class: 'ghost', onclick: () => { if (confirm(`Stop watching ${r.name}?`)) change(r, 'remove'); } }, 'Remove'));
  };
  const hosts = [...new Set(can.map((c) => c.host))];
  const pick = h('select', { onchange: (e) => { f.id = e.target.value; renderSettings(); } }, h('option', { value: '' }, 'Choose a guest or container…'),
    hosts.map((host) => h('optgroup', { label: host }, can.filter((c) => c.host === host).sort((a, b) => a.name.localeCompare(b.name))
      .map((c) => h('option', { value: c.id, selected: c.id === f.id ? '' : null }, c.name + (c.w.status === 'running' ? '' : ` (${c.w.status})`))))));
  return h('div', { class: 'card' }, h('h2', {}, 'Auto-fix'),
    h('p', { class: 'sm' }, 'Burrow can bring a Proxmox guest or a Docker container back by itself. It starts one that has stopped, and restarts one that is running but whose web page has stopped answering. It tries once, writes what it did under Recent changes and to the webhook, and if that did not help it says so and leaves it alone.'),
    rules.map(row),
    rules.length ? h('label', { style: 'display:flex;gap:8px;align-items:center;cursor:pointer;margin-top:12px' }, h('input', { type: 'checkbox', checked: W.paused ? '' : null, onchange: async (e) => {
      try { await api('PUT', 'api/settings', { watch_paused: e.target.checked }); await refresh(); } catch (err) { alert(err.message); }
      renderSettings();
    } }), h('span', {}, 'Pause all auto-fixing', h('span', { class: 'sm' }, ' · for when you are working on the hosts yourself'))) : null,
    h('label', { class: 'field' }, h('span', {}, rules.some((r) => r.id === f.id) ? 'Change how this is watched' : 'Watch another one'), pick),
    picked ? [
      h('label', { class: 'field' }, h('span', {}, 'Address to check (optional)'),
        h('input', { type: 'text', spellcheck: 'false', value: f.url, placeholder: `http://${(at && at.ip) || '192.168.1.50'}:8123`, oninput: (e) => { f.url = e.target.value; } }),
        h('small', {}, `A web page ${picked.name} serves itself. If it stops answering while ${picked.name} is running, Burrow restarts it: a clean shutdown first, switched off only if it will not go. Leave this empty to only start it again when it stops.`)),
      h('label', { class: 'field' }, h('span', {}, 'Minutes it must stay broken before Burrow steps in'),
        h('input', { type: 'number', min: '1', max: '120', step: '1', style: 'max-width:120px', value: f.after, oninput: (e) => { f.after = e.target.value; } }),
        h('small', {}, 'Long enough for it to boot. Something you shut down on purpose is started again after this long too, so switch its rule off first.'))] : null,
    st.watchMsg ? h('div', { class: 'result ' + (st.watchMsg.ok ? 'good' : 'bad') }, st.watchMsg.message) : null,
    picked ? h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: async () => {
      try {
        const r = await api('POST', 'api/watch', { source: picked.source, host: picked.host, name: picked.name, url: f.url, after: f.after });
        st.wf = null; await refresh();
        say(!r.notes.length, r.notes.length ? `Burrow is watching ${picked.name}, but it will not be able to fix it yet. ` + r.notes.join(' ') : `Burrow is now watching ${picked.name}.`);
      } catch (e) { say(false, e.message); }
    } }, 'Save'), h('button', { class: 'ghost', onclick: () => { st.wf = null; st.watchMsg = null; renderSettings(); } }, 'Cancel')) : null);
}
function accessCard() {
  const on = st.data.private !== false;
  return h('div', { class: 'card' }, h('h2', {}, 'Who can see Burrow'),
    h('label', { style: 'display:flex;gap:8px;align-items:flex-start;cursor:pointer' }, h('input', { type: 'checkbox', checked: on ? '' : null, onchange: async (e) => {
      try { await api('PUT', 'api/settings', { private: e.target.checked }); st.data.private = e.target.checked; }
      catch (err) { alert(err.message); }
      renderSettings();
    } }), h('span', {}, 'Ask for the password before showing anything', h('div', { class: 'sm' }, on
      ? 'Nobody sees the map, devices or issues without signing in. A browser stays signed in for 30 days.'
      : 'Anyone who can reach this address sees the map, devices and issues. Only Settings ask for the password.'))),
    h('label', { class: 'field', style: 'margin-top:14px' }, h('span', {}, `View-only password${st.data.viewer ? ' (one is set)' : ' (optional)'}`),
      h('input', { type: 'password', autocomplete: 'new-password', placeholder: st.data.viewer ? 'Type a new one to replace it' : 'For a wall display or family: sees everything, changes nothing', value: st.viewpw || '', oninput: (e) => { st.viewpw = e.target.value; } })),
    st.viewMsg ? h('div', { class: 'result ' + (st.viewMsg.ok ? 'good' : 'bad') }, st.viewMsg.message) : null,
    h('div', { class: 'actions' },
      h('button', { class: 'primary', onclick: () => saveViewer(st.viewpw || '') }, 'Save view-only password'),
      st.data.viewer ? h('button', { class: 'ghost', onclick: () => saveViewer('', true) }, 'Remove it') : null));
}
async function saveViewer(password, remove) {
  if (!password && !remove) { st.viewMsg = { ok: false, message: 'Type a password first.' }; return renderSettings(); }
  try {
    await api('PUT', 'api/settings', { viewer_password: password });
    st.data.viewer = !!password; st.viewpw = '';
    st.viewMsg = { ok: true, message: password ? 'Saved. Anyone signing in with it can look but not change anything.' : 'Removed. Anyone signed in with it has been signed out.' };
  } catch (e) { st.viewMsg = { ok: false, message: e.message }; }
  renderSettings();
}
function versionCard() {
  const v = st.version;
  if (!v || !v.running) return null;
  const when = (iso) => (iso ? fmtWhen(Date.parse(iso) / 1000) : '');
  return h('div', { class: 'card' }, h('h2', {}, 'Version'),
    h('p', { class: 'sm' }, `Running build ${v.running}${v.built ? `, made ${when(v.built)}` : ''}.`),
    v.newer == null ? h('p', { class: 'sm' }, 'Could not ask GitHub whether there is a newer one.')
      : v.newer ? h('div', { class: 'result bad' }, `A newer build is on GitHub: “${v.latest_what}” (${when(v.latest_when)}). In Portainer, update the stack with “Re-pull image and redeploy” switched on. A build takes a few minutes to appear after a change.`)
        : h('div', { class: 'result good' }, 'This is the newest build.'));
}
function webCard() {
  const on = st.data.webcheck !== false;
  return h('div', { class: 'card' }, h('h2', {}, 'Device web pages'),
    h('label', { style: 'display:flex;gap:8px;align-items:flex-start;cursor:pointer' }, h('input', { type: 'checkbox', checked: on ? '' : null, onchange: async (e) => {
      try { await api('PUT', 'api/settings', { webcheck: e.target.checked }); st.data.webcheck = e.target.checked; } catch (err) { alert(err.message); }
      renderSettings();
    } }), h('span', {}, 'Look for devices that have their own web page', h('div', { class: 'sm' },
      'Burrow asks each online device for its front page a few times a day and links to it from the map and the Devices list. It recognises Shelly, Tasmota, ESPHome, WLED and a few others by name.'))));
}
function limitsCard() {
  if (!st.lim) st.lim = { ...(st.data.limits || { cpu: 90, mem: 92, disk: 90 }) };
  const box = (k, label) => h('label', { class: 'field', style: 'flex:1' }, h('span', {}, label),
    h('input', { type: 'number', min: '1', max: '100', value: st.lim[k], oninput: (e) => { st.lim[k] = e.target.value; } }));
  return h('div', { class: 'card' }, h('h2', {}, 'Warning limits'),
    h('p', { class: 'sm' }, 'A host or the router shows under Issues as running hot when it reaches one of these, in percent.'),
    h('div', { style: 'display:flex;gap:12px' }, box('cpu', 'CPU'), box('mem', 'Memory'), box('disk', 'Disk')),
    st.limMsg ? h('div', { class: 'result ' + (st.limMsg.ok ? 'good' : 'bad') }, st.limMsg.message) : null,
    h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: async () => {
      try { await api('PUT', 'api/settings', { limits: st.lim }); st.data.limits = { ...st.lim }; st.limMsg = { ok: true, message: 'Saved.' }; refresh(); }
      catch (e) { st.limMsg = { ok: false, message: e.message }; }
      renderSettings();
    } }, 'Save')));
}
function notifyCard() {
  if (st.hook == null) { st.hook = st.data.webhook || ''; st.hook2 = st.data.webhook2 || ''; st.wait = st.data.notify_after ?? 2; }
  const say = (ok, message) => { st.hookMsg = { ok, message }; renderSettings(); };
  const input = h('input', { type: 'text', value: st.hook, placeholder: 'http://homeassistant.local:8123/api/webhook/burrow', spellcheck: 'false', oninput: (e) => { st.hook = e.target.value; } });
  return h('div', { class: 'card' }, h('h2', {}, 'Notifications'),
    h('p', { class: 'sm' }, 'Burrow can tell another system when a device goes offline or comes back, a source stops answering, or something new joins the network. It sends a small JSON message with "title" and "message" to this address. In Home Assistant, make an automation with a Webhook trigger and paste its address here.'),
    h('label', { class: 'field' }, h('span', {}, 'Webhook address (optional)'), input),
    h('label', { class: 'field' }, h('span', {}, 'Second address, for when the first does not answer (optional)'),
      h('input', { type: 'text', value: st.hook2, placeholder: 'https://ntfy.sh/a-long-name-only-you-know', spellcheck: 'false', oninput: (e) => { st.hook2 = e.target.value; } }),
      h('span', { class: 'sm' }, 'If Home Assistant is the thing that is down, a message sent to it goes nowhere. Give an address outside your network here, such as an ntfy topic, and Burrow sends the message there as plain text whenever the first address cannot be reached. With no first address, every message goes here.')),
    h('label', { class: 'field' }, h('span', {}, 'Minutes something must stay down before a message is sent'),
      h('input', { type: 'number', min: '0', max: '120', step: '1', style: 'max-width:120px', value: st.wait, oninput: (e) => { st.wait = e.target.value; } }),
      h('span', { class: 'sm' }, 'If it is back within that time, nothing is sent. 0 sends at once.')),
    st.data.notify_error ? h('div', { class: 'result bad' }, 'The last message could not be sent: ' + st.data.notify_error) : null,
    st.hookMsg ? h('div', { class: 'result ' + (st.hookMsg.ok ? 'good' : 'bad') }, st.hookMsg.message) : null,
    h('div', { class: 'actions' },
      h('button', { class: 'ghost', onclick: async () => { try { const r = await api('POST', 'api/settings/test-webhook', { webhook: st.hook }); say(r.ok, r.message); } catch (e) { say(false, e.message); } } }, 'Send a test'),
      h('button', { class: 'ghost', onclick: async () => { try { const r = await api('POST', 'api/settings/test-webhook', { webhook2: st.hook2, second: true }); say(r.ok, r.message); } catch (e) { say(false, e.message); } } }, 'Test the second'),
      h('button', { class: 'primary', onclick: async () => { try { await api('PUT', 'api/settings', { webhook: st.hook, webhook2: st.hook2, notify_after: st.wait }); st.data.webhook = st.hook; st.data.webhook2 = st.hook2; st.data.notify_after = st.wait; say(true, st.hook || st.hook2 ? 'Saved.' : 'Saved. Notifications are off.'); } catch (e) { say(false, e.message); } } }, 'Save')));
}
function backupCard() {
  const pick = h('input', { type: 'file', accept: '.json,application/json', hidden: '', onchange: async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (!confirm(`Replace the current sources with the ${(data.sources || []).length} in this backup?`)) return;
      await api('POST', 'api/restore', data);
      st.hook = null; st.lim = null; await openSettings(); refresh();
    } catch (err) { alert('Could not restore: ' + err.message); }
  } });
  return h('div', { class: 'card' }, h('h2', {}, 'Backup'),
    h('p', { class: 'sm' }, 'The backup file holds every source and its saved login in readable form. Keep it somewhere private.'),
    h('div', { class: 'actions' }, h('a', { class: 'ghost btn', href: 'api/backup', download: '' }, 'Download backup'),
      h('button', { class: 'ghost', onclick: () => pick.click() }, 'Restore from a backup…'), pick,
      h('button', { class: 'ghost', title: 'Keep a copy of the settings as they are now, here on the server', onclick: async () => {
        try { const r = await api('POST', 'api/backups/now'); st.data.backups = r.backups; renderSettings(); } catch (e) { alert(e.message); }
      } }, 'Keep a copy now')),
    ...((st.data.backups || []).length ? [h('p', { class: 'sm', style: 'margin-top:14px' }, 'Burrow also keeps the settings as they were before each change (the last ten, at most one every ten minutes). A copy you make yourself stays until you delete it. Going back to one leaves the passwords as they are now. A downloaded copy holds the saved logins, like the backup file.'),
      ...st.data.backups.map((b) => h('div', { class: 'event' }, h('span', { class: 'when', style: 'width:150px' }, fmtWhen(b.t)), h('span', { style: 'flex:1' }, b.own ? `your own copy, ${fmtAgo(b.t)} ago` : `as it was ${fmtAgo(b.t)} ago`),
        h('button', { class: 'lnk', onclick: async () => {
          if (!confirm(`Go back to the settings from ${fmtWhen(b.t)}?`)) return;
          try { await api('POST', 'api/backups/restore', { name: b.name }); st.hook = null; st.lim = null; await openSettings(); refresh(); } catch (e) { alert(e.message); }
        } }, 'Go back to this'),
        h('a', { class: 'lnk', href: 'api/backups/download?name=' + encodeURIComponent(b.name), download: b.name }, 'Download'),
        h('button', { class: 'lnk', onclick: async () => {
          if (!confirm(`Delete the copy from ${fmtWhen(b.t)}? This cannot be undone.`)) return;
          try { const r = await api('POST', 'api/backups/delete', { name: b.name }); st.data.backups = r.backups; renderSettings(); } catch (e) { alert(e.message); }
        } }, 'Delete')))].flat() : []));
}
// Suggestions for sources: the server goes through the networks in the background and this draws how far it is.
let scanTimer = null;
async function pollScan() {
  clearTimeout(scanTimer);
  try { st.scan = await api('GET', 'api/discover'); } catch (e) { st.scan = { error: e.message }; }
  if (st.mode === 'list' && ui.view === 'settings' && !typing()) renderSettings();   // never redraws an open form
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
      sc.running ? h('button', { class: 'ghost', onclick: async () => { await api('POST', 'api/discover/cancel').catch(() => {}); pollScan(); } }, 'Stop')
        : h('button', { class: 'ghost', onclick: findServices }, res || sc.error ? 'Look again' : 'Find services')),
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
if (document.querySelector(`#tabs button[data-view="${location.hash.slice(1)}"]`)) setView(location.hash.slice(1));   // a bookmark such as /#summary opens on that tab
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
$('#devreset').addEventListener('click', () => { devOrder = []; devPrefs.hidden = []; devPrefs.w = {}; store('devcols', '[]'); saveDevPrefs(); renderDevices(); });
$('#devcolbtn').addEventListener('click', () => toggleDevMenu($('#devcols').hidden));
$('#devcsv').addEventListener('click', exportDevices);
$('#wlfold').addEventListener('click', () => foldAll(!wlKeys.every((k) => wlClosed.has(k))));
$('#devq').addEventListener('input', renderDevices);
$('#wlcolbtn').addEventListener('click', () => toggleWlMenu($('#wlcols').hidden));
window.addEventListener('pointerdown', (e) => { if (!$('#wlcols').hidden && !e.target.closest('#wlcolwrap')) toggleWlMenu(false); });
window.addEventListener('pointerdown', (e) => { if (!$('#devcols').hidden && !e.target.closest('#devcolwrap')) toggleDevMenu(false); });
const setTheme = (t) => { document.documentElement.dataset.theme = t; store('theme', t); };
setTheme(store('theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
$('#theme').addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));

const vp = $('#viewport');
let drag = null;
// Every finger (or the mouse) on the map: one pans, two pinch-zoom around their midpoint.
const pts = new Map();
let pinch = null;
const zoomAt = (mx, my, k) => {
  k = Math.min(2.5, Math.max(0.15, k));
  ui.tf.x = mx - ((mx - ui.tf.x) / ui.tf.k) * k; ui.tf.y = my - ((my - ui.tf.y) / ui.tf.k) * k; ui.tf.k = k;
};
const startPinch = () => {
  const [a, b] = [...pts.values()], r = vp.getBoundingClientRect();
  pinch = { d: Math.hypot(b.x - a.x, b.y - a.y) || 1, k: ui.tf.k, mx: (a.x + b.x) / 2 - r.left, my: (a.y + b.y) / 2 - r.top, tx: ui.tf.x, ty: ui.tf.y };
};
vp.addEventListener('pointerdown', (e) => {
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pts.size === 1) drag = { x: e.clientX, y: e.clientY, tx: ui.tf.x, ty: ui.tf.y, moved: false };
  else if (pts.size === 2) { startPinch(); if (drag) drag.moved = true; vp.classList.add('drag'); }   // a pinch is never a tap
});
window.addEventListener('pointermove', (e) => {
  if (pts.has(e.pointerId)) pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch && pts.size >= 2) {
    const [a, b] = [...pts.values()], r = vp.getBoundingClientRect();
    const mx = (a.x + b.x) / 2 - r.left, my = (a.y + b.y) / 2 - r.top;
    ui.tf = { k: pinch.k, x: pinch.tx + (mx - pinch.mx), y: pinch.ty + (my - pinch.my) };   // move with the fingers' midpoint...
    zoomAt(mx, my, pinch.k * Math.hypot(b.x - a.x, b.y - a.y) / pinch.d);                    // ...then scale around it
    applyTf(); return;
  }
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  drag.moved = true; vp.classList.add('drag');
  ui.tf.x = drag.tx + dx; ui.tf.y = drag.ty + dy; applyTf();
});
const liftPointer = (e) => {
  if (!pts.delete(e.pointerId)) return false;
  if (pts.size >= 2) { startPinch(); return true; }
  if (pinch) {   // one finger left after a pinch: carry on panning from where it is, without counting as a tap
    pinch = null;
    const [p] = [...pts.values()];
    if (p) drag = { x: p.x, y: p.y, tx: ui.tf.x, ty: ui.tf.y, moved: true };
    return true;
  }
  return pts.size > 0;
};
window.addEventListener('pointercancel', (e) => { liftPointer(e); if (!pts.size) { drag = null; pinch = null; vp.classList.remove('drag'); } });
window.addEventListener('pointerup', (e) => {
  if (liftPointer(e)) return;   // other fingers are still down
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
  zoomAt(mx, my, ui.tf.k * Math.exp(-e.deltaY * 0.0015));
  applyTf();
}, { passive: false });
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('#devcols').hidden) toggleDevMenu(false);
  else if (!$('#wlcols').hidden) toggleWlMenu(false);
  else if (ui.selected) select(null);
});

refresh();
setInterval(refresh, 10000);
setInterval(renderHeader, 1000);
