import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, readdir, readlink, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";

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
    const target = await readlink(join(root, "current"));
    if (basename(target) !== target) throw new Error("Invalid current task-record target");
    directory = join(root, target);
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
  if (previousIndex === join(root, "current", "index.md")) {
    const target = await readlink(join(root, "current"));
    if (basename(target) !== target) throw new Error("Invalid current task-record target");
    previousIndex = join(root, target, "index.md");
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
  await chmod(root, 0o700);
  const directory = join(root, randomUUID());
  await mkdir(directory, { mode: 0o700 });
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
    if (await readFile(path, "utf8") !== file.content) {
      throw new Error(`Task-record readback failed for ${file.name}`);
    }
  }
  // One atomic pointer switch keeps the stable handoff and index on the same snapshot.
  const pending = join(root, `.current-${randomUUID()}`);
  try {
    await symlink(basename(directory), pending, "dir");
    await rename(pending, join(root, "current"));
  } finally {
    await unlink(pending).catch((error) => { if (error.code !== "ENOENT") throw error; });
  }
  const stableIndex = join(root, "current", "index.md");
  if (await readFile(stableIndex, "utf8") !== index ||
      await readFile(join(root, "current", "handoff.md"), "utf8") !== `${summary}\n`) {
    throw new Error("Current task-record readback failed");
  }
  return stableIndex;
}
