// Live dashboard: fetches entries from Supabase and renders the same
// stats/chart/table layout that generate.py used to bake statically.

function fmtOffset(seconds) {
  const n = Number(seconds);
  if (Number.isInteger(n)) return `${n >= 0 ? "+" : ""}${n}`;
  return `${n >= 0 ? "+" : ""}${n.toFixed(1)}`;
}

function parseDt(s) {
  return new Date(s);
}

function dailyRate(prev, cur) {
  const dtPrev = parseDt(prev.logged_at);
  const dtCur = parseDt(cur.logged_at);
  const elapsedDays = (dtCur - dtPrev) / 86400000;
  if (elapsedDays <= 0) return null;
  return (cur.offset_seconds - prev.offset_seconds) / elapsedDays;
}

// Least-squares linear regression of offset vs. elapsed time, in s/day.
// Using the whole series (not just the first/last reading) means a single
// noisy check-in (shutter-timing jitter of a few tenths of a second) barely
// moves the trend line, unlike a naive endpoint-to-endpoint rate.
function overallRate(entries) {
  if (entries.length < 2) return null;
  const t0 = parseDt(entries[0].logged_at).getTime();
  const xs = entries.map((e) => (parseDt(e.logged_at).getTime() - t0) / 86400000);
  const ys = entries.map((e) => Number(e.offset_seconds));
  const n = xs.length;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - meanX) * (ys[i] - meanY);
    den += (xs[i] - meanX) ** 2;
  }
  if (den === 0) return null;
  return num / den;
}

function splitByService(entries, serviceDate) {
  if (!serviceDate) return [entries, []];
  const dateOf = (e) => e.logged_at.slice(0, 10);
  return [
    entries.filter((e) => dateOf(e) < serviceDate),
    entries.filter((e) => dateOf(e) >= serviceDate),
  ];
}

function inSpec(rate, specMin, specMax) {
  if (rate === null) return null;
  return rate >= specMin && rate <= specMax;
}

