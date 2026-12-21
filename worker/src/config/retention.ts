export type RetentionType = 'long' | 'short' | 'legacy';

export type SourceTab = 'overall' | 'text' | 'link' | 'image' | 'document' | 'edit_qr';
export type StoredSourceTab = SourceTab | 'legacy';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_TEXT_QR_LENGTH = 1500;

export interface RetentionRuleConfig {
  minDays: number;
  maxDays: number | null;
  autoExpire: boolean;
  label: string;
  shortLabel: string;
}

/**
 * Single source of truth for all retention rules by retention type.
 * - "long" (Overall & Text): 90 to 180 days (3 to 6 months)
 * - "short" (Link, Image, Document & Edit QR in File): 7 to 15 days
 * - "legacy" (Existing records before migration): never auto-deleted, eligible for cleanup after 7 days
 */
export const RETENTION_RULES: Record<RetentionType, RetentionRuleConfig> = {
  long: {
    minDays: 90,
    maxDays: 180,
    autoExpire: true,
    label: '3 to 6 months (90 to 180 days)',
    shortLabel: '3–6 months',
  },
  short: {
    minDays: 7,
    maxDays: 15,
    autoExpire: true,
    label: '7 to 15 days',
    shortLabel: '7–15 days',
  },
  legacy: {
    minDays: 7,
    maxDays: null,
    autoExpire: false,
    label: 'Older upload (cleanup after 7 days, never auto-expires)',
    shortLabel: 'Older upload',
  },
};

export const VALID_SOURCE_TABS: readonly SourceTab[] = [
  'overall',
  'text',
  'link',
  'image',
  'document',
  'edit_qr',
];

export function isValidSourceTab(value: string | null | undefined): value is SourceTab {
  return typeof value === 'string' && (VALID_SOURCE_TABS as readonly string[]).includes(value);
}

export function normalizeSourceTab(
  rawSourceTab: string | null | undefined,
  fallbackCategory: 'link' | 'image' | 'document' | 'video' | 'text' = 'document'
): SourceTab {
  const trimmed = (rawSourceTab ?? '').trim().toLowerCase();
  if (isValidSourceTab(trimmed)) {
    return trimmed;
  }
  if (fallbackCategory === 'link') return 'link';
  if (fallbackCategory === 'text') return 'text';
  if (fallbackCategory === 'image') return 'image';
  return 'document';
}

export function resolveRetentionTypeForSourceTab(sourceTab: SourceTab): 'long' | 'short' {
  if (sourceTab === 'overall' || sourceTab === 'text') {
    return 'long';
  }
  return 'short';
}

export function normalizeRetentionType(value: string | null | undefined): RetentionType {
  if (value === 'long' || value === 'short' || value === 'legacy') {
    return value;
  }
  return 'legacy';
}

export interface ComputedRetentionStatus {
  retentionType: RetentionType;
  ageMs: number;
  ageDays: number;
  minDays: number;
  maxDays: number | null;
  daysLeft: number | null;
  isProtected: boolean;
  isEligible: boolean;
  isExpired: boolean;
}

export function computeRetentionStatus(
  retentionTypeRaw: string | null | undefined,
  createdAt: number,
  now = Date.now()
): ComputedRetentionStatus {
  const retentionType = normalizeRetentionType(retentionTypeRaw);
  const rule = RETENTION_RULES[retentionType];
  const ageMs = createdAt > 0 ? Math.max(0, now - createdAt) : 0;
  const ageDays = Math.floor(ageMs / DAY_MS);

  const minMs = rule.minDays * DAY_MS;
  const isProtected = createdAt <= 0 || ageMs < minMs;
  const isEligible = !isProtected;

  let daysLeft: number | null = null;
  let isExpired = false;
  if (rule.maxDays !== null) {
    const maxMs = rule.maxDays * DAY_MS;
    isExpired = createdAt > 0 && ageMs >= maxMs;
    const remainingMs = Math.max(0, maxMs - ageMs);
    daysLeft = isExpired ? 0 : Math.ceil(remainingMs / DAY_MS);
  }

  return {
    retentionType,
    ageMs,
    ageDays,
    minDays: rule.minDays,
    maxDays: rule.maxDays,
    daysLeft,
    isProtected,
    isEligible,
    isExpired,
  };
}
