import type { InputTab } from './fileCheck';
import {
  QR_ECL_OPTIONS,
  QR_SIZE_OPTIONS,
  type QrErrorCorrection,
  type QrSizeOption,
} from './qrEngine';

export type HomeSection = 'generate' | 'edit-document' | 'edit-file' | 'extract-data';

export const HOME_SECTION_STORAGE_KEY = 'cac_home_section_v1';
export const QR_GENERATOR_PREFS_STORAGE_KEY = 'cac_qr_generator_prefs_v1';

const VALID_HOME_SECTIONS = new Set<HomeSection>([
  'generate',
  'edit-document',
  'edit-file',
  'extract-data',
]);
const VALID_INPUT_TABS = new Set<InputTab>(['overall', 'link', 'image', 'document', 'text']);
const VALID_SIZES = new Set<number>(QR_SIZE_OPTIONS.map((o) => o.value));
const VALID_ECLS = new Set<string>(QR_ECL_OPTIONS.map((o) => o.value));
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export interface QrGeneratorPrefs {
  activeTab: InputTab;
  sizePx: QrSizeOption;
  ecl: QrErrorCorrection;
  fgColor: string;
  bgColor: string;
  safeMargin: boolean;
}

export const DEFAULT_QR_GENERATOR_PREFS: QrGeneratorPrefs = {
  activeTab: 'overall',
  sizePx: 1000,
  ecl: 'M',
  fgColor: '#0A1832',
  bgColor: '#FFFFFF',
  safeMargin: true,
};

function readStorageItem(key: string): string | null {
  try {
    const val = localStorage.getItem(key);
    if (val !== null) return val;
  } catch {
    // Ignore localStorage failures (e.g., restricted private mode)
  }
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorageItem(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage write errors
  }
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // Ignore storage write errors
  }
}

export function isValidHomeSection(value: unknown): value is HomeSection {
  return typeof value === 'string' && VALID_HOME_SECTIONS.has(value as HomeSection);
}

export function loadHomeSection(urlSectionParam?: string | null): HomeSection {
  if (isValidHomeSection(urlSectionParam)) {
    writeStorageItem(HOME_SECTION_STORAGE_KEY, urlSectionParam);
    return urlSectionParam;
  }
  const saved = readStorageItem(HOME_SECTION_STORAGE_KEY);
  if (isValidHomeSection(saved)) {
    return saved;
  }
  return 'generate';
}

export function saveHomeSection(section: HomeSection): void {
  if (!isValidHomeSection(section)) return;
  writeStorageItem(HOME_SECTION_STORAGE_KEY, section);
}

export function loadQrGeneratorPrefs(): QrGeneratorPrefs {
  try {
    const raw = readStorageItem(QR_GENERATOR_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_QR_GENERATOR_PREFS };
    const parsed = JSON.parse(raw) as Partial<QrGeneratorPrefs>;
    const sizeNum = Number(parsed.sizePx);
    return {
      activeTab:
        typeof parsed.activeTab === 'string' && VALID_INPUT_TABS.has(parsed.activeTab as InputTab)
          ? (parsed.activeTab as InputTab)
          : DEFAULT_QR_GENERATOR_PREFS.activeTab,
      sizePx: VALID_SIZES.has(sizeNum)
        ? (sizeNum as QrSizeOption)
        : DEFAULT_QR_GENERATOR_PREFS.sizePx,
      ecl:
        typeof parsed.ecl === 'string' && VALID_ECLS.has(parsed.ecl)
          ? (parsed.ecl as QrErrorCorrection)
          : DEFAULT_QR_GENERATOR_PREFS.ecl,
      fgColor:
        typeof parsed.fgColor === 'string' && HEX_COLOR_RE.test(parsed.fgColor.trim())
          ? parsed.fgColor.trim().toUpperCase()
          : DEFAULT_QR_GENERATOR_PREFS.fgColor,
      bgColor:
        typeof parsed.bgColor === 'string' && HEX_COLOR_RE.test(parsed.bgColor.trim())
          ? parsed.bgColor.trim().toUpperCase()
          : DEFAULT_QR_GENERATOR_PREFS.bgColor,
      safeMargin:
        typeof parsed.safeMargin === 'boolean'
          ? parsed.safeMargin
          : DEFAULT_QR_GENERATOR_PREFS.safeMargin,
    };
  } catch {
    return { ...DEFAULT_QR_GENERATOR_PREFS };
  }
}

