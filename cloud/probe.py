"""Authenticated staging provisioning and one-shot alarm probes."""
import http.client
import json
import sys
import urllib.parse
from pathlib import Path

if sys.argv[1] not in ('http://127.0.0.1:8796', 'https://qzhan-spinor-stage.spinor-46e.workers.dev'):
    raise SystemExit('Unknown stage')
url = urllib.parse.urlsplit(sys.argv[1])
client = http.client.HTTPSConnection if url.scheme == 'https' else http.client.HTTPConnection
headers = {'X-Qzhan-Staging': json.loads(Path('dist/stage-secrets.json').read_text())['STAGE_TOKEN']}
for path in sys.argv[2:]:
    if path not in ('__seed', '__tick', 'healthz', '__alarm', '__alarm_status'):
        raise SystemExit('Unknown operation')
    body = Path('dist/seed.json').read_bytes() if path == '__seed' else b''
    c = client(url.netloc, timeout=30)
    c.request('GET' if path in ('__alarm_status','healthz') else 'POST',
              '/' + path.replace('__alarm_status','__alarm'), body, headers)
    response = c.getresponse()
    if response.status != 200:
        raise SystemExit(f'{path} HTTP {response.status}')
    print(path,json.loads(response.read()))
    c.close()
