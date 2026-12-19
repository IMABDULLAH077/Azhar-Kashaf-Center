import {
  GEMINI_MODEL_CONFIG,
  resolveModelOrder,
  type GeminiModelDefinition,
} from '../config/geminiModels';
import type { Env } from '../types';
import {
  containsNonLatinScript,
  normalizeEasternArabicDigits,
} from './arabicNormalization';
import {
  normalizeExtractedDocument,
  type NormalizedExtractedDoc,
  type RawGeminiExtractedDoc,
} from './extractionNormalizer';
import {
  loadActiveGeminiKeyPool,
  loadModelCooldownMap,
  pickRoundRobinKey,
  recordGeminiKeyCooldown,
  recordGeminiKeySuccess,
  type PooledGeminiKey,
  type TokenUsageCounts,
} from './geminiKeys';

export interface ExtractionAttemptOutcome {
  modelUsed: string;
  keyHashUsed: string;
  tokenUsage: TokenUsageCounts;
  durationMs: number;
  documents: NormalizedExtractedDoc[];
  attempts: Array<{ model: string; status: 'ok' | 'retry' | 'failed'; reason?: string }>;
}

export class GeminiExtractionError extends Error {
  statusCode: number;
  attempts: Array<{ model: string; status: 'ok' | 'retry' | 'failed'; reason?: string }>;
  constructor(
    message: string,
    statusCode = 502,
    attempts: Array<{ model: string; status: 'ok' | 'retry' | 'failed'; reason?: string }> = []
  ) {
    super(message);
    this.name = 'GeminiExtractionError';
    this.statusCode = statusCode;
    this.attempts = attempts;
  }
}

// Structured output JSON schema — kept in API generationConfig only, never duplicated in prompt text.
// Plain string types without enums or minLength/maxLength; validation runs in Worker/client.
const EXTRACTION_DOC_ITEM_PROPERTY_ORDER = [
  'page_number',
  'row_index',
  'is_arabic_document',
  'name',
  'given_name',
  'surname',
  'name_source',
  'original_script_name',
  'passport_number',
  'iqama_number',
  'national_id_number',
  'visa_number',
  'mrz_line1',
  'mrz_line2',
  'mrz_document_number',
  'nationality',
  'original_script_nationality',
  'unclear_fields',
  'confidence',
] as const;