export function saveQrGeneratorPrefs(prefs: QrGeneratorPrefs): void {
  const existing = loadQrGeneratorPrefs();
  const normalized: QrGeneratorPrefs = {
    activeTab: VALID_INPUT_TABS.has(prefs.activeTab) ? prefs.activeTab : existing.activeTab,
    sizePx: VALID_SIZES.has(prefs.sizePx) ? prefs.sizePx : existing.sizePx,
    ecl: VALID_ECLS.has(prefs.ecl) ? prefs.ecl : existing.ecl,
    fgColor: HEX_COLOR_RE.test(prefs.fgColor.trim())
      ? prefs.fgColor.trim().toUpperCase()
      : existing.fgColor,
    bgColor: HEX_COLOR_RE.test(prefs.bgColor.trim())
      ? prefs.bgColor.trim().toUpperCase()
      : existing.bgColor,
    safeMargin: typeof prefs.safeMargin === 'boolean' ? prefs.safeMargin : existing.safeMargin,
  };
  writeStorageItem(QR_GENERATOR_PREFS_STORAGE_KEY, JSON.stringify(normalized));
}

// ---------------------------------------------------------------------------
// QR Placement Prefs — position and size of the QR overlay on a document page
// Never stores PDF content or file names; only page-relative numbers & flags.
// ---------------------------------------------------------------------------

export type QrPlacementAnchor =
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right'
  | 'top-center'
  | 'bottom-center';

export interface QrPlacementPrefs {
  /** Last QR x position as a fraction of visible page width from top-left [0..1] */
  xFrac: number;
  /** Last QR y position as a fraction of visible page height from top-left [0..1] */
  yFrac: number;
  /** Last QR width as a fraction of visible page width [0..1] */
  wFrac: number;
  /** Last QR height as a fraction of visible page height [0..1] */
  hFrac: number;
  /** Closest corner anchor of the visible page */
  anchor: QrPlacementAnchor;
  /** Reference visible page width in PDF points (for matching physical size look across page sizes) */
  referenceWidthPt: number;
  /** Reference visible page height in PDF points */
  referenceHeightPt: number;
  /** Whether the user applied "Copy to all pages" in their previous session */
  usedCopyToAllPages: boolean;
}

export const QR_PLACEMENT_PREFS_KEY = 'cac_qr_placement_v1';

const VALID_ANCHORS = new Set<QrPlacementAnchor>([
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
  'top-center',
  'bottom-center',
]);

/** Top-right default placement (2.5 cm square on A4 portrait) */
export const DEFAULT_QR_PLACEMENT_PREFS: QrPlacementPrefs = {
  xFrac: 0.8474,
  yFrac: 0.0238,
  wFrac: 0.119,
  hFrac: 0.0842,
  anchor: 'top-right',
  referenceWidthPt: 595.28,
  referenceHeightPt: 841.89,
  usedCopyToAllPages: false,
};

/** Allowed ranges for each numeric field */
const QR_FRAC_RANGES = {
  xFrac: { min: 0, max: 0.998 },
  yFrac: { min: 0, max: 0.998 },
  wFrac: { min: 0.002, max: 0.85 },
  hFrac: { min: 0.002, max: 0.85 },
  refPt: { min: 50, max: 50000 },
} as const;

function isValidFrac(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

export function inferPlacementAnchor(coords: {
  x: number;
  y: number;
  w: number;
  h: number;
}): QrPlacementAnchor {
  const cx = coords.x + coords.w / 2;
  const cy = coords.y + coords.h / 2;
  const isHorizontalCenter = Math.abs(cx - 0.5) <= 0.04;
  if (cy < 0.5) {
    if (isHorizontalCenter) return 'top-center';
    return cx < 0.5 ? 'top-left' : 'top-right';
  }
  if (isHorizontalCenter) return 'bottom-center';
  return cx < 0.5 ? 'bottom-left' : 'bottom-right';
}

function removeStorageItem(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore storage delete errors
  }
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Ignore storage delete errors
  }
}

