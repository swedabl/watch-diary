#!/usr/bin/env python3
"""Regenerate index.html from data.json for the watch accuracy diary."""
import json
import os
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_PATH = os.path.join(HERE, "data.json")
OUT_PATH = os.path.join(HERE, "index.html")

# Spec band (sec/day) for the movement; parsed loosely from the movement string.
SPEC_MIN, SPEC_MAX = -2, 4


def load_data():
    with open(DATA_PATH) as f:
        return json.load(f)


def parse_dt(s):
    return datetime.fromisoformat(s)


def fmt_offset(seconds):
    """Format an offset in seconds, supporting fractional values (e.g. -1.5)."""
    if float(seconds).is_integer():
        return f"{int(seconds):+d}"
    return f"{seconds:+.1f}"


def daily_rate(prev, cur):
    """Rate in sec/day between two consecutive entries, based on logged_at deltas."""
    dt_prev = parse_dt(prev["logged_at"])
    dt_cur = parse_dt(cur["logged_at"])
    elapsed_days = (dt_cur - dt_prev).total_seconds() / 86400.0
    if elapsed_days <= 0:
        return None
    delta_offset = cur["offset_seconds"] - prev["offset_seconds"]
    return delta_offset / elapsed_days


def overall_rate(entries):
    if len(entries) < 2:
        return None
    first, last = entries[0], entries[-1]
    dt_first = parse_dt(first["logged_at"])
    dt_last = parse_dt(last["logged_at"])
    elapsed_days = (dt_last - dt_first).total_seconds() / 86400.0
    if elapsed_days <= 0:
        return None
    delta_offset = last["offset_seconds"] - first["offset_seconds"]
    return delta_offset / elapsed_days


def split_by_service(entries, service_date):
    """Split entries into pre- and post-service groups by date (service_date inclusive in post)."""
    if not service_date:
        return entries, []
    pre = [e for e in entries if e["date"] < service_date]
    post = [e for e in entries if e["date"] >= service_date]
    return pre, post


def in_spec(rate):
    if rate is None:
        return None
    return SPEC_MIN <= rate <= SPEC_MAX


def build_svg(entries):
    if not entries:
        return "<p>No data yet.</p>"
    width, height = 640, 220
    pad = 36
    offsets = [e["offset_seconds"] for e in entries]
    lo = min(offsets + [SPEC_MIN]) - 2
    hi = max(offsets + [SPEC_MAX]) + 2
    span = hi - lo if hi != lo else 1

    def x_at(i):
        if len(entries) == 1:
            return pad
        return pad + (width - 2 * pad) * i / (len(entries) - 1)

    def y_at(v):
        return height - pad - (height - 2 * pad) * (v - lo) / span

    spec_y_top = y_at(SPEC_MAX)
    spec_y_bot = y_at(SPEC_MIN)
    zero_y = y_at(0)

    points = " ".join(f"{x_at(i):.1f},{y_at(v):.1f}" for i, v in enumerate(offsets))
    dots = "".join(
        f'<circle cx="{x_at(i):.1f}" cy="{y_at(v):.1f}" r="4" fill="#0969da" />'
        for i, v in enumerate(offsets)
    )

    return f"""
    <svg viewBox="0 0 {width} {height}" width="100%" height="{height}" role="img" aria-label="Drift chart">
      <rect x="{pad}" y="{spec_y_top:.1f}" width="{width - 2 * pad}" height="{(spec_y_bot - spec_y_top):.1f}"
            fill="#2da44e" fill-opacity="0.12" />
      <line x1="{pad}" y1="{zero_y:.1f}" x2="{width - pad}" y2="{zero_y:.1f}" stroke="#8c959f" stroke-dasharray="4,3" />
      <polyline points="{points}" fill="none" stroke="#0969da" stroke-width="2" />
      {dots}
    </svg>
    """


def build_rows(entries, service_date=None):
    rows = []
    prev = None
    for e in entries:
        # Don't compare across the service boundary: the watch was serviced/reset,
        # so a "pre-service entry -> first post-service entry" rate is meaningless.
        crosses_service = (
            service_date is not None
            and prev is not None
            and prev["date"] < service_date <= e["date"]
        )
        rate = daily_rate(prev, e) if prev and not crosses_service else None
        status = ""
        if rate is not None:
            ok = in_spec(rate)
            cls = "ok" if ok else "warn"
            status = f'<span class="{cls}">{rate:+.2f} s/day</span>'
        elif crosses_service:
            status = '<span class="svc-marker">serviced — reset</span>'
        rows.append(f"""
        <tr>
          <td>{e['date']}</td>
          <td>{e['period']}</td>
          <td>{e['watch_time']}</td>
          <td>{e['ref_time']}</td>
          <td>{fmt_offset(e['offset_seconds'])}s</td>
          <td>{status}</td>
          <td>{e.get('notes', '')}</td>
        </tr>
        """)
        prev = e
    return "\n".join(rows)



