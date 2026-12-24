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


if __name__ == "__main__":
    unittest.main()
