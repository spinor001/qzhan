import json, hashlib, os
from pathlib import Path
os.umask(0o077)
p=Path('dist/stage-secrets.json')
s=json.loads(p.read_text())
s['SEED_HASH']=hashlib.sha256(Path('dist/seed.json').read_bytes()).hexdigest()
p.write_text(json.dumps(s))
Path('.dev.vars').write_text(''.join(f'{k}={json.dumps(v)}\n' for k,v in s.items()))
