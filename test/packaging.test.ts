// End-to-end verification of `scripts/build-console-deb.sh`: builds `obuntu-console_<ver>_all.deb`,
// checks Debian metadata and file ownership (`root:root`), extracts into a staging root, and runs
// `/usr/sbin/obuntu-console-setup` in-place (where `$src == $app`).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("build-console-deb.sh builds a valid Architecture: all obuntu-console .deb and runs in-place setup cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "obuntu-deb-"));
  const outDir = join(dir, "debs");
  const rootDir = join(dir, "rootfs");
  const script = `${import.meta.dirname}/../scripts/build-console-deb.sh`;
  const pkg = JSON.parse(readFileSync(`${import.meta.dirname}/../package.json`, "utf8")) as { version: string };
  try {
    const out = execFileSync("bash", [script, pkg.version, outDir], { encoding: "utf8" });
    const debPath = join(outDir, `obuntu-console_${pkg.version}_all.deb`);
    assert.match(out, /Built /);
    assert.ok(existsSync(debPath));

    const info = execFileSync("dpkg-deb", ["--info", debPath], { encoding: "utf8" });
    assert.match(info, /^ Package: obuntu-console$/m);
    assert.match(info, new RegExp(`^ Version: ${pkg.version.replace(/\./g, "\\.")}$`, "m"));
    assert.match(info, /^ Architecture: all$/m);

    const contents = execFileSync("dpkg-deb", ["--contents", debPath], { encoding: "utf8" });
    assert.match(contents, /root\/root .* \.\/usr\/sbin\/obuntu-console-setup/);
    assert.match(contents, /root\/root .* \.\/lib\/systemd\/system\/obuntu-console\.service/);
    assert.match(contents, /root\/root .* \.\/opt\/obuntu-console\/console\/public\/index\.html/);
    assert.doesNotMatch(contents, /env\.d\.ts/, "dev-only ambient types excluded from runtime .deb");

    // Extract .deb and invoke `<rootfs>/usr/sbin/obuntu-console-setup --prefix <rootfs>` (in-place `$src == $app`)
    execFileSync("dpkg-deb", ["-x", debPath, rootDir]);
    const setupOut = execFileSync(
      join(rootDir, "usr/sbin/obuntu-console-setup"),
      ["--org", "APT Org", "--public-url", "https://console.example.com", "--directory-realm", "CORP.EXAMPLE", "--prefix", rootDir],
      { encoding: "utf8" },
    );
    assert.match(setupOut, /"created":true/);
    assert.ok(existsSync(join(rootDir, "opt/obuntu-console/console/public/index.html")), "in-place setup keeps console assets intact");
    assert.ok(existsSync(join(rootDir, "var/lib/obuntu-console/console.db")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
