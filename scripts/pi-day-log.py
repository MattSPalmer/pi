#!/usr/bin/env python3
"""Extract a local calendar day's Pi messages as JSONL (requires jq)."""
import argparse
import datetime as dt
import json
import os
import pathlib
import shutil
import subprocess
import sys

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('day', nargs='?', default='today', help='today, yesterday, or YYYY-MM-DD')
agent_dir = os.environ.get('PI_CODING_AGENT_DIR') or (pathlib.Path.home() / '.pi/agent')
p.add_argument('--sessions', type=pathlib.Path, default=pathlib.Path(agent_dir).expanduser() / 'sessions')
a = p.parse_args()
try:
    day = (dt.date.today() - dt.timedelta(days=a.day == 'yesterday')
           if a.day in ('today', 'yesterday') else dt.date.fromisoformat(a.day))
except ValueError:
    p.error('expected today, yesterday, or YYYY-MM-DD')
if not a.sessions.is_dir() or not shutil.which('jq'):
    p.error('requires jq and a Pi sessions directory')
start = dt.datetime.combine(day, dt.time.min).astimezone(dt.timezone.utc)
end = dt.datetime.combine(day + dt.timedelta(days=1), dt.time.min).astimezone(dt.timezone.utc)
query = '''
select(.type == "message" and (.timestamp | type == "string"))
| select(.message.role == "user" or (.message.role == "assistant" and .message.stopReason == "stop"))
| {timestamp, workspace: (input_filename | split("/") | .[-2]),
   session: (input_filename | split("/") | .[-1]), role: .message.role,
   text: ([.message.content[]? | select(.type == "text") | .text] | join("\\n"))}
| select(.text != "")
'''
rows, seen = [], set()
for path in sorted(a.sessions.rglob('*.jsonl')):
    if path.stat().st_mtime < start.timestamp():
        continue
    result = subprocess.run(['jq', '-c', query, str(path.absolute())], text=True, capture_output=True)
    if result.returncode:
        print(f'Warning: incomplete extraction from {path.name}', file=sys.stderr)
    for line in result.stdout.splitlines():
        row = json.loads(line)
        stamp = dt.datetime.fromisoformat(row['timestamp'].replace('Z', '+00:00'))
        if start <= stamp < end:
            rows.append((stamp, row))
for stamp, row in sorted(rows, key=lambda pair: pair[0]):
    key = (stamp, row['workspace'], row['role'], row['text'])
    if key not in seen:
        seen.add(key)
        row['local_time'] = stamp.astimezone().isoformat(timespec='seconds')
        print(json.dumps(row, ensure_ascii=False))
