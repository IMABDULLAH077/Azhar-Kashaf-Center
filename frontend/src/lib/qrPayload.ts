import QRCode, { type QRCode as QRCodeData, type QRCodeSegment } from 'qrcode';

export type QrErrorCorrection = 'L' | 'M' | 'Q' | 'H';

/**
 * ISO/IEC 18004 Alphanumeric mode character set (45 characters):
 * A-Z, 0-9, space, $, %, *, +, -, ., /, :
 */
export const QR_ALPHANUMERIC_RE = /^[A-Z0-9 $%*+\-./:]+$/;

const DEFAULT_OWN_HOSTS = ['azhar-kashaf-center.captain-kashaf-worker.workers.dev'];
const OWN_SHORT_PATH_RE = /^\/[fp]\/[A-Za-z0-9_-]{4,24}$/i;
const UTF8_ENCODER = new TextEncoder();

function getConfiguredOwnHost(): string | null {
  try {
    const apiUrl = (
      import.meta as unknown as { env?: Record<string, string | undefined> }
    ).env?.VITE_API_URL;
    if (!apiUrl) return null;
    return new URL(apiUrl).host.toLowerCase();
  } catch {
    return null;
  }
}

function buildOwnHostSet(extraHosts?: string[]): Set<string> {
  const hosts = new Set<string>(DEFAULT_OWN_HOSTS);
  const envHost = getConfiguredOwnHost();
  if (envHost) {
    hosts.add(envHost);
    try {
      hosts.add(new URL(`https://${envHost}`).hostname.toLowerCase());
    } catch {
      // ignore invalid host
    }
  }
  if (extraHosts) {
    for (const h of extraHosts) {
      const clean = h.trim().toLowerCase();
      if (clean) hosts.add(clean);
    }
  }
  return hosts;
}

export interface QrSegmentInfo {
  mode: 'Numeric' | 'Alphanumeric' | 'Byte' | 'Kanji';
  length: number;
  dataBits: number;
  totalSegmentBits: number;
}

export type QrPayloadStrategy =
  | 'own_short_link_alphanumeric'
  | 'external_url_mixed'
  | 'external_url_alphanumeric'
  | 'external_url_untouched'
  | 'plain_text';

export interface BuiltQrPayload {
  originalInput: string;
  payload: string;
  strategy: QrPayloadStrategy;
  errorCorrection: QrErrorCorrection;
  version: number;
  moduleCount: number;
  mode: 'Alphanumeric' | 'Mixed' | 'Byte' | 'Numeric' | 'Kanji';
  totalBits: number;
  segments: QrSegmentInfo[];
  qr: QRCodeData;
}

function summarizeQr(qr: QRCodeData): {
  mode: BuiltQrPayload['mode'];
  totalBits: number;
  segments: QrSegmentInfo[];
} {
  const versionBucket = qr.version <= 9 ? 0 : qr.version <= 26 ? 1 : 2;
  let totalBits = 0;
  const segments: QrSegmentInfo[] = qr.segments.map((seg) => {
    const modeId = seg.mode.id;
    const ccBits = seg.mode.ccBits[versionBucket] ?? 8;
    const dataBits = seg.getBitsLength();
    const segBits = 4 + ccBits + dataBits;
    totalBits += segBits;
    return {
      mode: modeId,
      length: seg.getLength(),
      dataBits,
      totalSegmentBits: segBits,
    };
  });

  const uniqueModes = new Set(segments.map((s) => s.mode));
  let mode: BuiltQrPayload['mode'] = 'Byte';
  if (uniqueModes.size === 1) {
    mode = segments[0]?.mode ?? 'Byte';
  } else if (uniqueModes.size > 1) {
    mode = 'Mixed';
  }

  return { mode, totalBits, segments };
}

function isBetterQr(candidate: QRCodeData, baseline: QRCodeData): boolean {
  if (candidate.version !== baseline.version) {
    return candidate.version < baseline.version;
  }
  return summarizeQr(candidate).totalBits < summarizeQr(baseline).totalBits;
}

/**
 * Shared QR payload builder used by every QR flow:
 * - Own short links (/f/:id or /p/:id on our Worker host): builds fully uppercased
 *   `HTTPS://<HOST><PATH>`, asserts ISO alphanumeric-mode regex compliance, and
 *   encodes explicitly in `alphanumeric` mode without forcing a version.
 * - Pasted external URLs (http/https): parses with URL API, never alters path or query,
 *   skips optimization if username/password is present, otherwise tests mixed segments
 *   (`alphanumeric` uppercased `HTTPS://HOST/` + `byte` rest) against untouched string
 *   and chooses whichever produces the smaller version or fewer bits.
 * - Plain text / everything else: encoded untouched.
 */