const EXTRACTION_DOC_ITEM_SCHEMA = {
  type: 'object',
  propertyOrdering: EXTRACTION_DOC_ITEM_PROPERTY_ORDER,
  properties: {
    page_number: {
      type: 'integer',
      description: '1-based page number where this record appears.',
    },
    row_index: {
      type: 'integer',
      description: '0-based or 1-based SR / top-to-bottom row position inside the table (0 for single-card documents).',
    },
    is_arabic_document: {
      type: 'boolean',
      description: 'True if this document prints Arabic script or Eastern Arabic numerals (such as Saudi Iqama or Arabic ID cards); otherwise false.',
    },
    name: {
      type: 'string',
      pattern: "^[A-Za-z0-9 ,.'-]*$",
      description: 'Holder full name in English Latin letters (A-Z) ONLY, ordered as Given Name(s) first and Surname last (e.g. "ABDUL FARUK MONDAL", NEVER "MONDAL ABDUL FARUK"); empty string if unclear.',
    },
    given_name: {
      type: 'string',
      pattern: "^[A-Za-z0-9 ,.'-]*$",
      description: 'Holder given/first name(s) in English Latin letters (A-Z) ONLY, mapped strictly by field label (Given Name(s) / الاسم / নাম), never by visual position; empty string if not separate or unclear.',
    },
    surname: {
      type: 'string',
      pattern: "^[A-Za-z0-9 ,.'-]*$",
      description: 'Holder surname/family/last name in English Latin letters (A-Z) ONLY, mapped strictly by field label (Surname / اللقب / পদবি), never by visual position; empty string if not separate or unclear.',
    },
    name_source: {
      type: 'string',
      description: 'Must be one of "labelled", "mrz", or "inferred". Use "labelled" when explicit Given Name / Surname labels OR a clearly labelled full-name column (e.g. Passenger Name, Full Name, Name, الاسم) exists; "mrz" when read from passport MRZ; "inferred" ONLY when no name label or column exists.',
    },
    original_script_name: {
      type: 'string',
      description: 'Exact original Arabic (or non-English) holder name as printed on the document; empty string if none or unclear.',
    },
    passport_number: {
      type: 'string',
      description: 'Printed passport number transcribed accurately (convert Eastern Arabic digits to 0-9 or preserve exact digits/order); empty string if not visible or unclear.',
    },
    iqama_number: {
      type: 'string',
      description: 'Printed Iqama / Resident ID number transcribed accurately; empty string if not visible or unclear.',
    },
    national_id_number: {
      type: 'string',
      description: 'Printed National ID / CNIC / Emirates ID number transcribed accurately; empty string if not visible or unclear.',
    },
    visa_number: {
      type: 'string',
      description: 'Printed visa number transcribed accurately; empty string if not visible or unclear.',
    },
    mrz_line1: {
      type: 'string',
      description: 'First line of passport MRZ (starting with P<) verbatim ONLY if this is a passport with clearly readable MRZ; otherwise empty string "".',
    },
    mrz_line2: {
      type: 'string',
      description: 'Second line of passport MRZ (44 chars) verbatim ONLY if this is a passport with clearly readable MRZ; otherwise empty string "".',
    },
    mrz_document_number: {
      type: 'string',
      description: 'Passport document number read from the passport MRZ line 2 ONLY if clearly readable; otherwise empty string "".',
    },
    nationality: {
      type: 'string',
      pattern: "^[A-Za-z0-9 ,.'()-]*$",
      description: 'Nationality in English Latin letters only (e.g. Saudi, Indian, Bangladeshi, Yemeni, Afghan). Copy English/Latin text if printed, otherwise transliterate/translate to English.',
    },
    original_script_nationality: {
      type: 'string',
      description: 'Exact original Arabic (or non-English) nationality / الجنسية text as printed; empty string if not visible or unclear.',
    },
    unclear_fields: {
      type: 'array',
      items: { type: 'string' },
      description: 'Any field names ("name", "id_number", "nationality") that are blurry, obstructed, cut off, or too unclear to read confidently without guessing.',
    },
    confidence: {
      type: 'number',
      description: 'Extraction confidence between 0 and 1.',
    },
  },
  required: [
    'is_arabic_document',
    'name',
    'original_script_name',
    'passport_number',
    'iqama_number',
    'national_id_number',
    'visa_number',
    'nationality',
    'original_script_nationality',
    'unclear_fields',
  ],
} as const;

const EXTRACTION_RESPONSE_JSON_SCHEMA = {
  type: 'object',
  properties: {
    documents: {
      type: 'array',
      description: 'Extracted identity records from this single document, image, page, or table.',
      items: EXTRACTION_DOC_ITEM_SCHEMA,
    },
  },
  required: ['documents'],
} as const;

const EXTRACTION_RULES = [
  '1. READ ACCURATELY WITHOUT GUESSING: Transcribe every visible character accurately. NEVER guess, hallucinate, or invent unclear or obscured characters. If any value (name, ID number, nationality) is blurry, cut off, or unclear, return empty string "" for that field and add "name", "id_number", or "nationality" to unclear_fields.',
  '2. ARABIC, ENGLISH & MIXED DOCUMENTS: Copy names and numbers exactly as printed. Do not translate, do not transliterate, and do not force Arabic and English names to match—if a name appears in both Arabic and English for the same person, return the English version in "name" and the exact Arabic version in "original_script_name". Return ALL values (name, given_name, surname, nationality, ID numbers) in English Latin letters (A-Z) and ASCII digits (0-9). Nationality must be the English country adjective or country name (e.g. Saudi, Indian, Bangladeshi, Yemeni, Afghan).',
  '3. HOLDER NAME & GIVEN-NAME-FIRST ORDER: Extract ONLY the person/holder name. When separate Given Name and Surname labels exist (Surname / Given Name(s) / الاسم / اللقب / নাম / পদবি), map strictly by label and output "<Given Name(s)> <Surname>". When a document or table prints a single full-name column (e.g. Passenger Name, Full Name), keep the name exactly as printed—do NOT reorder it blindly—and set name_source to "labelled". On passports with MRZ (SURNAME<<GIVEN<NAMES), the part before "<<" is surname and after "<<" is given name(s) (name_source: "mrz"). Use name_source: "inferred" ONLY when no name label or column exists. Never pick sponsor/employer, profession, religion, city, or document headers.',
  '4. ID NUMBERS, DIGITS & PASSPORT MRZ CROSS-CHECK: Place each printed ID number in its matching field (Passport -> passport_number; Iqama/Resident ID -> iqama_number; National ID/CNIC/Emirates ID -> national_id_number; Visa -> visa_number), never confusing dates with ID numbers. Convert Arabic-Indic / Eastern Arabic / Persian / Bengali digits to ASCII 0-9 for ID numbers only, keeping exact left-to-right digit order and full length. For passports ONLY, if two clear ICAO MRZ lines are printed and individually legible, transcribe mrz_line1, mrz_line2, and mrz_document_number verbatim; otherwise leave them blank ("").',
  '5. PASSENGER TABLES, SKIPPING NON-PASSENGER TABLES & ROW ORDER: Detect passenger/person manifest tables (headers like SR, Passenger Name, Identity # / Iqama / ID, Nationality) in PDFs, spreadsheets, CSVs, and Word docs. Skip non-passenger tables such as driver tables (Driver Name, Mobile, Iqama, Vehicle) and date/destination/summary tables. If a page has no passenger rows, return an empty documents array [] for that page. Return rows in exact top-to-bottom order of the table. Do not sort. Do not merge or drop rows. Set page_number (1-based) and row_index (SR number or 1-based row position) on every row.',
];

