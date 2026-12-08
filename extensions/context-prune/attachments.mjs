import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { securePrivatePath } from "./privacy.mjs";

const extensions = {
  "application/pdf": ".pdf", "image/png": ".png", "image/jpeg": ".jpg",
  "image/gif": ".gif", "image/webp": ".webp", "image/avif": ".avif",
  "image/svg+xml": ".svg", "image/bmp": ".bmp", "image/tiff": ".tiff",
  "text/plain": ".txt",
};

const unavailableNotice = "No readable local file or recorded bytes are available. Retain any supplied text and provenance; recover from the recorded source only if permitted, otherwise report the missing evidence.";

function decodeBytes(encoded, metadata) {
  if (typeof encoded !== "string") throw new Error("Recorded attachment bytes are not valid base64");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "") ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?){0,1}$/.test(encoded)) {
    throw new Error("Recorded attachment bytes are not valid base64");
  }
  verifyBytes(bytes, metadata);
  return bytes;
}

function verifyBytes(bytes, metadata) {
  if (metadata.byteLength !== undefined && metadata.byteLength !== bytes.length) {
    throw new Error("Recorded attachment byte length does not match the original");
  }
  const expected = metadata.sha256 ?? /^sha256:([a-f0-9]{64})$/i.exec(metadata.assetId ?? "")?.[1];
  if (expected && createHash("sha256").update(bytes).digest("hex") !== expected.toLowerCase()) {
    throw new Error("Saved attachment bytes do not match the recorded original");
  }
}

export async function attachmentJournalEvidence(events, getWorkspace) {
  const imageFile = (attachment) => attachment?.type === "file" && !attachment.assetId &&
    (/^image\//i.test(attachment.mimeType ?? "") || /\.(png|jpe?g|gif|webp|avif|svg|bmp|tiff?)$/i.test(attachment.path ?? ""));
  const wanted = new Map(events.filter((event) => event.type === "user.message" && !event.agentId &&
    event.data.attachments?.some(imageFile)).map((event) => [event.id, event]));
  if (!wanted.size) return events;
  const workspace = await getWorkspace();
  if (!workspace?.path || !isAbsolute(workspace.path)) return events;
  const path = join(workspace.path, "events.jsonl");
  let handle;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Attachment journal must not be redirected");
    handle = await open(path, "r");
  } catch (error) {
    if (error.code === "ENOENT") return events;
    throw error;
  }
  try {
    const boundary = await handle.stat();
    const scan = async (visit) => {
      const buffer = Buffer.alloc(65536);
      const decoder = new StringDecoder("utf8");
      let parts = [];
      const consume = (text) => {
        let from = 0;
        let end;
        while ((end = text.indexOf("\n", from)) >= 0) {
          parts.push(text.slice(from, end));
          const line = parts.join("");
          parts = [];
          if (line.trim()) visit(JSON.parse(line));
          from = end + 1;
        }
        if (from < text.length) parts.push(text.slice(from));
      };
      for (let position = 0; position < boundary.size;) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, boundary.size - position), position);
        if (!bytesRead) throw new Error("Attachment journal changed during recovery");
        position += bytesRead;
        consume(decoder.write(buffer.subarray(0, bytesRead)));
      }
      consume(decoder.end());
      const line = parts.join("");
      if (line.trim()) visit(JSON.parse(line));
    };
    const normalize = (value) => {
      if (typeof value !== "string") return value;
      const path = resolve(value);
      return process.platform === "win32" ? path.toLowerCase() : path;
    };
    const replacements = new Map();
    const assetIds = new Set();
    // Public SDK projections can hide native file asset IDs and MIME metadata.
    // Recover only the matching event/index/path, never a filename-based guess.
    await scan((record) => {
      const event = wanted.get(record.id);
      if (!event || record.type !== "user.message" || record.agentId) return;
      const attachments = event.data.attachments.map((attachment, index) => {
        if (!imageFile(attachment)) return attachment;
        const native = record.data.attachments?.[index];
        if (native?.type !== attachment.type || native.displayName !== attachment.displayName ||
            normalize(native.path) !== normalize(attachment.path)) {
          throw new Error("Native attachment journal identity does not match the recorded event");
        }
        if (!native.assetId || !/^image\//i.test(native.mimeType ?? "")) return attachment;
        assetIds.add(native.assetId);
        return { ...attachment, assetId: native.assetId, mimeType: native.mimeType,
          ...(native.byteLength !== undefined ? { byteLength: native.byteLength } : {}) };
      });
      replacements.set(event.id, { ...event, data: { ...event.data, attachments } });
    });
    if (!assetIds.size) return events;
    const assets = [];
    await scan((record) => {
      if (record.type === "session.binary_asset" && assetIds.has(record.data.assetId)) assets.push(record);
    });
    const after = await handle.stat();
    if (after.size < boundary.size) throw new Error("Attachment journal changed during recovery");
    return [...assets, ...events.map((event) => replacements.get(event.id) ?? event)];
  } finally {
    await handle.close();
  }
}

