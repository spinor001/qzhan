"""One-time private stage bootstrap from a fresh Q站 release, never an existing DB dump.

Run with python3 cloud/seed.py after preparing the local release (dist/local).
Reads just the public shop/payment settings and QR assets from the local shop.
Never publish the generated JSON, embed it in a worker, or commit the fixture.
"""
import base64
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import sqlite3
import subprocess
import time
from urllib.request import build_opener, ProxyHandler

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / ("cloud/dist/live" if os.getenv("QZHAN_SEED")=="live" else "cloud/dist")
FIXTURE = OUT / "fixture"
DATA = FIXTURE / "data"
RELEASE = ROOT / "dist"
SOURCE = RELEASE / "data"
SETTINGS = ("site_name", "hmd_listing", "contact_intro", "wechat_qr_url", "alipay_qr_url")
ASSETS = ("payment-assets/alipay.png", "payment-assets/wechat.png", "content-assets/wechat.jpg")


def bootstrap():
    bun = shutil.which("bun") or str(Path.home() / ".local/share/qzhan-tools/node_modules/.bin/bun")
    start = RELEASE / "start.ts"
    if 'SA_HOST: "127.0.0.1"' not in start.read_text() or 'SA_HOST: "0.0.0.0"' in start.read_text():
        raise RuntimeError("Loopback-only dist/start.ts required")
    port = int(os.getenv("QZHAN_FIXTURE_PORT", "13650"))
    for test in (port, port + 1):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", test))
    env = dict(PATH=f"{Path(bun).parent}:{os.environ['PATH']}", HOME=str(Path.home()),
               QZHAN_DOMAIN="ai.spinor4d.com", QZHAN_ADMIN_HMD="0", QZHAN_PORT=str(port),
               QZHAN_RELEASE_DIR=str(RELEASE), QZHAN_RUN_DIR=str(FIXTURE / "run"), QZHAN_DATA_DIR=str(DATA))
    client = build_opener(ProxyHandler({}))
    with (FIXTURE / "bootstrap.log").open("xb") as log:
        child = subprocess.Popen([bun, start, "site"], cwd=ROOT, env=env, stdout=log,
                                 stderr=subprocess.STDOUT, start_new_session=True)
        try:
            deadline = time.monotonic() + 90
            while time.monotonic() < deadline:
                if child.poll() is not None:
                    raise RuntimeError("Bootstrap failed, check private bootstrap.log")
                if (DATA / ".ready").exists():
                    try:
                        with client.open(f"http://127.0.0.1:{port}/healthz", timeout=2) as r:
                            if json.load(r)["ok"]:
                                return
                    except OSError:
                        pass
                time.sleep(.15)
            raise TimeoutError("Local shop failed to become healthy")
        finally:
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()


def configure(db):
    src = sqlite3.connect((SOURCE / "app.db").as_uri() + "?mode=ro", uri=True)
    try:
        settings = [(k, src.execute("SELECT value FROM settings WHERE key=?", (k,)).fetchone()[0])
                    for k in SETTINGS]
        payments = src.execute("SELECT id,name,method_key,description,sort_order FROM payment_methods "
                               "WHERE method_key IN ('alipay','wechat') AND is_active=1").fetchall()
        contacts = src.execute("SELECT name,content,link,sort_order,updated_at FROM contact_methods "
                               "WHERE is_enabled=1 AND name='微信'").fetchall()
    finally:
        src.close()
    if len(payments) != 2 or len(contacts) != 1:
        raise RuntimeError("Expected active WeChat and Alipay and one WeChat contact")
    with db:
        db.executemany("INSERT INTO settings (key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", settings)
        db.execute("UPDATE payment_methods SET is_active=0")
        db.execute("DELETE FROM payment_methods WHERE method_key IN ('alipay','wechat')")
        db.executemany("INSERT INTO payment_methods(id,name,method_key,description,sort_order,is_active) VALUES(?,?,?,?,?,1)", payments)
        db.execute("DELETE FROM contact_methods")
        db.executemany("INSERT INTO contact_methods(name,content,link,sort_order,updated_at) VALUES(?,?,?,?,?)", contacts)
    files = {}
    for name in ASSETS:
        data = (SOURCE / "uploads" / name).read_bytes()
        files["/data/uploads/" + name] = base64.b64encode(data).decode("ascii")
        (DATA / "uploads" / name).write_bytes(data)
    return files


def export(db, files):
    tables = db.execute("SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY rowid").fetchall()
    indexes = [sql for sql, in db.execute("SELECT sql FROM sqlite_schema WHERE type IN ('index','view','trigger') "
                                         "AND sql IS NOT NULL ORDER BY type='trigger',rowid")]
    schema = [sql for _, sql in tables]
    data = []
    for name, _ in tables:
        table = '"' + name.replace('"', '""') + '"'
        for row in db.execute(f"SELECT * FROM {table}"):
            if len(row) > 100 or any(isinstance(x, bytes) or isinstance(x, int) and abs(x) >= 2**53 for x in row):
                raise ValueError("Unsupported binding in " + name)
            data.append((f"INSERT INTO {table} VALUES({','.join('?' for _ in row)})", row))
    # Replay in deployment order before handing the payload to the uploader.
    check = sqlite3.connect(":memory:")
    with check:
        for stmt in schema:
            check.execute(stmt)
        for stmt, args in data:
            check.execute(stmt, args)
        for stmt in indexes:
            check.execute(stmt)
    if check.execute("PRAGMA integrity_check").fetchone() != ("ok",):
        raise RuntimeError("Invalid seed")
    if check.execute("SELECT count(*) FROM orders").fetchone()[0] or check.execute("SELECT count(*) FROM api_keys").fetchone()[0] != 2:
        raise RuntimeError("Expected clean, claimed shop")
    check.close()
    return dict(schema=schema, data=data, indexes=indexes, files=files)


def main():
    os.umask(0o077)
    OUT.mkdir(exist_ok=True)
    if any((OUT / n).exists() for n in ("seed.json", "stage-secrets.json")):
        raise FileExistsError("Refusing to overwrite existing stage")
    FIXTURE.mkdir(mode=0o700)
    bootstrap()
    db = sqlite3.connect(DATA / "app.db")
    seed = export(db, configure(db))
    db.close()
    keys = DATA / "secrets"
    private = dict(line.split("=", 1) for line in (keys / "keys.env").read_text().splitlines() if line)
    if set(private) != {"SA_ENCRYPTION_KEY", "VOUCHER_ENCRYPTION_KEY", "SA_PEPPER_SECRET"}:
        raise RuntimeError("Unexpected secret fields")
    private.update(STAGE_TOKEN=secrets.token_hex(32), JOBS_KEY=(keys / "jobs-key.txt").read_text().strip())
    payload = json.dumps(seed, ensure_ascii=False, separators=(",", ":"))
    if any(v in payload for v in [*private.values(), (keys / "owner-key.txt").read_text().strip()]):
        raise RuntimeError("Plaintext credential in seed")
    for name, text in (("seed.json", payload), ("stage-secrets.json", json.dumps(private))):
        with (OUT / name).open("x") as fp:
            fp.write(text)
    print({k: len(v) for k,v in seed.items()}, len(payload.encode()), "bytes")


if __name__ == "__main__":
    main()
