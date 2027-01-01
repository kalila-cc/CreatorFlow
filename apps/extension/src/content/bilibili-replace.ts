import { isElementVisible } from "./core/dom-engine";

const rowSelector = ".file-item, .video-upload-item, .upload-file-item";
const buttonText = /^(更换视频|替换视频|重新上传)$/;

function isVideo(el: Element): el is HTMLInputElement {
  return el instanceof HTMLInputElement && el.type === "file" && !el.disabled &&
    /video|\.mp4/i.test(el.accept) && !/image/i.test(el.accept);
}
export function videoRows(doc: Document) {
  return Array.from(doc.querySelectorAll<HTMLElement>(rowSelector))
    .filter(el => !el.parentElement?.closest(rowSelector));
}
export function replacementControl(doc: Document) {
  const rows = videoRows(doc);
  const row = rows.length === 1 ? rows[0] : undefined;
  const inputs = Array.from(doc.querySelectorAll('input[type="file"]')).filter(isVideo);
  const candidates = Array.from(row?.querySelectorAll<HTMLElement>("*") ?? []).filter(el =>
    !el.closest('a[href],button[type=submit],[disabled],[aria-disabled=true]') &&
    [el.textContent, el.title, el.getAttribute("aria-label")].some(t => buttonText.test(t?.trim() ?? "")) &&
    isElementVisible(el));
  const actions = candidates.filter(el => !candidates.some(child => el !== child && el.contains(child)));
  const action = actions.length === 1 ? actions[0] : undefined;
  // A direct descendant or a label target is a dedicated replacement input.
  // Never fall back to the first file input, or to an "add part" control.
  const bound = inputs.filter(i => action && !i.multiple &&
    (action.contains(i) || action.closest("label")?.control === i));
  const report = { available: !!action && bound.length <= 1 };
  return { report, row, action, input: bound.length === 1 ? bound[0] : undefined };
}

// Only deliver to a dedicated label or to the picker invoked by the same
// verified video row. An unrelated upload control is never a fallback.
export async function selectReplacement(
  doc: Document, file: File, valid: () => boolean, capture: (nonce: string) => Promise<string>,
): Promise<{ ok: true } | { ok: false; error: "replacementUnavailable" | "pickerChanged" | "pickerNotRouted" }> {
  const { action, report, input: bound, row } = replacementControl(doc);
  if (!action || !row || !report.available || !valid()) return { ok: false, error: "replacementUnavailable" };

  const nonce = crypto.randomUUID();
  let input = bound;
  let detached = false;
  try {
    if (!input) {
      action.setAttribute("data-cf-replace-button", nonce);
      const kind = await capture(nonce);
      detached = kind === "detached";
      if (!detached && kind !== "linked") return { ok: false, error: "pickerNotRouted" };
      const selected = doc.querySelectorAll<HTMLInputElement>('[data-cf-replace-input="' + nonce + '"]');
      if (selected.length !== 1) return { ok: false, error: "pickerNotRouted" };
      input = selected[0];
    }
    const rows = videoRows(doc);
    if (!input.isConnected || input.type !== "file" || input.disabled ||
        (input.accept && !isVideo(input)) || !valid() || rows.length !== 1 || rows[0] !== row) {
      return { ok: false, error: "pickerChanged" };
    }
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    if (input.files?.length !== 1 || input.files[0].size !== file.size) {
      return { ok: false, error: bound ? "replacementUnavailable" : "pickerNotRouted" };
    }
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true };
  } finally {
    action.removeAttribute("data-cf-replace-button");
    input?.removeAttribute("data-cf-replace-input");
    if (detached) input?.remove();
  }
}

export function displayedName(row: HTMLElement, name: string) {
  const clean = (text?: string | null) => text?.normalize("NFC").replace(/\u200b/g,"").trim();
  const full = clean(name);
  const stem = full?.replace(/\.mp4$/i, "");
  return [row,...Array.from(row.querySelectorAll<HTMLElement>("*"))].some(el =>
    [el.title,el.getAttribute("data-filename"),el.getAttribute("aria-label"),
      ...(el instanceof HTMLInputElement && el.type !== "file" ? [el.value] : []),
      ...Array.from(el.childNodes).filter(n=>n.nodeType===Node.TEXT_NODE).map(n=>n.textContent)]
      .some(s => clean(s)===full || (!!stem && stem.length>=3 && clean(s)===stem)));
}
