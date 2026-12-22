"""Install the managed widget through the stage owner's real settings action."""
from pathlib import Path
from http.client import HTTPSConnection
import json
widget=json.loads(Path('dist/widget.json').read_text())
assert set(widget['domains'])=={'ai.spinor4d.com','qzhan-spinor-stage.spinor-46e.workers.dev'}
import sys
live='--live' in sys.argv
root=Path('dist/live' if live else 'dist')
token=json.loads((root/'stage-secrets.json').read_text())['STAGE_TOKEN']
def call(action,params):
    conn=HTTPSConnection('qzhan-spinor.spinor-46e.workers.dev' if live else 'qzhan-spinor-stage.spinor-46e.workers.dev',timeout=25)
    conn.request('POST','/actions',json.dumps(dict(action=action,args=params)),{'Content-Type':'application/json','X-Qzhan-Staging':token})
    result=conn.getresponse()
    assert result.status==200
    data=json.load(result)['data']
    assert data.get('ok',True)
    return data
call('adminSetTurnstileKeys',dict(apiKey=(root/'fixture/data/secrets/owner-key.txt').read_text().strip(),siteKey=widget['sitekey'],secretKey=widget['secret']))
settings=call('getStorefront',{})['settings']
assert settings.get('turnstile_site_key')==widget['sitekey']
assert widget['secret'] not in json.dumps(settings)
print("Real Turnstile site key active, secret not exposed")
