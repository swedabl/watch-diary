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

// Free-text notes mix two tenses that must not be conflated: "rested face
// down overnight" (retrospective — describes the stint that just ended)
// vs. "leaving it face down until tomorrow" (prospective — describes the
// stint that's about to start). Mixing them up would attribute a night's
// position to the wrong gap between check-ins.
const PROSPECTIVE_RE = /\bleaving\b|\buntil tomorrow\b|\bwill rest\b|\bgoing to rest\b/i;

function matchUpDown(text) {
  const up = /face[\s-]?up|dial[\s-]?up/.test(text);
  const down = /face[\s-]?down|dial[\s-]?down/.test(text);
  if (up && !down) return "up";
  if (down && !up) return "down";
  return null;
}

// Position the entry's own check-in just finished resting in — i.e. what
// its note/activity says happened BEFORE this reading. Returns null for
// forward-looking phrasing ("leaving ... until tomorrow"), since that
// describes the next stint, not this one, and null for non-position
// activities like "Worn"/"Desk dived"/"Slept with it on".
function classifyRetrospective(entry) {
  const text = `${entry.activity || ""} ${entry.notes || ""}`.toLowerCase();
  if (PROSPECTIVE_RE.test(text)) return null;
  return matchUpDown(text);
}

// Position the entry's note says the watch is being LEFT in, for the
// stint that starts at this check-in and ends at the next one (only
// meaningful for older free-text entries with forward-looking phrasing;
// the structured "activity" field is always retrospective).
function classifyProspective(entry) {
  const text = `${entry.activity || ""} ${entry.notes || ""}`.toLowerCase();
  if (!PROSPECTIVE_RE.test(text)) return null;
  return matchUpDown(text);
}

// Pairs consecutive check-ins that bracket a single clean overnight-length
// rest stint (5-22h apart, not spanning a service reset) and whose later
// check-in (retrospective) — or, failing that, the earlier check-in
// (prospective) — records a clear face-up or face-down resting position.
// Returns per-position sample count and mean s/day rate so the dashboard
// can suggest which way to rest the watch.
function restPositionInsight(entries, serviceDate) {
  const dateOf = (e) => e.logged_at.slice(0, 10);
  const buckets = { up: [], down: [] };
  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1], cur = entries[i];
    if (serviceDate && dateOf(prev) < serviceDate && serviceDate <= dateOf(cur)) continue;
    const hours = (parseDt(cur.logged_at) - parseDt(prev.logged_at)) / 3600000;
    if (hours < 5 || hours > 22) continue;
    const pos = classifyRetrospective(cur) || classifyProspective(prev);
    if (!pos) continue;
    const rate = dailyRate(prev, cur);
    if (rate === null) continue;
    buckets[pos].push(rate);
  }
  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  return {
    up: buckets.up.length ? { n: buckets.up.length, mean: avg(buckets.up) } : null,
    down: buckets.down.length ? { n: buckets.down.length, mean: avg(buckets.down) } : null,
  };
}

function buildPositionAdvice(insight) {
  const { up, down } = insight;
  if (!up && !down) {
    return `<div class="pos-note"><strong>Resting position advisor:</strong> no clean overnight face-up/face-down rests logged yet. Pick "Rested face up" or "Rested face down" under "What have you done with it" a few times to build this out.</div>`;
  }
  if (!up || !down) {
    const have = up ? "face-up" : "face-down";
    const missing = up ? "face-down" : "face-up";
    const stat = up || down;
    return `<div class="pos-note"><strong>Resting position advisor:</strong> only ${have} overnight rests are logged so far (n=${stat.n}, avg ${fmtOffset(stat.mean)} s/day). Log a few ${missing} overnight rests too so the two can be compared.</div>`;
  }
  const diff = up.mean - down.mean;
  const faster = diff >= 0 ? "face-up" : "face-down";
  const slower = diff >= 0 ? "face-down" : "face-up";
  const lowConfidence = up.n < 3 || down.n < 3;
  return `<div class="pos-note">
    <strong>Resting position advisor:</strong> face-up overnight rests run ${fmtOffset(up.mean)} s/day on average (n=${up.n}); face-down rests run ${fmtOffset(down.mean)} s/day (n=${down.n}).
    Resting <strong>${faster}</strong> correlates with a faster (more positive) rate and <strong>${slower}</strong> with a slower one.
    To slow the watch down, rest it <strong>${slower}</strong>; to speed it up, rest it <strong>${faster}</strong>.
    ${lowConfidence ? '<br><span class="muted">Small sample so far — treat as an early lead, not a settled conclusion.</span>' : ""}
  </div>`;
}

