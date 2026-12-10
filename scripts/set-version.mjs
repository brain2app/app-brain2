#!/usr/bin/env node
// Stamp one version everywhere before a release build: node scripts/set-version.mjs 1.2.3
// (CI passes the release tag without its leading "v").
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const version = (process.argv[2] || "").replace(/^v/, "");
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`Not a semantic version: "${process.argv[2] ?? ""}" (expected e.g. 1.2.3 or v1.2.3-beta.1)`);
  process.exit(1);
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const edit = (rel, re, replacement) => {
  const file = resolve(root, rel);
  const text = readFileSync(file, "utf8");
  if (!re.test(text)) throw new Error(`No version found in ${rel}`);
  writeFileSync(file, text.replace(re, replacement));
  console.log(`${rel} -> ${version}`);
};
edit("app/package.json", /"version":\s*"[^"]+"/, `"version": "${version}"`);
// Python packaging needs PEP 440: 1.2.3-beta.1 -> 1.2.3b1, 1.2.3-rc.2 -> 1.2.3rc2, other suffixes
// (test and pull-request builds, e.g. 1.2.3-pr.62) -> 1.2.3.dev<number>.
export function pep440(v) {
  const [core, pre] = v.split(/-(.*)/s);
  if (!pre) return core;
  const m = /^(alpha|a|beta|b|rc)[.-]?(\d*)$/i.exec(pre);
  if (m) return `${core}${{ alpha: "a", a: "a", beta: "b", b: "b", rc: "rc" }[m[1].toLowerCase()]}${m[2] || 0}`;
  return `${core}.dev${(pre.match(/\d+/) || ["0"])[0]}`;
}
edit("backend/pyproject.toml", /^version = "[^"]+"/m, `version = "${pep440(version)}"`);
edit("backend/brain2/__init__.py", /__version__ = "[^"]+"/, `__version__ = "${version}"`);
// Android: versionName is the version, versionCode must be a growing integer.
const [maj, min, pat] = version.split(/[.-]/).map(Number);
edit("app/android/app/build.gradle", /versionName "[^"]+"/, `versionName "${version}"`);
edit("app/android/app/build.gradle", /versionCode \d+/, `versionCode ${maj * 10000 + min * 100 + pat}`);
