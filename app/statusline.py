#!/usr/bin/env python3
# Barra de status do Claude Code: mostra o uso da semana e salva para o Viveiro ler.
import sys, json, os, time
try:
    d = json.load(sys.stdin)
except Exception:
    d = {}
rl = d.get('rate_limits') or {}
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data', 'limite.json')
if rl:
    try:
        os.makedirs(os.path.dirname(out), exist_ok=True)
        tmp = out + '.tmp'
        with open(tmp, 'w') as f:
            json.dump({'rate_limits': rl, 'salvoEm': time.strftime('%Y-%m-%dT%H:%M:%S%z')}, f)
        os.replace(tmp, out)
    except Exception:
        pass
def pct(k):
    v = (rl.get(k) or {}).get('used_percentage')
    return f"{round(v)}%" if isinstance(v, (int, float)) else '—'
model = (d.get('model') or {}).get('display_name', '')
print(f"{model} · semana {pct('seven_day')} · 5h {pct('five_hour')}")
