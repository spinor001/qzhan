"""Read-only checks for an isolated Q站 staging Worker. Python 3.10+."""
import argparse, base64, io, sqlite3, zipfile
import json
import re
import sys
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

HERE = Path(__file__).resolve().parent
DIST = HERE / 'dist'
UPLOADS = HERE.parent / 'dist/data/uploads'


class NoRedirect(HTTPRedirectHandler):
    # Never forward staging credentials across redirects.
    def redirect_request(self, *args):
        return None


def require(value, label):
    if not value:
        raise RuntimeError(label)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('base', help='HTTPS origin of the staging worker')
    parser.add_argument('--owner', action='store_true', help='Also verify the isolated fixture owner and payment methods')
    args = parser.parse_args()
    base = args.base.rstrip('/')
    pages=base=='https://qzhan-spinor.pages.dev'
    live=pages or base=='https://qzhan-spinor.spinor-46e.workers.dev'
    root=DIST/'live' if live else DIST
    require(live or base in ('http://127.0.0.1:8796','https://qzhan-spinor-stage.spinor-46e.workers.dev'), 'Unknown stage')
    url = urlsplit(base)
    require(url.path == '' and url.hostname and not (url.username or url.password or url.fragment or url.query)
            and (url.scheme == 'https' or (url.scheme == 'http' and url.hostname in ('localhost', '127.0.0.1', '::1'))),
            'Expected staging HTTPS origin or loopback URL')
    token = json.loads((root / 'stage-secrets.json').read_text())['STAGE_TOKEN']
    if pages: token=json.loads((root/'pages.json').read_text())['PREVIEW_KEY']
    require(isinstance(token, str) and token and token.strip() == token, 'Missing staging token')
    opener = build_opener(NoRedirect())
    counter = 0

    def request(path, data=None, protected=True):
        nonlocal counter
        require(path.startswith('/') and not path.startswith('//'), 'Invalid staging path')
        headers = {'User-Agent': 'QzhanStageCheck/1.0', 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache'}
        if protected:
            headers['X-Qzhan-Preview' if pages else 'X-Qzhan-Staging'] = token
        if data is not None:
            headers['Content-Type'] = 'application/json'
        req = Request(base + path, data, headers)
        try:
            with opener.open(req, timeout=50) as result:
                require(protected and result.status == 200, 'Unexpected HTTP status or anonymous access')
                content = result.read()
                require(content, 'Empty response')
                counter += 1
                return content
        except HTTPError as err:
            if not protected and err.code == 403:
                counter += 1
                return
            raise RuntimeError('Unexpected HTTP status %d' % err.code) from None

    def rpc(action, **params):
        print('Checking', action, flush=True)
        data = json.loads(request('/actions', json.dumps(dict(action=action, args=params)).encode())).get('data')
        require(isinstance(data, dict) and data.get('ok', True), 'Rejected RPC ' + action)
        return data

    def image(path):
        expected = (UPLOADS / path.lstrip('/')).read_bytes()
        require(expected and request(path) == expected, 'Image differs from local reference')
        print('Verified bytes:', path)

    for path in ('/', '/admin', '/healthz', '/payment-assets/alipay.png', '/content-assets/wechat.jpg'):
        request(path, protected=False)
    request('/actions', b'{"action":"getStorefront","args":{}}', protected=False)
    print('Anonymous access blocked')
    require(json.loads(request('/healthz'))['ok'] is True, 'Health check failed')
    assets = set()
    for page in ('/', '/admin'):
        html = request(page).decode()
        require('<html' in html.lower(), 'Expected HTML page')
        paths = {urljoin(page, src) for src in re.findall(r'(?:src|href)=["\x27]([^"\x27]+)["\x27]', html)
                 if src.endswith(('.js', '.css'))}
        for suffix in ('.js', '.css'):
            require(any(p.endswith(suffix) for p in paths), 'Missing app asset')
        assets.update(paths)
    for path in sorted(assets):
        require(re.fullmatch(r'/assets/[A-Za-z0-9_.-]+', path), 'Unexpected app asset path')
        request(path, protected=False)
        content = request(path)
        require(len(content) > 1000 and not content.lstrip().startswith(b'<'), 'Expected JS or CSS')
    print('Health, storefront, admin and static resources OK')
    require(rpc('getStorefront')['settings']['site_name'] == 'Spinor AI', 'Wrong storefront')
    methods = rpc('getContactMethods')['methods']
    contact = '/content-assets/wechat.jpg'
    with sqlite3.connect((UPLOADS.parent/'app.db').as_uri()+'?mode=ro',uri=True) as source:
        expected = source.execute("SELECT content FROM contact_methods WHERE name='微信' AND is_enabled=1").fetchone()[0]
    require(any(m['content'] == expected and m['link'] == 'https://ai.spinor4d.com' + contact
                for m in methods), 'WeChat contact mismatch')
    image(contact)
    for key in ('alipay', 'wechat'):
        info = rpc('getPaymentInfo', kind='membership', methodKey=key, payableYuan=10)
        path = '/payment-assets/' + key + '.png'
        require(info[key + 'QrUrl'] == path, 'Wrong payment QR path')
        image(path)
    if args.owner:
        key = (root / 'fixture/data/secrets/owner-key.txt').read_text().strip()
        require(key and rpc('adminLogin', apiKey=key)['isOwner'] is True, 'Invalid fixture owner')
        methods = rpc('adminListPaymentMethods', apiKey=key)['methods']
        require({m['methodKey'] for m in methods if m['isActive'] == 1} == {'wechat', 'alipay'},
                'Unexpected active payment methods')
        payload = rpc('adminExportShopData', apiKey=key)['dataBase64']
        with zipfile.ZipFile(io.BytesIO(base64.b64decode(payload))) as z:
            require(z.testzip() is None and '全部数据.json' in z.namelist(), 'Bad export')
            zdata=z.read('全部数据.json')
            for image_path in ['payment-assets/wechat.png','payment-assets/alipay.png','content-assets/wechat.jpg']:
                require(z.read('图片/'+image_path)==(UPLOADS/image_path).read_bytes(),'Bad exported QR')
        busy=bool(json.loads(zdata)['tables']['规格'])
        body=dict(action='adminImportShopPack',args=dict(apiKey=key,fileBase64=payload,dryRun=True))
        result=json.loads(request('/actions',json.dumps(body).encode()))['data']
        if busy:
            require(not result['ok'] and result['reason'].startswith('shop_not_empty:'), 'Overwrite guard failed')
        else:
            require(result['ok'], 'Dry-run import failed')
    print('PASS:', counter, 'HTTP checks. Owner checks:', 'passed' if args.owner else 'not requested')


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        # Never include HTTP bodies, credentials, or raw request headers in logs.
        print('FAIL:', str(exc) if type(exc) is RuntimeError else type(exc).__name__, file=sys.stderr)
        sys.exit(1)