export async function attachmentReferences(attachments, events, getWorkspace) {
  if (!attachments.length) return [];
  const assets = new Map(events.filter((event) => event.type === "session.binary_asset")
    .map((event) => [event.data.assetId, event.data]));
  const references = new Map();
  let workspace;
  const location = async () => workspace ??= await getWorkspace();
  for (const attachment of attachments) {
    const source = attachment.resource ?? attachment;
    const { data, blob, ...reference } = source;
    const asset = assets.get(source.assetId);
    reference.mimeType ??= asset?.mimeType;
    const image = /^image\//i.test(reference.mimeType ?? "");
    const encoded = image ? asset?.data ?? data ?? blob : data ?? blob ?? asset?.data;
    const hasBytes = encoded !== undefined && encoded !== null;
    let path = source.path ?? source.filePath ?? source.metadata?.path;
    if (!path && source.uri?.startsWith("file:")) path = fileURLToPath(source.uri);
    if (typeof path === "string" && path &&
        !(image && hasBytes) &&
        (typeof encoded !== "string" || ["file", "directory", "selection"].includes(source.type))) {
      if (!isAbsolute(path)) {
        const cwd = (await location()).workspace?.cwd;
        if (!cwd) throw new Error("Cannot resolve an attachment path without the session working directory");
        path = resolve(cwd, path);
      }
      reference.path = path;
      const savedBytes = typeof reference.sha256 === "string" &&
        path === join((await location()).path ?? "", "files", "context-prune-attachments",
          `${reference.sha256}${extensions[reference.mimeType?.toLowerCase()] ?? ".bin"}`);
      reference.notice ??= "File reference only. Reread with an appropriate permitted tool before relying on its contents; the file may have changed or disappeared.";
      if (image || savedBytes) {
        try {
          if (savedBytes) {
            await securePrivatePath(dirname(path), true);
            await securePrivatePath(path);
          }
          const bytes = await readFile(path);
          if (savedBytes) verifyBytes(bytes, reference);
          if (reference.unavailable) {
            reference.notice = savedBytes
              ? "Original recorded bytes saved as a durable file. Read with an appropriate permitted document/image tool before relying on its contents; saving is not inspection or native reattachment."
              : "File reference only. Reread with an appropriate permitted tool before relying on its contents; the file may have changed or disappeared.";
          }
          delete reference.unavailable;
        } catch (error) {
          if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EISDIR"].includes(error.code)) throw error;
          reference.notice = unavailableNotice;
          reference.unavailable = true;
        }
      }
    } else if (hasBytes) {
      const bytes = decodeBytes(encoded, image && asset?.data != null ? asset : source);
      if (image) verifyBytes(bytes, source);
      const root = (await location()).path;
      if (!root || !isAbsolute(root)) throw new Error("A local session workspace is required to save pasted attachment bytes");
      const hash = createHash("sha256").update(bytes).digest("hex");
      const directory = join(root, "files", "context-prune-attachments");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await securePrivatePath(directory, true);
      const durablePath = join(directory, `${hash}${extensions[reference.mimeType?.toLowerCase()] ?? ".bin"}`);
      if (path && path !== durablePath) reference.originalPath ??= path;
      reference.path = durablePath;
      try {
        await writeFile(reference.path, bytes, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        await securePrivatePath(reference.path);
        if (!(await readFile(reference.path)).equals(bytes)) throw new Error("Saved attachment bytes do not match the recorded original");
      }
      await securePrivatePath(reference.path);
      reference.sha256 = hash;
      delete reference.unavailable;
      reference.notice = "Original recorded bytes saved as a durable file. Read with an appropriate permitted document/image tool before relying on its contents; saving is not inspection or native reattachment.";
    } else {
      reference.notice = unavailableNotice;
      reference.unavailable = true;
    }
    references.set(JSON.stringify(reference), reference);
  }
  return [...references.values()];
}