const EXTRACTION_PROMPT = [
  'You are an accurate travel and identity document OCR extractor.',
  'Inspect this single uploaded image, document page, or text table and extract the identity fields according to these strict rules:',
  ...EXTRACTION_RULES,
].join('\n');

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function decodeTextBytesSmart(bytes: Uint8Array): string {
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes);
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }

  // Detect BOM-less UTF-16LE (common in Windows/Excel Arabic text exports)
  if (bytes.byteLength >= 4 && bytes.byteLength % 2 === 0) {
    const samplePairs = Math.min(80, Math.floor(bytes.byteLength / 2));
    let utf16LikePairs = 0;
    for (let i = 0; i < samplePairs * 2; i += 2) {
      if ((bytes[i + 1] === 0x00 || bytes[i + 1] === 0x06) && bytes[i] !== 0x00) {
        utf16LikePairs += 1;
      }
    }
    if (utf16LikePairs >= samplePairs * 0.45) {
      try {
        return new TextDecoder('utf-16le').decode(bytes);
      } catch {
        // Fall through
      }
    }
  }

  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('windows-1256').decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
}

export function encodeUint8ToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(bytes.byteLength, i + CHUNK));
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''));
}

function stripMarkdownFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    return trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  return trimmed;
}

function parseGeminiDocumentsJson(rawText: string): RawGeminiExtractedDoc[] | null {
  const cleaned = stripMarkdownFences(rawText);
  if (!cleaned) return null;

  try {
    const parsed = JSON.parse(cleaned) as { documents?: unknown } | RawGeminiExtractedDoc[];
    if (Array.isArray(parsed)) {
      return parsed;
    }
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.documents)) {
      return parsed.documents as RawGeminiExtractedDoc[];
    }
    return null;
  } catch {
    return null;
  }
}

