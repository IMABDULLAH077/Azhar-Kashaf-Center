export type UploadCategory = 'image' | 'document' | 'video';
export type RecordType = 'link' | 'text' | 'bundle' | UploadCategory;
export type InputTab = 'overall' | 'link' | 'image' | 'document' | 'text';
export type RetentionType = 'long' | 'short' | 'legacy';
export type SourceTab = 'overall' | 'text' | 'link' | 'image' | 'document' | 'edit_qr';
export type StoredSourceTab = SourceTab | 'legacy';

export interface UploadRule {
  label: string;
  accept: string;
  extensions: string[];
  maxBytes: number;
  maxLabel: string;
}

export const UPLOAD_RULES: Record<UploadCategory, UploadRule> = {
  image: {
    label: 'Image',
    accept: '.png,.jpg,.jpeg,.webp,.gif,image/png,image/jpeg,image/webp,image/gif',
    extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'],
    maxBytes: 10 * 1024 * 1024,
    maxLabel: '10 MB',
  },
  document: {
    label: 'Document',
    accept:
      '.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation',
    extensions: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'],
    maxBytes: 25 * 1024 * 1024,
    maxLabel: '25 MB',
  },
  video: {
    label: 'Video',
    accept: '.mp4,.webm,.mov,video/mp4,video/webm,video/quicktime',
    extensions: ['mp4', 'webm', 'mov'],
    maxBytes: 50 * 1024 * 1024,
    maxLabel: '50 MB',
  },
};

export function validateSelectedFile(
  file: File,
  category: UploadCategory
): { ok: true } | { ok: false; error: string } {
  const rule = UPLOAD_RULES[category];
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';

  if (ext === 'svg') {
    return { ok: false, error: 'SVG images are not allowed for security reasons.' };
  }
  if (!ext || !rule.extensions.includes(ext)) {
    return {
      ok: false,
      error: `Unsupported file type. Allowed ${rule.label.toLowerCase()} formats: ${rule.extensions
        .map((e) => e.toUpperCase())
        .join(', ')}.`,
    };
  }
  if (file.size <= 0) {
    return { ok: false, error: 'Selected file is empty.' };
  }
  if (file.size > rule.maxBytes) {
    return {
      ok: false,
      error: `${rule.label} exceeds the ${rule.maxLabel} maximum size limit.`,
    };
  }
  return { ok: true };
}

export function validateUrlInput(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Please paste or enter a website URL.' };
  }
  if (trimmed.length > 2048) {
    return { ok: false, error: 'URL is too long (maximum 2,048 characters).' };
  }
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') {
      return { ok: false, error: 'Only http:// and https:// URLs are allowed.' };
    }
    return { ok: true, url: parsed.toString() };
  } catch {
    return { ok: false, error: 'Please enter a complete URL (starting with https:// or http://).' };
  }
}

export const MAX_QR_TEXT_LENGTH = 1500;
export const MAX_QR_TEXT_BYTES = 1800;

export function validateTextInput(
  raw: string
): { ok: true; text: string; byteLength: number; charLength: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Please enter some text to generate a QR code.' };
  }
  const charLength = trimmed.length;
  if (charLength > MAX_QR_TEXT_LENGTH) {
    return {
      ok: false,
      error: `Text must be ${MAX_QR_TEXT_LENGTH.toLocaleString()} characters or fewer (currently ${charLength.toLocaleString()}).`,
    };
  }
  const byteLength = new TextEncoder().encode(trimmed).length;
  return { ok: true, text: trimmed, byteLength, charLength };
}

export type EditableDocKind = 'pdf' | 'word';

export const EDITABLE_DOC_RULES = {
  accept:
    '.pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  extensions: ['pdf', 'doc', 'docx'] as const,
  maxBytes: 25 * 1024 * 1024,
  maxLabel: '25 MB',
};

export function detectEditableDocKind(filename: string): EditableDocKind | null {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'doc' || ext === 'docx') return 'word';
  return null;
}

export function validateEditableDocFile(
  file: File
): { ok: true; kind: EditableDocKind; ext: string } | { ok: false; error: string } {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const kind = detectEditableDocKind(file.name);
  if (!kind) {
    return {
      ok: false,
      error: 'Unsupported file type. Please choose a PDF, DOC, or DOCX document.',
    };
  }
  if (file.size <= 0) {
    return { ok: false, error: 'Selected file is empty.' };
  }
  if (file.size > EDITABLE_DOC_RULES.maxBytes) {
    return {
      ok: false,
      error: `Document exceeds the ${EDITABLE_DOC_RULES.maxLabel} maximum size limit.`,
    };
  }
  return { ok: true, kind, ext };
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, i);
  return `${val >= 10 || i === 0 ? val.toFixed(1) : val.toFixed(2)} ${units[i]}`;
}

export const EXTRACT_UPLOAD_RULES = {
  accept:
    '.jpg,.jpeg,.png,.webp,.heic,.heif,.pdf,.zip,.doc,.docx,.xlsx,.csv,.txt,image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf,application/zip,application/x-zip-compressed,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv,text/plain',
  extensions: [
    'jpg',
    'jpeg',
    'png',
    'webp',
    'heic',
    'heif',
    'pdf',
    'zip',
    'docx',
    'doc',
    'xlsx',
    'csv',
    'txt',
  ] as const,
  imageExtensions: ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif'] as const,
  maxImageBytes: 20 * 1024 * 1024,
  maxDocBytes: 25 * 1024 * 1024,
  maxTextBytes: 10 * 1024 * 1024,
} as const;

