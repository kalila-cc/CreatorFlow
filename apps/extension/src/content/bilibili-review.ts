import type { ReviewIdentity } from "../shared/messages";

const videoSuffix = /\.(?:mp4|m4v|mov|avi|mkv|flv|wmv|webm|mpeg|mpg|ts)$/i;
const clean = (s?: string | null) => s?.normalize("NFC").replace(/\u200b/g, "").trim() ?? "";
const fileSelector = ".file-item, .video-upload-item, .upload-file-item";

// Only examine the upload control and the selected video row. In particular,
// a filename in the description, page title or a recommended chip is not proof.
export function readReviewVideo(doc: Document) {
  const rows = Array.from(doc.querySelectorAll<HTMLElement>(fileSelector))
    .filter(el => !el.parentElement?.closest(fileSelector));
  const files = Array.from(doc.querySelectorAll<HTMLInputElement>('input[type="file"]'))
    .flatMap(input => Array.from(input.files ?? []))
    .filter(file => file.type.startsWith("video/") || videoSuffix.test(file.name));
  if (rows.length > 1 || files.length > 1) return null;
  const file = files[0];
  const row = rows[0];
  const names = new Set<string>();
  const labels = new Set<string>();
  if (!row) return file ? { row, file, names, labels } : null;
  const named = ".file-name, .filename, .file-item-name, .file-item-title, .file-item-content-name, [data-filename]";
  for (const el of [row, ...row.querySelectorAll<HTMLElement>("*")]) {
    const texts = [el.title, el.getAttribute("data-filename"), el.getAttribute("aria-label"),
      ...Array.from(el.childNodes).filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent)];
    if (el instanceof HTMLInputElement) texts.push(el.value);
    if (el.matches(named)) texts.push(el.textContent);
    for (const raw of texts) {
      const text = clean(raw);
      if (!text) continue;
      labels.add(text);
      if (videoSuffix.test(text) && !text.includes("…") && !text.includes("...")) names.add(text);
    }
  }
  return { row, file, names, labels };
}

const blockSize = 4 * 1024 * 1024;

export async function hashVideo(file: File) {
  const hashes: string[] = [];
  for (let start = 0; start < file.size; start += blockSize) {
    const bytes = await file.slice(start, start + blockSize).arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    hashes.push(Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join(""));
  }
  return { hashes, blockSize, sizeBytes: file.size };
}

export type ReviewProof = Pick<ReviewIdentity,"sizeBytes"|"blockSize"|"hashes">;
function validProof(proof: ReviewProof) {
  return Number.isSafeInteger(proof.sizeBytes) && proof.sizeBytes > 0 && proof.blockSize === blockSize &&
    Array.isArray(proof.hashes) && proof.hashes.length === Math.ceil(proof.sizeBytes / blockSize) &&
    proof.hashes.every(hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash));
}

export function sameSource(a: ReviewProof, b: ReviewProof) {
  return validProof(a) && validProof(b) && a.sizeBytes === b.sizeBytes &&
    a.hashes.every((hash, i) => hash === b.hashes[i]);
}

export async function verifyReviewVideo(doc: Document, expected: ReviewIdentity, saved?: ReviewProof) {
  const source = readReviewVideo(doc);
  if (!source || !validProof(expected)) return { error: "missingVideo" } as const;
  const { file, row, labels, names } = source;
  const name = clean(file?.name ?? expected.fileName);
  const stem = name.replace(videoSuffix, "");
  const matchesName = (set: Set<string>) => !!name && (set.has(name) || (stem.length >= 3 && set.has(stem)));
  const staleName = (set: Set<string>) => set.size > 1 || (set.size === 1 && !set.has(name));
  if (staleName(names) || (saved && !sameSource(saved, expected))) return { error: "videoMismatch" } as const;
  if (file) {
    if (file.size !== expected.sizeBytes || !sameSource(await hashVideo(file), expected)) {
      return { error: "videoMismatch" } as const;
    }
  } else {
    if (!matchesName(labels)) return { error: "missingVideo" } as const;
    if (!saved && !expected.confirmed) return { error: "sourceUnavailable" } as const;
  }
  const current = () => {
    const now = readReviewVideo(doc);
    // A successful upload may release its File. Keep the same visible row and
    // filename, but never accept a different File without hashing it again.
    return !!now && now.row === row && (now.file === file || (!now.file && !!file && matchesName(now.labels))) &&
      !staleName(now.names) &&
      (!matchesName(labels) || matchesName(now.labels));
  };
  return { sourceMatch: file ? "content" : saved ? "document" : "confirmedName", current } as const;
}