async function uploadToGeminiFilesApi(params: {
  apiKey: string;
  mimeType: string;
  displayName: string;
  sizeBytes: number;
  streamOrBytes: ReadableStream<Uint8Array> | Uint8Array;
  fetchImpl: typeof fetch;
}): Promise<{ fileName: string; fileUri: string }> {
  const { apiKey, mimeType, displayName, sizeBytes, streamOrBytes, fetchImpl } = params;
  const baseUrl = GEMINI_MODEL_CONFIG.apiBaseUrl;
  const apiVer = GEMINI_MODEL_CONFIG.apiVersion;

  const startRes = await fetchImpl(`${baseUrl}/upload/${apiVer}/files`, {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(sizeBytes),
      'X-Goog-Upload-Header-Content-Type': mimeType,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { displayName: displayName.slice(0, 120) } }),
    signal: AbortSignal.timeout(GEMINI_MODEL_CONFIG.requestTimeoutMs),
  });

  if (!startRes.ok) {
    const errText = await startRes.text().catch(() => '');
    const err = new Error(`Files API start failed (${startRes.status}): ${errText.slice(0, 180)}`);
    (err as Error & { status?: number }).status = startRes.status;
    throw err;
  }

  const uploadUrl = startRes.headers.get('x-goog-upload-url');
  if (!uploadUrl) {
    throw new Error('Files API did not return an upload URL.');
  }

  const bodyPayload =
    streamOrBytes instanceof Uint8Array
      ? (streamOrBytes.slice().buffer as ArrayBuffer)
      : streamOrBytes;

  const uploadRes = await fetchImpl(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Length': String(sizeBytes),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize',
    },
    body: bodyPayload,
    signal: AbortSignal.timeout(GEMINI_MODEL_CONFIG.filesUploadTimeoutMs),
  });

  if (!uploadRes.ok) {
    const errText = await uploadRes.text().catch(() => '');
    const err = new Error(`Files API upload failed (${uploadRes.status}): ${errText.slice(0, 180)}`);
    (err as Error & { status?: number }).status = uploadRes.status;
    throw err;
  }

  const meta = (await uploadRes.json()) as {
    file?: { name?: string; uri?: string; state?: string };
  };
  const fileName = meta.file?.name;
  const fileUri = meta.file?.uri;
  if (!fileName || !fileUri) {
    throw new Error('Files API upload response missing file metadata.');
  }

  let state = meta.file?.state ?? 'ACTIVE';
  for (let i = 0; i < GEMINI_MODEL_CONFIG.filesPollMaxAttempts && state === 'PROCESSING'; i++) {
    await sleep(GEMINI_MODEL_CONFIG.filesPollIntervalMs);
    const pollRes = await fetchImpl(`${baseUrl}/${apiVer}/${fileName}`, {
      method: 'GET',
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(GEMINI_MODEL_CONFIG.requestTimeoutMs),
    });
    if (!pollRes.ok) break;
    const pollData = (await pollRes.json()) as { state?: string };
    state = pollData.state ?? state;
    if (state === 'FAILED') {
      throw new Error('Gemini Files API processing failed for this document.');
    }
  }

  if (state === 'PROCESSING') {
    throw new Error('Gemini Files API processing timed out.');
  }

  return { fileName, fileUri };
}

