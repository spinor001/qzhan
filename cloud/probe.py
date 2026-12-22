"""Authenticated staging provisioning and one-shot alarm probes."""
import http.client
import json
import sys
import urllib.parse
from pathlib import Path

live=sys.argv[1]=='https://qzhan-spinor.spinor-46e.workers.dev'
root=Path('dist/live' if live else 'dist')
if not live and sys.argv[1] not in ('http://127.0.0.1:8796', 'https://qzhan-spinor-stage.spinor-46e.workers.dev'):
    raise SystemExit('Unknown stage')
url = urllib.parse.urlsplit(sys.argv[1])
client = http.client.HTTPSConnection if url.scheme == 'https' else http.client.HTTPConnection
headers = {'X-Qzhan-Staging': json.loads((root/'stage-secrets.json').read_text())['STAGE_TOKEN']}
for path in sys.argv[2:]:
    if path not in ('__seed', '__tick', 'healthz', '__alarm', '__alarm_status','__soak_status','__soak','__verified'):
        raise SystemExit('Unknown operation')
    body = (root/'seed.json').read_bytes() if path == '__seed' else b''
    c = client(url.netloc, timeout=30)
    c.request('GET' if path in ('__alarm_status','__soak_status','__verified','healthz') else 'POST',
              '/' + path.removesuffix('_status'), body, headers)
    response = c.getresponse()
    if response.status != 200:
        raise SystemExit(f'{path} HTTP {response.status}')
    print(path,json.loads(response.read()))
    c.close()
