/**
 * Client-side security validation for the Edit Document feature.
 * Validates real file magic bytes (not just extensions), enforces size and
 * image dimension limits, and sanitizes display/export filenames.
 */

export const EDIT_DOC_MAX_BYTES = 25 * 1024 * 1024; // 25 MB
export const EDIT_IMAGE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
export const EDIT_IMAGE_MAX_DIMENSION_PX = 8192;
export const EDIT_IMAGE_MAX_PIXELS = 40_000_000; // 40 MP guard against decompression bombs

export type EditDocFileKind = 'pdf' | 'docx';
export type EditImageMime = 'image/png' | 'image/jpeg';

const EDIT_DOC_EXTENSIONS = new Set<EditDocFileKind>(['pdf', 'docx']);
const EDIT_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg']);
const OOXML_MARKERS = ['[Content_Types].xml', '_rels/', 'docProps/', 'word/'];
const DANGEROUS_ASCII_PREFIXES = ['<!doctype', '<html', '<svg', '<script', '<?php'];

export const EDIT_DOC_ACCEPT =
  '.pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const EDIT_IMAGE_ACCEPT = '.png,.jpg,.jpeg,image/png,image/jpeg';

export function getExtension(filename: string): string {
  const clean = filename.trim().toLowerCase();
  const lastDot = clean.lastIndexOf('.');
  if (lastDot < 0 || lastDot === clean.length - 1) return '';
  return clean.slice(lastDot + 1);
}

/**
 * Strips path separators, traversal sequences, control chars, and dangerous
 * characters so filenames are safe to display as plain text and use in downloads.
 */
export function sanitizeFileName(raw: string, fallback = 'document'): string {
  // Replace both POSIX and Windows separators and take basename
  const base = raw.split(/[\\/]/).pop() ?? '';
  // Remove control characters, null bytes, and HTML/path-risky characters
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '')
    .replace(/\.\.+/g, '.')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned.slice(0, 140);
}