async function deleteGeminiUploadedFile(params: {
  apiKey: string;
  fileName: string;
  fetchImpl: typeof fetch;
}): Promise<void> {
  const { apiKey, fileName, fetchImpl } = params;
  await fetchImpl(`${GEMINI_MODEL_CONFIG.apiBaseUrl}/${GEMINI_MODEL_CONFIG.apiVersion}/${fileName}`, {
    method: 'DELETE',
    headers: { 'x-goog-api-key': apiKey },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {});
}

interface ClassifiedGeminiFailure {
  isQuotaOrRate: boolean;
  isPerModelLimit: boolean;
  retryDelayMs: number | null;
  isRetryable: boolean;
  message: string;
}

function parseRetryDelayFromErrorBody(bodyText: string): {
  retryDelayMs: number | null;
  isDailyQuota: boolean;
} {
  let retryDelayMs: number | null = null;
  let isDailyQuota = false;

  try {
    const parsed = JSON.parse(bodyText) as {
      error?: {
        message?: string;
        details?: Array<{
          retryDelay?: string;
          violations?: Array<{ quotaId?: string }>;
        }>;
      };
    };
    for (const detail of parsed?.error?.details ?? []) {
      if (typeof detail.retryDelay === 'string') {
        const m = detail.retryDelay.match(/(\d+(?:\.\d+)?)s/i);
        if (m) {
          retryDelayMs = Math.ceil(parseFloat(m[1]) * 1000);
        }
      }
      for (const v of detail.violations ?? []) {
        const qid = (v.quotaId ?? '').toLowerCase();
        if (qid.includes('perday') || qid.includes('free_tier')) {
          isDailyQuota = true;
        }
      }
    }
  } catch {
    // Fallback to regex matching below for plain/partial error payloads.
  }

  if (retryDelayMs === null) {
    const match =
      bodyText.match(/retryDelay["']?\s*:\s*["'](\d+(?:\.\d+)?)s["']/i) ??
      bodyText.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
    if (match) {
      retryDelayMs = Math.ceil(parseFloat(match[1]) * 1000);
    }
  }

  const lower = bodyText.toLowerCase();
  if (lower.includes('perday') || lower.includes('free_tier_requests')) {
    isDailyQuota = true;
  }

  return { retryDelayMs, isDailyQuota };
}

function classifyGeminiHttpFailure(status: number, bodyText: string): ClassifiedGeminiFailure {
  const lower = bodyText.toLowerCase();
  if (
    status === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota') ||
    lower.includes('rate limit')
  ) {
    const { retryDelayMs, isDailyQuota } = parseRetryDelayFromErrorBody(bodyText);
    let cooldownMs: number | null = null;
    if (retryDelayMs !== null) {
      cooldownMs =
        isDailyQuota || retryDelayMs > 300_000
          ? Math.min(Math.max(retryDelayMs, 120_000), 30 * 60_000)
          : Math.max(15_000, Math.min(retryDelayMs, 120_000));
    }

    return {
      isQuotaOrRate: true,
      isPerModelLimit: true,
      retryDelayMs: cooldownMs,
      isRetryable: true,
      message: isDailyQuota ? `Daily model quota reached (${status})` : `Rate/quota limit (${status})`,
    };
  }
  if (status === 401 || status === 403 || lower.includes('api_key_invalid')) {
    return {
      isQuotaOrRate: true,
      isPerModelLimit: false,
      retryDelayMs: null,
      isRetryable: true,
      message: `API key rejected (${status})`,
    };
  }
  if (status === 408 || status === 500 || status === 502 || status === 503 || status === 504) {
    return {
      isQuotaOrRate: false,
      isPerModelLimit: false,
      retryDelayMs: null,
      isRetryable: true,
      message: `Model busy or unavailable (${status})`,
    };
  }
  return {
    isQuotaOrRate: false,
    isPerModelLimit: false,
    retryDelayMs: null,
    isRetryable: false,
    message: `Gemini request failed (${status})`,
  };
}

function normalizeDocumentsOrEmpty(rawDocs: RawGeminiExtractedDoc[]): NormalizedExtractedDoc[] {
  return rawDocs.length > 0 ? rawDocs.map((d) => normalizeExtractedDocument(d)) : [];
}

function buildGenerationConfigForModel(
  model: GeminiModelDefinition,
  responseJsonSchema: unknown
): Record<string, unknown> {
  const isGemini25 = model.id.startsWith('gemini-2.5');
  if (isGemini25) {
    return {
      temperature: 0,
      thinkingConfig: {
        thinkingBudget: 0,
      },
      responseMimeType: 'application/json',
      responseJsonSchema,
    };
  }
  // Gemini 3 family: keep temperature at default (1.0), use thinkingLevel ("minimal" / "low")
  return {
    thinkingConfig: {
      thinkingLevel: model.thinkingLevel,
    },
    responseMimeType: 'application/json',
    responseJsonSchema,
  };
}

function computeRetryBackoffWithJitterMs(attemptIdx: number): number {
  const baseMs = GEMINI_MODEL_CONFIG.baseBackoffMs * Math.pow(2, attemptIdx);
  const jitterFactor = 0.1 + Math.random() * 0.2; // 10% to 30% jitter
  return Math.round(baseMs * (1 + jitterFactor));
}

async function runGeminiStructuredGeneration<TParsed>(params: {
  env: Env;
  requestedModel?: string | null;
  allowFallback?: boolean;
  excludeModels?: string[];
  fetchImpl: typeof fetch;
  sleepImpl: (ms: number) => Promise<void>;
  responseJsonSchema: unknown;
  buildParts: (activeKey: PooledGeminiKey, model: GeminiModelDefinition) => Promise<Array<Record<string, unknown>>>;
  parseTextResponse: (rawText: string) => TParsed | null;
}): Promise<{
  modelUsed: string;
  keyHashUsed: string;
  tokenUsage: TokenUsageCounts;
  durationMs: number;
  attempts: Array<{ model: string; status: 'ok' | 'retry' | 'failed'; reason?: string }>;
  parsed: TParsed;
}> {
  const {
    env,
    requestedModel,
    allowFallback = false,
    excludeModels = [],
    fetchImpl,
    sleepImpl,
    responseJsonSchema,
    buildParts,
    parseTextResponse,
  } = params;

  const modelResolution = resolveModelOrder({
    requestedModel,
    allowFallback,
    excludeModels,
  });
  if (!modelResolution.ok) {
    throw new GeminiExtractionError(modelResolution.error, 400);
  }

  const keyPool = await loadActiveGeminiKeyPool(env);
  if (keyPool.length === 0) {
    throw new GeminiExtractionError(
      'No Gemini API keys are configured. Add at least one API key in the Admin Dashboard.',
      503
    );
  }

  const modelCooldownMap = await loadModelCooldownMap(env.DB);
  const startedAt = Date.now();
  const attempts: Array<{ model: string; status: 'ok' | 'retry' | 'failed'; reason?: string }> = [];

  let lastErrorMessage = 'Extraction failed across all attempted models.';
  let lastStatusCode = 502;

  for (const model of modelResolution.models) {
    const maxAttemptsForModel = Math.max(1 + GEMINI_MODEL_CONFIG.maxRetriesPerModel, 4);
    const excludedKeyHashesForAttempt = new Set<string>();

    for (let attemptIdx = 0; attemptIdx < maxAttemptsForModel; attemptIdx++) {
      const picked = await pickRoundRobinKey({
        pool: keyPool,
        db: env.DB,
        modelId: model.id,
        modelCooldownMap,
        excludedKeyHashes: excludedKeyHashesForAttempt,
      });

      if (!picked.ok) {
        if (picked.reason === 'all_cooldown') {
          lastErrorMessage = `All Gemini API keys are temporarily rate-limited. Try again in ${picked.retryAfterSeconds}s.`;
          lastStatusCode = 429;
          attempts.push({ model: model.id, status: 'failed', reason: lastErrorMessage });
          break;
        }
        throw new GeminiExtractionError('No Gemini API keys available.', 503, attempts);
      }

      const activeKey = picked.key;

      try {
        const parts = await buildParts(activeKey, model);
        const url = `${GEMINI_MODEL_CONFIG.apiBaseUrl}/${GEMINI_MODEL_CONFIG.apiVersion}/models/${encodeURIComponent(
          model.id
        )}:generateContent`;

        const response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': activeKey.apiKey,
          },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts,
              },
            ],
            generationConfig: buildGenerationConfigForModel(model, responseJsonSchema),
          }),
          signal: AbortSignal.timeout(GEMINI_MODEL_CONFIG.requestTimeoutMs),
        });

        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          const classified = classifyGeminiHttpFailure(response.status, errText);
          lastErrorMessage = classified.message;
          lastStatusCode = response.status === 429 ? 429 : 502;

          if (classified.isQuotaOrRate) {
            excludedKeyHashesForAttempt.add(activeKey.keyHash);
            await recordGeminiKeyCooldown({
              db: env.DB,
              key: activeKey,
              cooldownMs: classified.retryDelayMs ?? GEMINI_MODEL_CONFIG.keyCooldownMs,
              errorMessage: classified.message,
              ...(classified.isPerModelLimit ? { modelId: model.id, modelCooldownMap } : {}),
            });
          }

          if (attemptIdx + 1 < maxAttemptsForModel && classified.isRetryable) {
            attempts.push({ model: model.id, status: 'retry', reason: classified.message });
            if (!classified.isQuotaOrRate) {
              await sleepImpl(computeRetryBackoffWithJitterMs(attemptIdx));
            }
            continue;
          }

          attempts.push({ model: model.id, status: 'failed', reason: classified.message });
          break;
        }

        const payload = (await response.json().catch(() => null)) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          usageMetadata?: {
            promptTokenCount?: number;
            candidatesTokenCount?: number;
            totalTokenCount?: number;
          };
        } | null;

        const textParts = (payload?.candidates?.[0]?.content?.parts ?? [])
          .map((p) => p.text ?? '')
          .join('');
        const parsed = parseTextResponse(textParts);

        if (!parsed) {
          lastErrorMessage = 'Model returned empty or invalid JSON response.';
          lastStatusCode = 502;
          if (attemptIdx + 1 < maxAttemptsForModel) {
            attempts.push({ model: model.id, status: 'retry', reason: lastErrorMessage });
            await sleepImpl(computeRetryBackoffWithJitterMs(attemptIdx));
            continue;
          }
          attempts.push({ model: model.id, status: 'failed', reason: lastErrorMessage });
          break;
        }

        const promptTokens = Math.max(0, Math.floor(payload?.usageMetadata?.promptTokenCount ?? 0));
        const outputTokens = Math.max(0, Math.floor(payload?.usageMetadata?.candidatesTokenCount ?? 0));
        const totalTokens = Math.max(
          0,
          Math.floor(payload?.usageMetadata?.totalTokenCount ?? promptTokens + outputTokens)
        );
        const tokenUsage: TokenUsageCounts = {
          promptTokens,
          outputTokens,
          totalTokens,
        };

        await recordGeminiKeySuccess(env.DB, activeKey, Date.now(), tokenUsage);

        attempts.push({ model: model.id, status: 'ok' });
        return {
          modelUsed: model.id,
          keyHashUsed: activeKey.keyHash,
          tokenUsage,
          durationMs: Math.max(1, Date.now() - startedAt),
          attempts,
          parsed,
        };
      } catch (err) {
        const statusProp = (err as Error & { status?: number })?.status;
        const msg = err instanceof Error ? err.message : 'Network/timeout error calling Gemini';
        const isRate = statusProp === 429 || msg.toLowerCase().includes('429');
        if (isRate) {
          excludedKeyHashesForAttempt.add(activeKey.keyHash);
          await recordGeminiKeyCooldown({
            db: env.DB,
            key: activeKey,
            cooldownMs: GEMINI_MODEL_CONFIG.keyCooldownMs,
            errorMessage: msg,
            modelId: model.id,
            modelCooldownMap,
          });
        }

        lastErrorMessage = msg;
        lastStatusCode = isRate ? 429 : 504;

        if (attemptIdx + 1 < maxAttemptsForModel) {
          attempts.push({ model: model.id, status: 'retry', reason: msg.slice(0, 120) });
          await sleepImpl(computeRetryBackoffWithJitterMs(attemptIdx));
          continue;
        }

        attempts.push({ model: model.id, status: 'failed', reason: msg.slice(0, 120) });
        break;
      }
    }
  }

  throw new GeminiExtractionError(lastErrorMessage, lastStatusCode, attempts);
}

