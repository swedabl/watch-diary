#!/usr/bin/env python3
"""Append a new check-in entry to data.json and regenerate the dashboard.

Usage:
  ./add_entry.py --period morning --watch-time 10:02:37 --ref-time 10:02:27 \
      [--date 2026-10-08] [--notes "..."]
"""
import argparse
import json
import os
import subprocess
import sys
from datetime import datetime, time

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_PATH = os.path.join(HERE, "data.json")


def to_seconds(t: str) -> int:
    h, m, s = (int(x) for x in t.split(":"))
    return h * 3600 + m * 60 + s


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--period", required=True, choices=["morning", "evening"])
    ap.add_argument("--watch-time", required=True, help="HH:MM:SS shown on the watch")
    ap.add_argument("--ref-time", required=True, help="HH:MM:SS reference/atomic time")
    ap.add_argument("--date", default=None, help="YYYY-MM-DD, defaults to today")
    ap.add_argument("--notes", default="")
    args = ap.parse_args()

    now = datetime.now().astimezone()
    date = args.date or now.strftime("%Y-%m-%d")
    offset_seconds = to_seconds(args.watch_time) - to_seconds(args.ref_time)

    with open(DATA_PATH) as f:
        data = json.load(f)

    data.setdefault("entries", []).append({
        "logged_at": now.isoformat(timespec="seconds"),
        "date": date,
        "period": args.period,
        "watch_time": args.watch_time,
        "ref_time": args.ref_time,
        "offset_seconds": offset_seconds,
        "notes": args.notes,
    })

    with open(DATA_PATH, "w") as f:
        json.dump(data, f, indent=2)
        f.write("\n")

    print(f"Logged {args.period} check-in for {date}: offset {offset_seconds:+d}s")
    subprocess.run([sys.executable, os.path.join(HERE, "generate.py")], check=True)


if __name__ == "__main__":
    main()
