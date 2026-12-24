"""The server program's own logic: python3 -m unittest discover test/agent"""
import importlib.machinery, importlib.util, json, pathlib, subprocess, sys, tempfile, unittest
sys.dont_write_bytecode = True
P = pathlib.Path(__file__).resolve().parents[2] / "console/public/agent/obuntu-deployd"
L = importlib.machinery.SourceFileLoader("deployd", str(P))
d = importlib.util.module_from_spec(importlib.util.spec_from_loader("deployd", L)); L.exec_module(d)


def make(files, **b):
    t = tempfile.TemporaryDirectory(); root = pathlib.Path(t.name)
    for n, c in files.items():
        (root / n).parent.mkdir(parents=True, exist_ok=True); (root / n).write_text(c if isinstance(c, str) else json.dumps(c))
    try: return d.recipe(root, {"type": "auto", **b}, ["NEXT_PUBLIC_X"], lambda *_: None)
    finally: t.cleanup()


class Deployd(unittest.TestCase):
    def test_start_line(self):
        f = lambda c: json.loads(d.start_line(c))[2]
        self.assertEqual(f("npm start"), "exec npm start")
        self.assertEqual(f("python manage.py migrate && gunicorn x"), "python manage.py migrate && exec gunicorn x")
        for c in ("a; b", "a | b", "a & b", "(a)", "a || b", "cd x", "X=1 app", "exec app"):
            self.assertEqual(f(c), c)
        # it really runs both steps
        self.assertEqual(subprocess.run(json.loads(d.start_line("echo one && echo two")), capture_output=True, text=True).stdout, "one\ntwo\n")

    def test_recipes(self):
        t, _ = make({"package.json": {"scripts": {"build": "vite build"}}, "package-lock.json": "{}"})
        self.assertIn("npm ci", t); self.assertIn('COPY --from=build ["/obuntu-site/", "/srv/"]', t); self.assertIn("ARG NEXT_PUBLIC_X", t); self.assertIn("for d in dist build", t)
        t, _ = make({"package.json": {"scripts": {"build": "x"}}}, publish_dir="web/site"); self.assertIn('for d in \\"web/site\\"', t)
        t, _ = make({"package.json": {"scripts": {"start": "node ."}, "engines": {"node": ">=20"}}, "pnpm-lock.yaml": ""})
        self.assertIn("node:20-alpine", t); self.assertIn("pnpm install --frozen-lockfile", t); self.assertIn("exec pnpm start", t)
        t, _ = make({"requirements.txt": "", "Procfile": "web: gunicorn a\n"}); self.assertIn("exec gunicorn a", t)
        t, x = make({"index.html": ""}); self.assertIn("obuntu.Caddyfile", x)
        for files in ({"README": ""}, {"package.json": {}}, {"requirements.txt": ""}):
            with self.assertRaises(d.Failed): make(files)

    def test_compose(self):
        f = lambda text, **k: d.from_compose({"text": text, "vars": {"PW": "s3 $x", "EMPTY": ""}, **k})
        r = f("""
version: "3"
services:
  web:
    image: you/app:2
    depends_on: {db: {condition: service_healthy}}
    ports: ["127.0.0.1:8080:80", "53:53/udp"]
    environment: {URL: "db:${PORT:-5432}", ON: true, OFF: no, Y: yes, N: 5, PW: "${PW}", RAW: "$$HOME", D: "${EMPTY:-x}", E: "${EMPTY-x}"}
    command: serve --name "a b"
    volumes: ["files:/data", "/cache"]
    restart: always
  db:
    image: postgres
    environment: ["POSTGRES_PASSWORD=$PW", PW]
    volumes: [{type: volume, source: db_data, target: /var/lib/x}]
    mem_limit: 1g
volumes: {files: , db_data: }
""")
        self.assertEqual([c["name"] for c in r], ["db", "web"], "what is needed starts first")
        db, web = r
        self.assertEqual((web["image"], web["port"], web["main"], db["main"]), ("docker.io/you/app:2", 80, True, False))
        self.assertEqual(web["env"], {"URL": "db:5432", "ON": "true", "OFF": "no", "Y": "yes", "N": "5", "PW": "s3 $x", "RAW": "$HOME", "D": "x", "E": ""})
        self.assertEqual(web["command"], ["serve", "--name", "a b"])
        self.assertEqual(db["env"], {"POSTGRES_PASSWORD": "s3 $x", "PW": "s3 $x"})
        self.assertEqual((db["image"], db["memory_mb"], db["volumes"]), ("docker.io/library/postgres", 1024, [{"name": "db-data", "path": "/var/lib/x"}]))
        self.assertEqual(f("services: {a: {image: x}, b: {image: y}}", main="b", port=9)[1]["port"], 9)
        bad = lambda s: "services: {a: {image: x, ports: [80], " + s + "}}"
        for t in (bad("privileged: true"), bad("network_mode: host"), bad("cap_add: [ALL]"), bad("devices: [/dev/sda]"), bad("pid: host"), bad("security_opt: [x]"), bad("user: root"), bad("userns_mode: host"), bad("secrets: [x]"), bad("extends: {file: /etc/passwd}"),
                  bad("volumes: ['/:/host']"), bad("volumes: ['./x:/x']"), bad("volumes: ['~/x:/x']"), bad("volumes: [{type: bind, source: /etc, target: /x}]"), bad("volumes: ['x:/a/../../etc']"), bad("environment: {'A B': 1}"), bad("image2: x"),
                  "services: {a: {build: .}}", "services: {a: {image: '--privileged', ports: [1]}}", "services: {a: {image: x}}", "services: []", "x: 1", "a: [", "services: {a: {image: x, ports: [1], depends_on: [a]}}", "services: {a: {image: x, ports: [1], environment: {A: '${NOPE:?set it}'}}}", "!!python/object/apply:os.system ['true']"):
            with self.assertRaises(d.Failed, msg=t): f(t)

    def test_paths_stay_inside(self):
        with tempfile.TemporaryDirectory() as t:
            r = pathlib.Path(t) / "r"; r.mkdir(); (r / "out").symlink_to("/etc")
            for p in ("..", "../x", "out", "out/passwd"):
                with self.assertRaises(d.Failed): d.inside(r, p)
            self.assertEqual(d.inside(r, ""), r.resolve())

    def test_address(self):
        d.check_url("https://x", False); d.check_url("http://127.0.0.1:1", False); d.check_url("http://10.0.0.1", True)
        with self.assertRaises(SystemExit): d.check_url("http://cloud.example.com", False)

    def test_sizes(self):
        self.assertEqual(d.size_of("12.5MiB"), 13107200); self.assertEqual(d.size_of("1.2GB"), 1200000000); self.assertEqual(d.size_of("x"), 0)

    def test_s3_sigv4_and_roundtrip(self):
        import datetime, hashlib, http.server, threading
        for bad in ("http://s3.amazonaws.com", "http://169.254.169.254", "ftp://example.com"):
            with self.assertRaises(d.Failed):
                d.s3_check_endpoint(bad)
        url, hdrs = d.s3_sign("PUT", "https://r2.example.com", "my-bucket", "prod/app/a.dump", "auto", "AKTEST", "SKTEST", hashlib.sha256(b"hi").hexdigest(), datetime.datetime(2026, 12, 24, 7, 0, 0, tzinfo=datetime.timezone.utc))
        self.assertEqual(url, "https://r2.example.com/my-bucket/prod/app/a.dump")
        self.assertIn("AWS4-HMAC-SHA256 Credential=AKTEST/20261224/auto/s3/aws4_request", hdrs["Authorization"])
        self.assertEqual(hdrs["x-amz-date"], "20261224T070000Z")

        store, seen_auth = {}, []

        class S3(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def do_PUT(self):
                seen_auth.append(self.headers.get("Authorization", ""))
                n = int(self.headers.get("Content-Length", "0"))
                store[self.path] = self.rfile.read(n)
                self.send_response(200); self.end_headers()
            def do_GET(self):
                seen_auth.append(self.headers.get("Authorization", ""))
                data = store.get(self.path)
                if data is None:
                    self.send_response(404); self.end_headers(); return
                self.send_response(200); self.send_header("Content-Length", str(len(data))); self.end_headers()
                self.wfile.write(data)

        srv = http.server.HTTPServer(("127.0.0.1", 0), S3)
        th = threading.Thread(target=srv.serve_forever, daemon=True); th.start()
        try:
            remote = {"endpoint": f"http://127.0.0.1:{srv.server_port}", "bucket": "bk", "region": "auto", "access_key": "AK1234", "secret_key": "SK12345678"}
            with tempfile.TemporaryDirectory() as t:
                src = pathlib.Path(t) / "sample.tar"; dst = pathlib.Path(t) / "back.tar"
                payload = b"obuntu-backup-bytes-" * 5000
                src.write_bytes(payload)
                d.s3_put_file(remote, "prefix/r1/sample.tar", src)
                self.assertEqual(store["/bk/prefix/r1/sample.tar"], payload)
                d.s3_get_file(remote, "prefix/r1/sample.tar", dst)
                self.assertEqual(dst.read_bytes(), payload)
                with self.assertRaises(d.Failed):
                    d.s3_get_file(remote, "prefix/r1/missing.tar", pathlib.Path(t) / "nope.tar")
            self.assertTrue(all(a.startswith("AWS4-HMAC-SHA256 Credential=AK1234/") for a in seen_auth))
        finally:
            srv.shutdown(); srv.server_close()


if __name__ == "__main__":
    unittest.main()