/**
 * Runs a single structured-output Gemini extraction across the configured model priority
 * and API key pool with minimal thinking latency, exponential backoff, per-model cooldown
 * rotation, and fallback support.
 */
export async function extractDocumentWithGemini(params: {
  env: Env;
  mimeType: string;
  displayName: string;
  sizeBytes: number;
  inlineThresholdBytes: number;
  loadBytes: () => Promise<Uint8Array>;
  openStream: () => Promise<ReadableStream<Uint8Array>>;
  requestedModel?: string | null;
  allowFallback?: boolean;
  excludeModels?: string[];
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}): Promise<ExtractionAttemptOutcome> {
  const {
    env,
    mimeType,
    displayName,
    sizeBytes,
    inlineThresholdBytes,
    loadBytes,
    openStream,
    requestedModel,
    allowFallback = false,
    excludeModels = [],
    fetchImpl = fetch,
    sleepImpl = sleep,
  } = params;

  const uploadedFilesByKeyHash = new Map<string, { apiKey: string; fileName: string; fileUri: string }>();
  let cachedInlineBase64: string | null = null;
  let cachedPlainText: string | null = null;

  const isPlainText = mimeType === 'text/plain';
  const useInline = !isPlainText && sizeBytes <= inlineThresholdBytes;

  try {
    if (isPlainText) {
      cachedPlainText = decodeTextBytesSmart(await loadBytes());
    } else if (useInline) {
      cachedInlineBase64 = encodeUint8ToBase64(await loadBytes());
    }

    const buildMediaPart = async (activeKey: PooledGeminiKey): Promise<Record<string, unknown>> => {
      if (isPlainText) {
        return { text: `DOCUMENT CONTENT (${displayName}):\n${cachedPlainText ?? ''}` };
      }
      if (useInline) {
        return {
          inlineData: {
            mimeType,
            data: cachedInlineBase64,
          },
          ...(mimeType === 'application/pdf'
            ? { mediaResolution: { level: 'MEDIA_RESOLUTION_MEDIUM' } }
            : {}),
        };
      }
      let uploaded = uploadedFilesByKeyHash.get(activeKey.keyHash);
      if (!uploaded) {
        const stream = await openStream();
        const res = await uploadToGeminiFilesApi({
          apiKey: activeKey.apiKey,
          mimeType,
          displayName,
          sizeBytes,
          streamOrBytes: stream,
          fetchImpl,
        });
        uploaded = { apiKey: activeKey.apiKey, ...res };
        uploadedFilesByKeyHash.set(activeKey.keyHash, uploaded);
      }
      return {
        fileData: {
          mimeType,
          fileUri: uploaded.fileUri,
        },
        ...(mimeType === 'application/pdf'
          ? { mediaResolution: { level: 'MEDIA_RESOLUTION_MEDIUM' } }
          : {}),
      };
    };

    const outcome = await runGeminiStructuredGeneration<RawGeminiExtractedDoc[]>({
      env,
      requestedModel,
      allowFallback,
      excludeModels,
      fetchImpl,
      sleepImpl,
      responseJsonSchema: EXTRACTION_RESPONSE_JSON_SCHEMA,
      buildParts: async (activeKey) => [{ text: EXTRACTION_PROMPT }, await buildMediaPart(activeKey)],
      parseTextResponse: parseGeminiDocumentsJson,
    });

    // Layer 3 validation: if any output field (name, given_name, surname, nationality, ID)
    // contains non-Latin script characters, retry ONCE with a focused Latin-conversion prompt.
    const nonLatinValues: string[] = [];
    for (const doc of outcome.parsed) {
      for (const field of [
        doc.name,
        doc.given_name,
        doc.surname,
        doc.nationality,
        doc.passport_number,
        doc.iqama_number,
        doc.national_id_number,
        doc.visa_number,
      ]) {
        if (typeof field === 'string' && containsNonLatinScript(field)) {
          nonLatinValues.push(field.trim());
        }
      }
    }

    let finalDocs = outcome.parsed;
    let totalTokenUsage = outcome.tokenUsage;
    let totalDurationMs = outcome.durationMs;
    const allAttempts = [...outcome.attempts];

    if (nonLatinValues.length > 0) {
      const retryPrompt = [
        EXTRACTION_PROMPT,
        '',
        `CRITICAL CORRECTION: Your previous output contained non-Latin characters: ${JSON.stringify(
          nonLatinValues.slice(0, 6)
        )}.`,
        'Convert this to English Latin letters (A-Z) and ASCII digits (0-9) only, copying the document\'s MRZ/English line verbatim if present. Never return Arabic, Urdu, Bangla, or Hindi characters in name, given_name, surname, nationality, or ID numbers.',
      ].join('\n');

      try {
        const retryOutcome = await runGeminiStructuredGeneration<RawGeminiExtractedDoc[]>({
          env,
          requestedModel: outcome.modelUsed,
          allowFallback: false,
          excludeModels,
          fetchImpl,
          sleepImpl,
          responseJsonSchema: EXTRACTION_RESPONSE_JSON_SCHEMA,
          buildParts: async (activeKey) => [{ text: retryPrompt }, await buildMediaPart(activeKey)],
          parseTextResponse: parseGeminiDocumentsJson,
        });
        if (retryOutcome.parsed.length > 0) {
          finalDocs = retryOutcome.parsed;
        }
        totalTokenUsage = {
          promptTokens: totalTokenUsage.promptTokens + retryOutcome.tokenUsage.promptTokens,
          outputTokens: totalTokenUsage.outputTokens + retryOutcome.tokenUsage.outputTokens,
          totalTokens: totalTokenUsage.totalTokens + retryOutcome.tokenUsage.totalTokens,
        };
        totalDurationMs += retryOutcome.durationMs;
        allAttempts.push(...retryOutcome.attempts);
      } catch {
        // If retry fails, fall through to code-level transliteration in normalizeExtractedDocument
      }
    }

    return {
      modelUsed: outcome.modelUsed,
      keyHashUsed: outcome.keyHashUsed,
      tokenUsage: totalTokenUsage,
      durationMs: totalDurationMs,
      documents: normalizeDocumentsOrEmpty(finalDocs),
      attempts: allAttempts,
    };
  } finally {
    await Promise.all(
      Array.from(uploadedFilesByKeyHash.values()).map((u) =>
        deleteGeminiUploadedFile({ apiKey: u.apiKey, fileName: u.fileName, fetchImpl })
      )
    );
  }
}
