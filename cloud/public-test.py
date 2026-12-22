"""Public readiness test. Only use after domain ownership verification."""
import json
import ssl
import http.client
import re
from pathlib import Path
domain='ai.spinor4d.com'
client=http.client.HTTPSConnection(domain,timeout=30,context=ssl.create_default_context())
def get(path,status=200,payload=None):
    client.request('POST' if payload else 'GET',path,json.dumps(payload) if payload else None,{'User-Agent':'SpinorShopReadiness/1.0','Content-Type':'application/json'})
    r=client.getresponse()
    assert r.status==status,(path,r.status)
    body=r.read()
    assert body
    return body
assert json.loads(get('/healthz'))['ok']
for page in ['/','/admin','/pay/test','/legal/terms']:
    html=get(page).decode()
    assert 'Spinor AI' in html
    if page=='/':
        for asset in re.findall(r'(?:src|href)="(\.?/assets/[^"]+\.(?:css|js))"',html):
            assert len(get(asset.removeprefix('.')))>1000
for path in ['/__seed','/__archive','/__tick','/__verified','/__alarm','/__soak']:
    get(path,404)
for name in ('wechat','alipay'):
    path=f'/payment-assets/{name}.png'
    data=json.loads(get('/actions',payload={'action':'getPaymentInfo','args':{'kind':'membership','methodKey':name,'payableYuan':10}}))['data']
    assert data[name+'QrUrl']==path
    assert get(path)==(Path('../dist/data/uploads')/path[1:]).read_bytes()
contact='/content-assets/wechat.jpg'
assert get(contact)==(Path('../dist/data/uploads')/contact[1:]).read_bytes()
methods=json.loads(get('/actions',payload={'action':'getContactMethods','args':{}}))['data']['methods']
assert any(m['link']=='https://'+domain+contact for m in methods)
store=json.loads(get('/actions',payload={'action':'getStorefront','args':{}}))['data']
assert store['settings']['site_name']=='Spinor AI'
widget=json.loads(Path('dist/widget.json').read_text())
assert store['settings']['turnstile_site_key']==widget['sitekey']
assert widget['secret'] not in json.dumps(store)
print("HTTPS, storefront, admin, payment pages, legal, RPC, private paths, live widget and QR assets passed")
