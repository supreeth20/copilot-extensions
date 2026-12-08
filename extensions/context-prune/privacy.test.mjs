import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { securePrivatePath, securePrivatePaths } from "./privacy.mjs";
import { assertPrivatePath } from "./test-support/privacy.mjs";

test("private storage handles literal quoted Unicode paths and refuses redirected storage", async (t) => {
  const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), ".privacy-'é-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "quoted'文件.txt");
  await writeFile(file, "Synthetic private evidence");
  await securePrivatePaths([{ path: root, directory: true }, { path: file }]);
  await assertPrivatePath(root, true);
  await assertPrivatePath(file);
  const original = join(root, "original");
  const redirected = join(root, "redirected");
  await mkdir(original);
  await symlink(original, redirected, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(securePrivatePath(redirected, true), /must not be redirected/);
  await assert.rejects(securePrivatePath(file, true), /must not be redirected/);
  await assert.rejects(securePrivatePath(join(root, "missing")), { code: "ENOENT" });
});