function startsWithBytes(buf: Uint8Array, prefix: readonly number[], offset = 0): boolean {
  if (buf.length < offset + prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (buf[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function containsDangerousHeader(header: Uint8Array): boolean {
  if (startsWithBytes(header, [0x4d, 0x5a])) return true; // PE/MZ executable
  if (startsWithBytes(header, [0x7f, 0x45, 0x4c, 0x46])) return true; // ELF binary
  if (startsWithBytes(header, [0x23, 0x21])) return true; // Shebang script

  const sampleText = new TextDecoder('utf-8')
    .decode(header.subarray(0, Math.min(header.length, 512)))
    .trimStart()
    .toLowerCase();

  return DANGEROUS_ASCII_PREFIXES.some((prefix) => sampleText.startsWith(prefix));
}

function hasPdfMagic(header: Uint8Array): boolean {
  // Allow a small leading BOM/whitespace offset before %PDF-
  const probeLen = Math.min(header.length, 64);
  const probe = new TextDecoder('latin1').decode(header.subarray(0, probeLen));
  return probe.includes('%PDF-');
}

function hasDocxMagic(header: Uint8Array): boolean {
  // ZIP local file header: PK\x03\x04
  if (!startsWithBytes(header, [0x50, 0x4b, 0x03, 0x04])) return false;
  const probeLen = Math.min(header.length, 16_384);
  const decoded = new TextDecoder('latin1').decode(header.subarray(0, probeLen));
  return OOXML_MARKERS.some((marker) => decoded.includes(marker));
}

export function detectImageMagic(bytes: Uint8Array): EditImageMime | null {
  if (bytes.length < 8) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
    return 'image/jpeg';
  }
  return null;
}

export type DocValidationResult =
  | {
      ok: true;
      kind: EditDocFileKind;
      safeName: string;
      bytes: Uint8Array;
    }
  | { ok: false; error: string };

/**
 * Validates a document file (name, size, extension, and real magic bytes).
 * Only DOCX and PDF are accepted.
 */
export function validateEditDocBytes(params: {
  filename: string;
  sizeBytes: number;
  bytes: Uint8Array;
}): DocValidationResult {
  const safeName = sanitizeFileName(params.filename, 'document');
  const ext = getExtension(safeName);

  if (ext === 'doc') {
    return {
      ok: false,
      error: 'Legacy .doc files are not supported. Please convert to DOCX or PDF first.',
    };
  }
  if (!ext || !EDIT_DOC_EXTENSIONS.has(ext as EditDocFileKind)) {
    return {
      ok: false,
      error: 'Only DOCX and PDF files are supported.',
    };
  }
  if (!Number.isFinite(params.sizeBytes) || params.sizeBytes <= 0 || params.bytes.byteLength <= 0) {
    return { ok: false, error: 'Selected file is empty.' };
  }
  if (params.sizeBytes > EDIT_DOC_MAX_BYTES || params.bytes.byteLength > EDIT_DOC_MAX_BYTES) {
    return { ok: false, error: 'Document exceeds the 25 MB maximum size limit.' };
  }
  if (params.bytes.byteLength < 8) {
    return { ok: false, error: 'File is too small or corrupted to verify.' };
  }
  if (containsDangerousHeader(params.bytes)) {
    return { ok: false, error: 'File rejected by security check. Invalid document content.' };
  }

  const kind = ext as EditDocFileKind;
  if (kind === 'pdf' && !hasPdfMagic(params.bytes)) {
    return {
      ok: false,
      error: 'Invalid PDF file. Its contents do not match the PDF format.',
    };
  }
  if (kind === 'docx' && !hasDocxMagic(params.bytes)) {
    return {
      ok: false,
      error: 'Invalid DOCX file. Its contents do not match the DOCX format.',
    };
  }

  return { ok: true, kind, safeName, bytes: params.bytes };
}

export async function validateEditDocFile(file: File): Promise<DocValidationResult> {
  // Fast pre-check before reading large files into memory
  const safeName = sanitizeFileName(file.name, 'document');
  const ext = getExtension(safeName);
  if (ext === 'doc') {
    return {
      ok: false,
      error: 'Legacy .doc files are not supported. Please convert to DOCX or PDF first.',
    };
  }
  if (!ext || !EDIT_DOC_EXTENSIONS.has(ext as EditDocFileKind)) {
    return { ok: false, error: 'Only DOCX and PDF files are supported.' };
  }
  if (file.size <= 0) {
    return { ok: false, error: 'Selected file is empty.' };
  }
  if (file.size > EDIT_DOC_MAX_BYTES) {
    return { ok: false, error: 'Document exceeds the 25 MB maximum size limit.' };
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  return validateEditDocBytes({ filename: file.name, sizeBytes: file.size, bytes });
}

export type ImageBytesValidationResult =
  | {
      ok: true;
      mimeType: EditImageMime;
      safeName: string;
      bytes: Uint8Array;
    }
  | { ok: false; error: string };

/**
 * Validates PNG/JPG image bytes by extension, size limit, and magic bytes.
 */
export function validateEditImageBytes(params: {
  filename: string;
  sizeBytes: number;
  bytes: Uint8Array;
}): ImageBytesValidationResult {
  const safeName = sanitizeFileName(params.filename, 'image');
  const ext = getExtension(safeName);

  if (ext === 'svg') {
    return { ok: false, error: 'SVG images are not allowed for security reasons.' };
  }
  if (!ext || !EDIT_IMAGE_EXTENSIONS.has(ext)) {
    return { ok: false, error: 'Only PNG and JPG images are supported.' };
  }
  if (!Number.isFinite(params.sizeBytes) || params.sizeBytes <= 0 || params.bytes.byteLength <= 0) {
    return { ok: false, error: `"${safeName}" is empty.` };
  }
  if (params.sizeBytes > EDIT_IMAGE_MAX_BYTES || params.bytes.byteLength > EDIT_IMAGE_MAX_BYTES) {
    return { ok: false, error: `"${safeName}" exceeds the 10 MB image size limit.` };
  }
  if (containsDangerousHeader(params.bytes)) {
    return { ok: false, error: `"${safeName}" rejected by security check.` };
  }

  const mimeType = detectImageMagic(params.bytes);
  if (!mimeType) {
    return {
      ok: false,
      error: `"${safeName}" is not a valid PNG or JPG image.`,
    };
  }
  const expectedMime: EditImageMime = ext === 'png' ? 'image/png' : 'image/jpeg';
  if (mimeType !== expectedMime) {
    return {
      ok: false,
      error: `"${safeName}" content does not match its .${ext.toUpperCase()} extension.`,
    };
  }

  return { ok: true, mimeType, safeName, bytes: params.bytes };
}

/**
 * Decodes an image in the browser to verify it is a real renderable image
 * and enforce dimension / total-pixel limits.
 */
export async function probeImageDimensions(
  objectUrl: string
): Promise<{ ok: true; width: number; height: number } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const width = img.naturalWidth;
      const height = img.naturalHeight;
      if (width <= 0 || height <= 0) {
        resolve({ ok: false, error: 'Could not read image dimensions.' });
        return;
      }
      if (width > EDIT_IMAGE_MAX_DIMENSION_PX || height > EDIT_IMAGE_MAX_DIMENSION_PX) {
        resolve({
          ok: false,
          error: `Image dimensions (${width}×${height}) exceed the maximum allowed ${EDIT_IMAGE_MAX_DIMENSION_PX}×${EDIT_IMAGE_MAX_DIMENSION_PX} px.`,
        });
        return;
      }
      if (width * height > EDIT_IMAGE_MAX_PIXELS) {
        resolve({
          ok: false,
          error: 'Image resolution is too large. Please resize it before uploading.',
        });
        return;
      }
      resolve({ ok: true, width, height });
    };
    img.onerror = () => {
      resolve({ ok: false, error: 'Image file appears corrupted or unreadable.' });
    };
    img.src = objectUrl;
  });
}

export function buildEditedOutputPdfName(originalName: string): string {
  const safe = sanitizeFileName(originalName, 'document');
  const stem = safe.replace(/\.(pdf|docx)$/i, '') || 'document';
  return `${stem}-edited.pdf`;
}
