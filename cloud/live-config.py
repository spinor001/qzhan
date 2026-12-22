"""Create a private, production-only deployment config, without changing DNS."""
import hashlib, json, os, secrets, subprocess
from pathlib import Path
os.umask(0o077)
root=Path('dist/live')
if not (root/'seed.json').exists():
    subprocess.run(['python3','seed.py'],env={**os.environ,'QZHAN_SEED':'live'},check=True)
p=root/'stage-secrets.json'
creds=json.loads(p.read_text())
creds.setdefault('GATEWAY_KEY', secrets.token_hex(32))
creds['SEED_HASH']=hashlib.sha256((root/'seed.json').read_bytes()).hexdigest()
p.write_text(json.dumps(creds))
# Keep the private key separate from the stage key.
subprocess.run(['node','../../vault-key.mjs','--live'],cwd=root,check=True)
config=json.loads(Path('wrangler.json').read_text())
config.update(name='qzhan-spinor', main='../index.mjs')
config['assets']['directory']='../../../web/dist'
config['vars'].update(SHOP_MODE='production',ALARMS='1')
(root/'wrangler.json').write_text(json.dumps(config,indent=2))