function buildSvg(entries, specMin, specMax) {
  if (!entries.length) return "<p>No data yet.</p>";
  const width = 640, height = 220, pad = 36;
  const offsets = entries.map((e) => Number(e.offset_seconds));
  const lo = Math.min(...offsets, specMin) - 2;
  const hi = Math.max(...offsets, specMax) + 2;
  const span = hi !== lo ? hi - lo : 1;

  const xAt = (i) => (entries.length === 1 ? pad : pad + (width - 2 * pad) * i / (entries.length - 1));
  const yAt = (v) => height - pad - (height - 2 * pad) * (v - lo) / span;

  const specTop = yAt(specMax), specBot = yAt(specMin), zeroY = yAt(0);
  const points = offsets.map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`).join(" ");
  const dots = offsets.map((v, i) => `<circle cx="${xAt(i).toFixed(1)}" cy="${yAt(v).toFixed(1)}" r="4" fill="#0969da" />`).join("");

  return `
  <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="Drift chart">
    <rect x="${pad}" y="${specTop.toFixed(1)}" width="${width - 2 * pad}" height="${(specBot - specTop).toFixed(1)}" fill="#2da44e" fill-opacity="0.12" />
    <line x1="${pad}" y1="${zeroY.toFixed(1)}" x2="${width - pad}" y2="${zeroY.toFixed(1)}" stroke="#8c959f" stroke-dasharray="4,3" />
    <polyline points="${points}" fill="none" stroke="#0969da" stroke-width="2" />
    ${dots}
  </svg>`;
}

function escapeHtml(s) {
  if (s == null) return "";
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function buildRows(entries, serviceDate, specMin, specMax) {
  let prev = null;
  const rows = [];
  let window = []; // trailing pairwise rates, reset across a service gap
  for (const e of entries) {
    const dateOf = (x) => x.logged_at.slice(0, 10);
    const crossesService = serviceDate && prev && dateOf(prev) < serviceDate && serviceDate <= dateOf(e);
    if (crossesService) window = [];
    const rate = prev && !crossesService ? dailyRate(prev, e) : null;
    let status = "";
    if (rate !== null) {
      window.push(rate);
      if (window.length > 3) window.shift();
      const smoothed = window.reduce((a, b) => a + b, 0) / window.length;
      const ok = inSpec(rate, specMin, specMax);
      status = `<span class="${ok ? "ok" : "warn"}">${rate >= 0 ? "+" : ""}${rate.toFixed(2)} s/day</span>`;
      if (window.length > 1) {
        status += `<br><span class="muted">~${smoothed >= 0 ? "+" : ""}${smoothed.toFixed(2)} s/day (${window.length}-pt avg)</span>`;
      }
    } else if (crossesService) {
      status = '<span class="svc-marker">serviced — reset</span>';
    }
    rows.push(`
      <tr>
        <td data-label="Date">${dateOf(e)}</td>
        <td data-label="Period">${escapeHtml(e.period || "")}</td>
        <td data-label="Activity">${escapeHtml(e.activity || "")}</td>
        <td data-label="Watch time">${escapeHtml(e.watch_time)}</td>
        <td data-label="Reference">${escapeHtml(e.ref_time)}</td>
        <td data-label="Offset">${fmtOffset(e.offset_seconds)}s</td>
        <td data-label="Rate since last">${status}</td>
        <td data-label="Notes">${escapeHtml(e.notes)}</td>
      </tr>`);
    prev = e;
  }
  return rows.join("\n");
}

async function loadEntries(cfg) {
  const resp = await fetch(`${cfg.SUPABASE_URL}/rest/v1/entries?select=*&order=logged_at.asc`, {
    headers: { apikey: cfg.SUPABASE_KEY, Authorization: `Bearer ${cfg.SUPABASE_KEY}` },
  });
  if (!resp.ok) throw new Error(await resp.text());
  return resp.json();
}

async function render() {
  const cfg = window.WATCH_DIARY_CONFIG;
  const root = document.getElementById("app");
  try {
    const entries = await loadEntries(cfg);
    const lastOffset = entries.length ? entries[entries.length - 1].offset_seconds : null;
    const [pre, post] = splitByService(entries, cfg.serviceDate);

    const rateCard = (label, group) => {
      const r = overallRate(group);
      const ok = inSpec(r, cfg.specMin, cfg.specMax);
      const cls = r !== null ? (ok ? "ok" : "warn") : "";
      const val = r !== null ? `${r >= 0 ? "+" : ""}${r.toFixed(2)} s/day` : "—";
      return `<div class="card"><div class="label">${label}</div><div class="value ${cls}">${val}</div></div>`;
    };

    const rateCards = cfg.serviceDate
      ? rateCard("Avg rate (pre-service)", pre) + rateCard("Avg rate (post-service)", post)
      : rateCard("Avg daily rate", entries);

    const banners = ["background", "experiment", "service"]
      .filter((k) => cfg.banners && cfg.banners[k])
      .map((k) => `<div class="${k === "background" ? "bg-note" : k === "experiment" ? "exp-note" : "svc-note"}">${escapeHtml(cfg.banners[k])}</div>`)
      .join("");

    root.innerHTML = `
      <div class="title-row">
        <img src="icon.svg" alt="" />
        <h1>${escapeHtml(cfg.watch)} — Accuracy Diary</h1>
      </div>
      <div class="sub">${escapeHtml(cfg.movement)}</div>
      ${banners}
      <div class="cards">
        <div class="card"><div class="label">Check-ins</div><div class="value">${entries.length}</div></div>
        <div class="card"><div class="label">Current offset</div><div class="value">${lastOffset !== null ? fmtOffset(lastOffset) + "s" : "—"}</div></div>
        ${rateCards}
        <div class="card"><div class="label">Spec range</div><div class="value">${cfg.specMin >= 0 ? "+" : ""}${cfg.specMin}/${cfg.specMax >= 0 ? "+" : ""}${cfg.specMax} s/day</div></div>
      </div>
      <h2>Drift over time</h2>
      ${buildSvg(entries, cfg.specMin, cfg.specMax)}
      <h2>Log</h2>
      <table>
        <thead><tr><th>Date</th><th>Period</th><th>Activity</th><th>Watch time</th><th>Reference</th><th>Offset</th><th>Rate since last</th><th>Notes</th></tr></thead>
        <tbody>${buildRows(entries, cfg.serviceDate, cfg.specMin, cfg.specMax)}</tbody>
      </table>
      <footer>Live from Supabase · loaded ${new Date().toISOString().slice(0, 19)}</footer>
    `;
  } catch (err) {
    root.innerHTML = `<p style="color:#cf222e">Failed to load entries: ${escapeHtml(err.message)}</p>`;
  }
}

render();