// Assumed length of a typical overnight rest, used to project tonight's
// offset from the last logged reading. The per-position rates are stored
// in s/day, so this only scales that rate to a partial-day stint; it does
// not depend on how long the historical rest intervals happened to be.
const ASSUMED_REST_HOURS = 10;

// Below this combined up+down sample size, the per-position means are too
// noisy to act on night-to-night — only show the advisory stats, not a
// directive recommendation.
const MIN_TOTAL_SAMPLE_FOR_RECOMMENDATION = 8;

// Projects tonight's offset for each known position from the latest
// logged reading, then recommends whichever position keeps the watch at
// or ahead of its reference time (the stated goal: never run slow). When
// both positions are safe, prefers face-down since it drifts less and
// avoids needlessly racing the offset further ahead; when only one is
// safe, that one wins regardless of drift size; when neither is safe,
// picks the smaller shortfall and flags it clearly.
function recommendNextRest(entries, insight) {
  if (!entries.length) return null;
  const latest = entries[entries.length - 1];
  const currentOffset = Number(latest.offset_seconds);
  const frac = ASSUMED_REST_HOURS / 24;
  const proj = {
    up: insight.up ? currentOffset + insight.up.mean * frac : null,
    down: insight.down ? currentOffset + insight.down.mean * frac : null,
  };
  const totalN = (insight.up ? insight.up.n : 0) + (insight.down ? insight.down.n : 0);
  return { currentOffset, latest, proj, totalN };
}

function buildTonightRecommendation(rec) {
  if (!rec) return "";
  const { currentOffset, latest, proj, totalN } = rec;
  if (proj.up === null && proj.down === null) return "";
  if (totalN <= MIN_TOTAL_SAMPLE_FOR_RECOMMENDATION) {
    return `<div class="pos-note"><strong>Tonight's recommendation:</strong> not active yet — needs more than ${MIN_TOTAL_SAMPLE_FOR_RECOMMENDATION} logged overnight rests to be reliable (currently n=${totalN}). Keep logging "Rested face up/down" entries.</div>`;
  }

  const fmtProj = (v) => (v === null ? "n/a" : `${fmtOffset(v)}s`);
  const safe = { up: proj.up !== null && proj.up >= 0, down: proj.down !== null && proj.down >= 0 };

  let choice, reason;
  if (safe.up && safe.down) {
    // Both keep it non-negative — prefer whichever stays closer to 0.
    choice = Math.abs(proj.down) <= Math.abs(proj.up) ? "down" : "up";
    reason = "both positions are projected to keep it at or ahead of reference tonight; picking the one that drifts least.";
  } else if (safe.down && !safe.up) {
    choice = "down";
    reason = "face-up is projected to go negative (running slow) tonight.";
  } else if (safe.up && !safe.down) {
    choice = "up";
    reason = "face-down is projected to go negative (running slow) tonight.";
  } else {
    // Neither is safe (or one side has no data) — pick the smaller shortfall.
    const candidates = Object.entries(proj).filter(([, v]) => v !== null);
    candidates.sort((a, b) => b[1] - a[1]);
    choice = candidates.length ? candidates[0][0] : null;
    reason = choice
      ? "both positions are projected to dip slightly negative tonight — this one loses the least. Consider checking it mid-stint."
      : "not enough position data yet to project tonight.";
  }
  if (!choice) {
    return `<div class="pos-note"><strong>Tonight's recommendation:</strong> ${reason}</div>`;
  }

  return `<div class="pos-note">
    <strong>Tonight's recommendation: rest it face-${choice}.</strong>
    Last reading (${latest.logged_at.slice(0, 10)}) was ${fmtOffset(currentOffset)}s. Assuming a ~${ASSUMED_REST_HOURS}h rest,
    face-up projects to ${fmtProj(proj.up)}, face-down projects to ${fmtProj(proj.down)} by morning — ${reason}
  </div>`;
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

    const posInsight = restPositionInsight(entries, cfg.serviceDate);
    const positionAdvice = buildPositionAdvice(posInsight);
    const tonightAdvice = buildTonightRecommendation(recommendNextRest(entries, posInsight));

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
      ${positionAdvice}
      ${tonightAdvice}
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