export function loadQrPlacementPrefs(): QrPlacementPrefs {
  try {
    const raw = readStorageItem(QR_PLACEMENT_PREFS_KEY);
    if (!raw) return { ...DEFAULT_QR_PLACEMENT_PREFS };
    const parsed = JSON.parse(raw) as Partial<QrPlacementPrefs>;
    const xFrac = isValidFrac(parsed.xFrac, QR_FRAC_RANGES.xFrac.min, QR_FRAC_RANGES.xFrac.max)
      ? parsed.xFrac
      : DEFAULT_QR_PLACEMENT_PREFS.xFrac;
    const yFrac = isValidFrac(parsed.yFrac, QR_FRAC_RANGES.yFrac.min, QR_FRAC_RANGES.yFrac.max)
      ? parsed.yFrac
      : DEFAULT_QR_PLACEMENT_PREFS.yFrac;
    const wFrac = isValidFrac(parsed.wFrac, QR_FRAC_RANGES.wFrac.min, QR_FRAC_RANGES.wFrac.max)
      ? parsed.wFrac
      : DEFAULT_QR_PLACEMENT_PREFS.wFrac;
    const hFrac = isValidFrac(parsed.hFrac, QR_FRAC_RANGES.hFrac.min, QR_FRAC_RANGES.hFrac.max)
      ? parsed.hFrac
      : Math.min(0.85, Math.max(0.02, wFrac * (595.28 / 841.89)));
    const anchor =
      typeof parsed.anchor === 'string' && VALID_ANCHORS.has(parsed.anchor as QrPlacementAnchor)
        ? (parsed.anchor as QrPlacementAnchor)
        : inferPlacementAnchor({ x: xFrac, y: yFrac, w: wFrac, h: hFrac });
    const referenceWidthPt = isValidFrac(
      parsed.referenceWidthPt,
      QR_FRAC_RANGES.refPt.min,
      QR_FRAC_RANGES.refPt.max
    )
      ? parsed.referenceWidthPt
      : DEFAULT_QR_PLACEMENT_PREFS.referenceWidthPt;
    const referenceHeightPt = isValidFrac(
      parsed.referenceHeightPt,
      QR_FRAC_RANGES.refPt.min,
      QR_FRAC_RANGES.refPt.max
    )
      ? parsed.referenceHeightPt
      : DEFAULT_QR_PLACEMENT_PREFS.referenceHeightPt;

    return {
      xFrac,
      yFrac,
      wFrac,
      hFrac,
      anchor,
      referenceWidthPt,
      referenceHeightPt,
      usedCopyToAllPages: Boolean(parsed.usedCopyToAllPages),
    };
  } catch {
    return { ...DEFAULT_QR_PLACEMENT_PREFS };
  }
}

export function saveQrPlacementPrefs(prefs: Partial<QrPlacementPrefs>): void {
  const existing = loadQrPlacementPrefs();
  const xFrac = isValidFrac(prefs.xFrac, QR_FRAC_RANGES.xFrac.min, QR_FRAC_RANGES.xFrac.max)
    ? prefs.xFrac
    : existing.xFrac;
  const yFrac = isValidFrac(prefs.yFrac, QR_FRAC_RANGES.yFrac.min, QR_FRAC_RANGES.yFrac.max)
    ? prefs.yFrac
    : existing.yFrac;
  const wFrac = isValidFrac(prefs.wFrac, QR_FRAC_RANGES.wFrac.min, QR_FRAC_RANGES.wFrac.max)
    ? prefs.wFrac
    : existing.wFrac;
  const hFrac = isValidFrac(prefs.hFrac, QR_FRAC_RANGES.hFrac.min, QR_FRAC_RANGES.hFrac.max)
    ? prefs.hFrac
    : existing.hFrac;
  const anchor =
    typeof prefs.anchor === 'string' && VALID_ANCHORS.has(prefs.anchor as QrPlacementAnchor)
      ? (prefs.anchor as QrPlacementAnchor)
      : prefs.xFrac !== undefined || prefs.yFrac !== undefined
      ? inferPlacementAnchor({ x: xFrac, y: yFrac, w: wFrac, h: hFrac })
      : existing.anchor;
  const referenceWidthPt = isValidFrac(
    prefs.referenceWidthPt,
    QR_FRAC_RANGES.refPt.min,
    QR_FRAC_RANGES.refPt.max
  )
    ? prefs.referenceWidthPt
    : existing.referenceWidthPt;
  const referenceHeightPt = isValidFrac(
    prefs.referenceHeightPt,
    QR_FRAC_RANGES.refPt.min,
    QR_FRAC_RANGES.refPt.max
  )
    ? prefs.referenceHeightPt
    : existing.referenceHeightPt;

  const normalized: QrPlacementPrefs = {
    xFrac,
    yFrac,
    wFrac,
    hFrac,
    anchor,
    referenceWidthPt,
    referenceHeightPt,
    usedCopyToAllPages:
      typeof prefs.usedCopyToAllPages === 'boolean'
        ? prefs.usedCopyToAllPages
        : existing.usedCopyToAllPages,
  };
  writeStorageItem(QR_PLACEMENT_PREFS_KEY, JSON.stringify(normalized));
}

export function clearQrPlacementPrefs(): QrPlacementPrefs {
  removeStorageItem(QR_PLACEMENT_PREFS_KEY);
  return { ...DEFAULT_QR_PLACEMENT_PREFS };
}

export function resetQrPlacementPrefs(): QrPlacementPrefs {
  return clearQrPlacementPrefs();
}
