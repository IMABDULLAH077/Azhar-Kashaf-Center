export interface Env {
  FILES: R2Bucket;
  DB: D1Database;
  ADMIN_EMAIL?: string;
  SESSION_SECRET?: string;
  EMAIL_API_KEY?: string;
  EMAIL_PROVIDER?: string;
  EMAIL_FROM?: string;
  TURNSTILE_SECRET_KEY?: string;
  ALLOWED_ORIGINS?: string;
  FRONTEND_URL?: string;
  APP_NAME?: string;
  SAME_ORIGIN_COOKIES?: string;
  UPLOAD_RATE_LIMIT_MAX?: string;
  UPLOAD_RATE_LIMIT_WINDOW_SECONDS?: string;
  WORD_CONVERTER_URL?: string;
  WORD_CONVERTER_SECRET?: string;
  GEMINI_API_KEY?: string;
  GEMINI_API_KEYS?: string;
  EXTRACT_MAX_PDF_MB?: string;
  EXTRACT_CONCURRENCY?: string;
}

export type ItemType = 'link' | 'image' | 'document' | 'video';
export type RetentionType = 'long' | 'short' | 'legacy';
export type SourceTab = 'overall' | 'text' | 'link' | 'image' | 'document' | 'edit_qr';
export type StoredSourceTab = SourceTab | 'legacy';
export type BundleStatus = 'active' | 'removed' | 'blocked';
export type ItemStatus = 'active' | 'removed' | 'blocked';
export type ReportStatus = 'open' | 'reviewing' | 'resolved' | 'dismissed';

export interface LinkFileRow {
  id: string;
  type: ItemType;
  source_tab?: StoredSourceTab;
  retention_type?: RetentionType;
  original_name: string | null;
  mime_type: string | null;
  size_bytes: number;
  r2_key: string | null;
  target_url: string | null;
  text_content?: string | null;
  created_at: number;
  delete_token_hash: string | null;
  status: ItemStatus;
  removed_reason: string | null;
  access_count?: number;
  last_accessed_at?: number | null;
}

export interface AdminUserRow {
  id: number;
  email: string;
  password_hash: string;
  salt: string;
  created_at: number;
  email_last_changed_at?: number | null;
  security_code_hash?: string | null;
  security_code_salt?: string | null;
  security_code_created_at?: number | null;
}

export interface AdminSessionRow {
  token_hash: string;
  created_at: number;
  expires_at: number;
  last_seen_at: number | null;
  label: string | null;
}

export interface StorageStatsRow {
  id: number;
  total_bytes: number;
  trigger_pct: number;
  target_pct: number;
  expire_links_months: number | null;
  retention_image_days: number | null;
  retention_document_days: number | null;
  retention_video_days: number | null;
  retention_link_days: number | null;
  cleanup_lock_until: number;
  last_alert_at: number;
}

export interface CleanupLogRow {
  id: number;
  run_time: number;
  files_deleted: number;
  bytes_freed: number;
  total_after: number;
  trigger: 'upload' | 'daily' | 'manual';
  note?: string | null;
}

export interface CleanupFileLogRow {
  id: number;
  run_time: number;
  file_id: string;
  original_name: string | null;
  size_bytes: number;
  file_created_at: number | null;
  reason: string;
  trigger: 'upload' | 'daily' | 'manual' | 'reconcile';
  status: 'deleted' | 'failed' | 'reconciled';
  error_message: string | null;
}

export interface ReportRow {
  id: number;
  file_id: string;
  reason: string;
  time: number;
  resolved: number;
  status: ReportStatus;
  notes: string | null;
  updated_at: number | null;
}

export interface GeminiApiKeyRow {
  id: string;
  label: string | null;
  encrypted_key: string;
  masked_key: string;
  key_hash: string;
  enabled: number;
  cooldown_until: number;
  last_used_at: number;
  success_count: number;
  error_count: number;
  last_error: string | null;
  created_at: number;
}

export interface GeminiKeyRuntimeRow {
  key_hash: string;
  cooldown_until: number;
  last_used_at: number;
  success_count: number;
  error_count: number;
  last_error: string | null;
}

export interface ExtractSettingsRow {
  id: number;
  max_pdf_mb: number;
  concurrency: number;
  inline_threshold_mb: number;
  key_rr_cursor: number;
  daily_token_budget: number;
}

export interface GeminiKeyDailyUsageRow {
  key_hash: string;
  usage_date: string;
  prompt_tokens: number;
  output_tokens: number;
  total_tokens: number;
  requests_count: number;
  last_used_at: number;
}

export interface ExtractionFileRow {
  id: string;
  r2_key: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  access_token_hash: string;
  created_at: number;
  expires_at: number;
  status: 'active' | 'removed';
}

export interface BundleRow {
  id: string;
  delete_token_hash: string | null;
  file_count: number;
  total_bytes: number;
  created_at: number;
  status: BundleStatus;
  removed_reason: string | null;
}

export interface BundleItemRow {
  bundle_id: string;
  file_id: string;
  sort_order: number;
}