def render(data):
    entries = data.get("entries", [])
    last_offset = entries[-1]["offset_seconds"] if entries else None
    service_date = data.get("service_date")
    pre_entries, post_entries = split_by_service(entries, service_date)

    def rate_card(label, group):
        r = overall_rate(group)
        ok = in_spec(r)
        cls = "ok" if ok else "warn"
        val = f"{r:+.2f} s/day" if r is not None else "—"
        return f'<div class="card"><div class="label">{label}</div><div class="value {cls if r is not None else ""}">{val}</div></div>'

    if service_date:
        rate_cards = rate_card("Avg rate (pre-service)", pre_entries) + rate_card("Avg rate (post-service)", post_entries)
    else:
        rate_cards = rate_card("Avg daily rate", entries)

    summary_cards = f"""
    <div class="cards">
      <div class="card"><div class="label">Check-ins</div><div class="value">{len(entries)}</div></div>
      <div class="card"><div class="label">Current offset</div><div class="value">{fmt_offset(last_offset)}s</div></div>
      {rate_cards}
      <div class="card"><div class="label">Spec range</div><div class="value">{SPEC_MIN:+d}/{SPEC_MAX:+d} s/day</div></div>
    </div>
    """

    banners = ""
    if data.get("background"):
        banners += f'<div class="bg-note">{data["background"]}</div>'
    if data.get("experiment"):
        banners += f'<div class="exp-note">{data["experiment"]}</div>'
    if data.get("service"):
        banners += f'<div class="svc-note">{data["service"]}</div>'

    html = f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Tudor Pelagos Ultra — Accuracy Diary</title>
<style>
  body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 2rem; color: #1f2328; background: #fff; }}
  h1 {{ font-size: 1.4rem; margin-bottom: 0.25rem; }}
  .sub {{ color: #57606a; margin-bottom: 1.5rem; }}
  .cards {{ display: flex; gap: 1rem; flex-wrap: wrap; margin-bottom: 1.5rem; }}
  .card {{ border: 1px solid #d0d7de; border-radius: 8px; padding: 0.75rem 1rem; min-width: 140px; }}
  .card .label {{ font-size: 0.75rem; color: #57606a; text-transform: uppercase; letter-spacing: 0.03em; }}
  .card .value {{ font-size: 1.3rem; font-weight: 600; margin-top: 0.25rem; }}
  .ok {{ color: #1a7f37; }}
  .warn {{ color: #cf222e; }}
  .svc-marker {{ color: #57606a; font-style: italic; font-size: 0.85rem; }}
  .bg-note {{ background: #ddf4ff; border: 1px solid #54aeff; border-radius: 6px; padding: 0.6rem 0.9rem; margin-bottom: 0.6rem; font-size: 0.9rem; }}
  .exp-note {{ background: #fbefff; border: 1px solid #c297ff; border-radius: 6px; padding: 0.6rem 0.9rem; margin-bottom: 0.6rem; font-size: 0.9rem; }}
  .svc-note {{ background: #dafbe1; border: 1px solid #4ac26b; border-radius: 6px; padding: 0.6rem 0.9rem; margin-bottom: 1rem; font-size: 0.9rem; }}
  table {{ border-collapse: collapse; width: 100%; margin-top: 1rem; font-size: 0.9rem; }}
  th, td {{ text-align: left; padding: 0.4rem 0.6rem; border-bottom: 1px solid #d0d7de; }}
  th {{ color: #57606a; font-weight: 600; }}
  footer {{ margin-top: 2rem; color: #8c959f; font-size: 0.8rem; }}
</style>
</head>
<body>
  <h1>{data.get('watch', 'Watch')} — Accuracy Diary</h1>
  <div class="sub">{data.get('movement', '')}</div>
  {banners}
  {summary_cards}
  <h2>Drift over time</h2>
  {build_svg(entries)}
  <h2>Log</h2>
  <table>
    <thead>
      <tr><th>Date</th><th>Period</th><th>Watch time</th><th>Reference</th><th>Offset</th><th>Rate since last</th><th>Notes</th></tr>
    </thead>
    <tbody>
      {build_rows(entries, service_date)}
    </tbody>
  </table>
  <footer>Generated {datetime.now().isoformat(timespec='seconds')} · recreated on this machine from session checkpoint data.</footer>
  <script>
    // Data embedded inline (not fetched) so this works over file:// without CORS issues.
    window.__WATCH_DIARY__ = {json.dumps(data)};
  </script>
</body>
</html>
"""
    return html


def main():
    data = load_data()
    html = render(data)
    with open(OUT_PATH, "w") as f:
        f.write(html)
    print(f"Wrote {OUT_PATH}")


if __name__ == "__main__":
    main()
