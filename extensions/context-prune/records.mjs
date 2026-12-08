import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, readlink, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { securePrivatePath, securePrivatePaths } from "./privacy.mjs";

const snapshotName = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function createRecordPointer({ renamePath = rename, unlinkPath = unlink, windows = process.platform === "win32" } = {}) {
  async function target(root, name) {
    const path = join(root, name);
    if (!(await lstat(path)).isSymbolicLink()) throw new Error("Current task-record pointer must be a symbolic link");
    const link = await readlink(path);
    const snapshot = basename(link);
    if (!snapshotName.test(snapshot) ||
        (link !== snapshot && !(windows && link === join(root, snapshot)))) {
      throw new Error("Invalid current task-record target");
    }
    return join(root, snapshot);
  }

  async function validateSnapshot(directory) {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid recovery task-record snapshot");
    const topics = (await readdir(directory)).filter((name) => /^topic-\d\d\.md$/.test(name));
    if (!topics.length || topics.length > 8) throw new Error("Invalid recovery task-record topics");
    for (const name of ["index.md", "handoff.md", ...topics]) {
      const info = await lstat(join(directory, name));
      if (!info.isFile() || info.isSymbolicLink() || info.size > 320000) {
        throw new Error("Invalid recovery task-record file");
      }
    }
  }

  async function recover(root) {
    if (!windows) return;
    let names;
    try {
      const info = await lstat(root);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid task-record directory");
      names = await readdir(root);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    const backups = names.filter((name) => name.startsWith(".previous-") &&
      snapshotName.test(name.slice(".previous-".length)));
    if (!backups.length) return;
    const currentExists = names.includes("current");
    if (!currentExists && backups.length !== 1) throw new Error("Ambiguous interrupted task-record publication");
    if (currentExists) await validateSnapshot(await target(root, "current"));
    // Validate every candidate before changing any pointer. Never guess between
    // conflicting backups or follow a redirected snapshot during recovery.
    for (const name of backups) await validateSnapshot(await target(root, name));
    if (currentExists) {
      for (const name of backups) await unlinkPath(join(root, name));
    } else {
      await renamePath(join(root, backups[0]), join(root, "current"));
    }
  }

  return {
    recover,
    currentDirectory: async (root) => {
      await recover(root);
      return target(root, "current");
    },
    publishCurrent: async (root, directory) => {
      await recover(root);
      const current = join(root, "current");
      const pending = join(root, `.current-${randomUUID()}`);
      const backup = join(root, `.previous-${randomUUID()}`);
      let displaced = false;
      try {
        await symlink(windows ? directory : basename(directory), pending, windows ? "junction" : "dir");
        if (windows) {
          try {
            await target(root, "current");
            // Windows cannot atomically replace a directory junction. Keep one
            // recoverable backup until the new pointer has been published.
            await renamePath(current, backup);
            displaced = true;
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }
        try {
          await renamePath(pending, current);
        } catch (error) {
          if (displaced) {
            try { await renamePath(backup, current); } catch (rollback) {
              throw new AggregateError([error, rollback], `Task-record publication failed; recoverable backup remains: ${error.message}; ${rollback.message}`);
            }
          }
          throw error;
        }
        if (displaced) await unlinkPath(backup);
      } finally {
        await unlinkPath(pending).catch((error) => { if (error.code !== "ENOENT") throw error; });
      }
    },
  };
}

const pointer = createRecordPointer();

export async function recoverTaskRecords(workspace) {
  if (!workspace?.path || !isAbsolute(workspace.path)) return;
  await pointer.recover(join(workspace.path, "files", "context-prune-records"));
}

export function validateDocuments(documents) {
  if (!Array.isArray(documents) || documents.length < 1 || documents.length > 8) {
    throw new Error("Compaction requires between one and eight task documents");
  }
  return documents.map((document) => {
    if (!document || typeof document !== "object" || Array.isArray(document) ||
        Object.keys(document).sort().join(",") !== "content,title" ||
        typeof document.title !== "string" || !document.title.trim() ||
        document.title.length > 120 || /[\x00-\x1f\x7f]/.test(document.title) ||
        typeof document.content !== "string" || !document.content.trim() ||
        document.content.length > 80000) {
      throw new Error("Invalid task document title or content");
    }
    return { title: document.title.trim(), content: document.content.trim() };
  });
}

export async function readTaskRecords(workspace, index) {
  if (!workspace?.path || !isAbsolute(workspace.path)) {
    throw new Error("A local session workspace is required to read task records");
  }
  const root = join(workspace.path, "files", "context-prune-records");
  const current = join(root, "current", "index.md");
  let directory = dirname(index);
  if (index === current) {
    directory = await pointer.currentDirectory(root);
  }
  if (basename(index) !== "index.md" || dirname(directory) !== root ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(basename(directory))) {
    throw new Error("Previous task-record index is outside this session workspace");
  }
  for (const path of [root, directory]) {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Task-record directory must not be a symbolic link");
  }
  const topics = (await readdir(directory)).filter((name) => /^topic-\d\d\.md$/.test(name)).sort();
  if (!topics.length || topics.length > 8) throw new Error("Invalid previous task-record topics");
  const files = [];
  for (const name of ["index.md", "handoff.md", ...topics]) {
    const path = join(directory, name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 320000) {
      throw new Error(`Invalid previous task-record file: ${name}`);
    }
    files.push({ name, content: await readFile(path, "utf8") });
  }
  return files;
}

export async function saveTaskRecords(workspace, summary, documents, previousIndex) {
  if (!workspace?.path || !isAbsolute(workspace.path)) {
    throw new Error("A local session workspace is required to save task records");
  }
  const root = join(workspace.path, "files", "context-prune-records");
  await pointer.recover(root);
  if (previousIndex === join(root, "current", "index.md")) {
    previousIndex = join(await pointer.currentDirectory(root), "index.md");
  }
  if (previousIndex && (basename(previousIndex) !== "index.md" ||
      dirname(dirname(previousIndex)) !== root ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(basename(dirname(previousIndex))))) {
    throw new Error("Previous task-record index is outside this session workspace");
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("Task-record directory must not be a symbolic link");
  }
  await securePrivatePath(root, true);
  const directory = join(root, randomUUID());
  await mkdir(directory, { mode: 0o700 });
  await securePrivatePath(directory, true);
  const files = [
    { name: "handoff.md", title: "Current handoff", content: `${summary}\n` },
    ...documents.map((document, index) => ({
      name: `topic-${String(index + 1).padStart(2, "0")}.md`,
      title: document.title,
      content: `${document.content}\n`,
    })),
  ];
  const index = [
    "# Task records",
    "",
    "Generated from the active context at snapshot time. These records are a",
    "fallible snapshot, not the original journal; later work may supersede them.",
    "Read only the relevant topics, then check newer evidence or native history when needed.",
    "",
    ...files.map((file) => `- ${JSON.stringify(file.title)}: ${join(directory, file.name)}`),
    ...(previousIndex ? ["", `Previous task-record index (earlier snapshot; may be unavailable): ${previousIndex}`] : []),
    "",
  ].join("\n");
  files.push({ name: "index.md", content: index });
  for (const file of files) {
    const path = join(directory, file.name);
    await writeFile(path, file.content, { flag: "wx", mode: 0o600 });
  }
  await securePrivatePaths(files.map((file) => ({ path: join(directory, file.name) })));
  for (const file of files) {
    const path = join(directory, file.name);
    if (await readFile(path, "utf8") !== file.content) {
      throw new Error(`Task-record readback failed for ${file.name}`);
    }
  }
  await pointer.publishCurrent(root, directory);
  const stableIndex = join(root, "current", "index.md");
  if (await readFile(stableIndex, "utf8") !== index ||
      await readFile(join(root, "current", "handoff.md"), "utf8") !== `${summary}\n`) {
    throw new Error("Current task-record readback failed");
  }
  return stableIndex;
}
