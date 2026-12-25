import type { FormValues } from "./form";

export interface FormExport {
  name: string;
  email: string;
  role: string;
  notes: string;
  finalizedAt: string | null;
  roomId: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function wrapHtmlDocument(
  html: string,
  title = "Exported document"
): string {
  return `<!doctype html>
<html lang="en-US">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
</head>
<body>
${html}
</body>
</html>`;
}

export function buildFormExport(
  values: FormValues,
  finalizedAt: number | undefined,
  roomId: string
): FormExport {
  return {
    name: values.name,
    email: values.email,
    role: values.role,
    notes: values.notes,
    finalizedAt:
      typeof finalizedAt === "number" && Number.isFinite(finalizedAt)
        ? new Date(finalizedAt).toISOString()
        : null,
    roomId,
  };
}

export function safeFilename(name: string, fallback = "download"): string {
  const cleaned = name
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

export function downloadTextFile(
  filename: string,
  content: string,
  mimeType: string
): boolean {
  if (
    typeof document === "undefined" ||
    typeof Blob === "undefined" ||
    typeof URL === "undefined"
  ) {
    return false;
  }
  try {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