export function buildQrPayload(
  rawInput: string,
  options?: {
    errorCorrection?: QrErrorCorrection;
    ownHosts?: string[];
  }
): BuiltQrPayload {
  const ecl: QrErrorCorrection = options?.errorCorrection ?? 'M';
  const trimmed = rawInput.trim();
  const ownHosts = buildOwnHostSet(options?.ownHosts);

  let parsed: URL | null = null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      parsed = new URL(trimmed);
    } catch {
      parsed = null;
    }
  }

  if (parsed) {
    const protocolLower = parsed.protocol.toLowerCase();
    if (protocolLower === 'http:' || protocolLower === 'https:') {
      const hasUserInfo = Boolean(parsed.username || parsed.password);
      const isOwnHost =
        ownHosts.has(parsed.host.toLowerCase()) || ownHosts.has(parsed.hostname.toLowerCase());

      // 1. Own short links -> full uppercase alphanumeric payload
      if (
        !hasUserInfo &&
        isOwnHost &&
        !parsed.search &&
        !parsed.hash &&
        OWN_SHORT_PATH_RE.test(parsed.pathname)
      ) {
        const upperUrl = `${parsed.protocol.toUpperCase()}//${parsed.host.toUpperCase()}${parsed.pathname.toUpperCase()}`;
        if (!QR_ALPHANUMERIC_RE.test(upperUrl)) {
          throw new Error(
            `Short link payload contains non-alphanumeric QR characters: ${upperUrl}`
          );
        }
        const segments: QRCodeSegment[] = [{ data: upperUrl, mode: 'alphanumeric' }];
        const qr = QRCode.create(segments, { errorCorrectionLevel: ecl });
        const summary = summarizeQr(qr);
        return {
          originalInput: rawInput,
          payload: upperUrl,
          strategy: 'own_short_link_alphanumeric',
          errorCorrection: ecl,
          version: qr.version,
          moduleCount: qr.modules.size,
          ...summary,
          qr,
        };
      }

      // 2. Pasted external link without userinfo -> try uppercased HTTPS://HOST/ + untouched rest
      const originMatch = trimmed.match(/^(https?:\/\/)([^/?#]+)(.*)$/i);
      if (!hasUserInfo && originMatch && !originMatch[2].includes('@')) {
        const rawRest = originMatch[3];
        const hasLeadingSlash = rawRest.startsWith('/');
        const upperPrefix = `${parsed.protocol.toUpperCase()}//${parsed.host.toUpperCase()}${
          hasLeadingSlash ? '/' : ''
        }`;
        const restAfterSlash = hasLeadingSlash ? rawRest.slice(1) : rawRest;

        if (QR_ALPHANUMERIC_RE.test(upperPrefix)) {
          const qrUntouched = QRCode.create(trimmed, { errorCorrectionLevel: ecl });

          const candidatePayload = `${upperPrefix}${restAfterSlash}`;
          let candidateSegments: QRCodeSegment[];
          let candidateStrategy: QrPayloadStrategy;

          if (!restAfterSlash || QR_ALPHANUMERIC_RE.test(restAfterSlash)) {
            candidateSegments = [{ data: candidatePayload, mode: 'alphanumeric' }];
            candidateStrategy = 'external_url_alphanumeric';
          } else {
            candidateSegments = [
              { data: upperPrefix, mode: 'alphanumeric' },
              { data: UTF8_ENCODER.encode(restAfterSlash), mode: 'byte' },
            ];
            candidateStrategy = 'external_url_mixed';
          }

          const qrCandidate = QRCode.create(candidateSegments, { errorCorrectionLevel: ecl });
          if (isBetterQr(qrCandidate, qrUntouched)) {
            const summary = summarizeQr(qrCandidate);
            return {
              originalInput: rawInput,
              payload: candidatePayload,
              strategy: candidateStrategy,
              errorCorrection: ecl,
              version: qrCandidate.version,
              moduleCount: qrCandidate.modules.size,
              ...summary,
              qr: qrCandidate,
            };
          }

          const origSummary = summarizeQr(qrUntouched);
          return {
            originalInput: rawInput,
            payload: trimmed,
            strategy: 'external_url_untouched',
            errorCorrection: ecl,
            version: qrUntouched.version,
            moduleCount: qrUntouched.modules.size,
            ...origSummary,
            qr: qrUntouched,
          };
        }
      }

      // 3. External URL with userinfo or non-alphanumeric authority -> keep untouched
      const qrUntouched = QRCode.create(rawInput, { errorCorrectionLevel: ecl });
      const origSummary = summarizeQr(qrUntouched);
      return {
        originalInput: rawInput,
        payload: rawInput,
        strategy: 'external_url_untouched',
        errorCorrection: ecl,
        version: qrUntouched.version,
        moduleCount: qrUntouched.modules.size,
        ...origSummary,
        qr: qrUntouched,
      };
    }
  }

  // 4. Plain text or non-HTTP scheme -> untouched
  const qrPlain = QRCode.create(rawInput, { errorCorrectionLevel: ecl });
  const plainSummary = summarizeQr(qrPlain);
  return {
    originalInput: rawInput,
    payload: rawInput,
    strategy: 'plain_text',
    errorCorrection: ecl,
    version: qrPlain.version,
    moduleCount: qrPlain.modules.size,
    ...plainSummary,
    qr: qrPlain,
  };
}