export function validateExtractFile(
  file: File,
  maxPdfMb = 50
): { ok: true; ext: string } | { ok: false; error: string } {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (!ext || !(EXTRACT_UPLOAD_RULES.extensions as readonly string[]).includes(ext)) {
    return {
      ok: false,
      error: `Unsupported file type "${file.name}". Allowed: JPG, JPEG, PNG, WEBP, HEIC, PDF, ZIP, DOCX, XLSX, CSV, TXT.`,
    };
  }
  if (file.size <= 0) {
    return { ok: false, error: `"${file.name}" is empty.` };
  }

  const maxPdfBytes = Math.max(5, maxPdfMb) * 1024 * 1024;
  if ((EXTRACT_UPLOAD_RULES.imageExtensions as readonly string[]).includes(ext)) {
    if (file.size > EXTRACT_UPLOAD_RULES.maxImageBytes) {
      return { ok: false, error: `"${file.name}" exceeds the 20 MB image size limit.` };
    }
    return { ok: true, ext };
  }

  if (ext === 'doc' || ext === 'docx' || ext === 'xlsx') {
    if (file.size > EXTRACT_UPLOAD_RULES.maxDocBytes) {
      return { ok: false, error: `"${file.name}" exceeds the 25 MB document size limit.` };
    }
    return { ok: true, ext };
  }

  if (ext === 'csv' || ext === 'txt') {
    if (file.size > EXTRACT_UPLOAD_RULES.maxTextBytes) {
      return { ok: false, error: `"${file.name}" exceeds the 10 MB text/CSV size limit.` };
    }
    return { ok: true, ext };
  }

  if (file.size > maxPdfBytes) {
    return {
      ok: false,
      error: `"${file.name}" exceeds the configured ${maxPdfMb} MB limit.`,
    };
  }
  return { ok: true, ext };
}

// ---------------------------------------------------------------------------
// Overall Multi-File Bundle Upload Rules (1–5 mixed images + documents)
// ---------------------------------------------------------------------------

export const OVERALL_UPLOAD_RULES = {
  maxFiles: 5,
  maxTotalBytes: 25 * 1024 * 1024, // 25 MB total across all files
  maxTotalLabel: '25 MB',
  imageExtensions: ['png', 'jpg', 'jpeg', 'webp'] as readonly string[],
  documentExtensions: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'] as readonly string[],
  accept:
    '.png,.jpg,.jpeg,.webp,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,image/png,image/jpeg,image/webp,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation',
} as const;

export function classifyOverallFile(file: { name: string }): 'image' | 'document' | null {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (!ext || ext === 'svg') return null;
  if (OVERALL_UPLOAD_RULES.imageExtensions.includes(ext)) return 'image';
  if (OVERALL_UPLOAD_RULES.documentExtensions.includes(ext)) return 'document';
  return null;
}

export function isDuplicateOverallFile(
  a: { name: string; size: number },
  b: { name: string; size: number }
): boolean {
  return a.name.trim().toLowerCase() === b.name.trim().toLowerCase() && a.size === b.size;
}

export function validateOverallFilesAddition(
  existing: Array<{ name: string; size: number }>,
  incoming: File[]
): {
  accepted: Array<{ file: File; category: 'image' | 'document' }>;
  errors: string[];
} {
  const accepted: Array<{ file: File; category: 'image' | 'document' }> = [];
  const errors: string[] = [];

  let currentCount = existing.length;
  let currentBytes = existing.reduce((sum, f) => sum + Math.max(0, f.size), 0);
  const seen = [...existing];

  for (const file of incoming) {
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    if (ext === 'svg') {
      errors.push(`"${file.name}": SVG images are not allowed for security reasons.`);
      continue;
    }
    const category = classifyOverallFile(file);
    if (!category) {
      errors.push(
        `"${file.name}": Unsupported file type. Allowed: PNG, JPG, WEBP, PDF, DOC, DOCX, XLS, XLSX, PPT, PPTX.`
      );
      continue;
    }
    if (file.size <= 0) {
      errors.push(`"${file.name}": Selected file is empty.`);
      continue;
    }
    const perFileMax = UPLOAD_RULES[category].maxBytes;
    if (file.size > perFileMax) {
      errors.push(
        `"${file.name}": Exceeds the ${UPLOAD_RULES[category].maxLabel} limit for ${category}s.`
      );
      continue;
    }
    if (seen.some((s) => isDuplicateOverallFile(s, file))) {
      errors.push(`"${file.name}": Duplicate file already added.`);
      continue;
    }
    if (currentCount >= OVERALL_UPLOAD_RULES.maxFiles) {
      errors.push(`Maximum ${OVERALL_UPLOAD_RULES.maxFiles} files allowed per QR code.`);
      continue;
    }
    if (currentBytes + file.size > OVERALL_UPLOAD_RULES.maxTotalBytes) {
      errors.push(
        `"${file.name}": Adding this file exceeds the ${OVERALL_UPLOAD_RULES.maxTotalLabel} total bundle limit.`
      );
      continue;
    }

    accepted.push({ file, category });
    seen.push({ name: file.name, size: file.size });
    currentCount += 1;
    currentBytes += file.size;
  }

  return { accepted, errors };
}

export function reorderListItems<T>(items: T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= items.length ||
    toIndex >= items.length ||
    fromIndex === toIndex
  ) {
    return items;
  }
  const next = items.slice();
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}
