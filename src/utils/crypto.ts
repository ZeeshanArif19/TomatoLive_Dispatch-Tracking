import crypto from 'crypto';

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function signWebhookPayload(secret: string, timestampSec: number, rawBody: string | Buffer): string {
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const signedPayload = `${timestampSec}.${bodyStr}`;
  const hmac = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');
  return `t=${timestampSec},v1=${hmac}`;
}

export interface ParsedSignature {
  timestampSec: number;
  signatureHex: string;
}

export function parseSignatureHeader(header: string | undefined): ParsedSignature | null {
  if (!header || typeof header !== 'string') {
    return null;
  }

  const parts = header.split(',').map((p) => p.trim());
  let timestampStr: string | undefined;
  let sigHex: string | undefined;

  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (key === 't') timestampStr = val;
    if (key === 'v1') sigHex = val;
  }

  if (!timestampStr || !sigHex) return null;
  if (!/^\d+$/.test(timestampStr)) return null;
  if (!/^[a-fA-F0-9]{64}$/.test(sigHex)) return null;

  const timestampSec = Number(timestampStr);
  if (!Number.isSafeInteger(timestampSec) || timestampSec <= 0) return null;

  return { timestampSec, signatureHex: sigHex.toLowerCase() };
}

export interface VerifyWebhookResult {
  valid: boolean;
  reason?: 'MISSING_HEADER' | 'MALFORMED_HEADER' | 'STALE_TIMESTAMP' | 'INVALID_SIGNATURE';
  timestampSec?: number;
}

export function verifyWebhookSignature(
  secret: string,
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  toleranceSeconds: number,
  nowUnixSec: number = Math.floor(Date.now() / 1000)
): VerifyWebhookResult {
  if (!signatureHeader) {
    return { valid: false, reason: 'MISSING_HEADER' };
  }

  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) {
    return { valid: false, reason: 'MALFORMED_HEADER' };
  }

  const age = Math.abs(nowUnixSec - parsed.timestampSec);
  if (age > toleranceSeconds) {
    return { valid: false, reason: 'STALE_TIMESTAMP', timestampSec: parsed.timestampSec };
  }

  const payloadPrefix = Buffer.from(`${parsed.timestampSec}.`, 'utf8');
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const signedBuf = Buffer.concat([payloadPrefix, bodyBuf]);

  const expectedHex = crypto.createHmac('sha256', secret).update(signedBuf).digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(parsed.signatureHex, 'hex');

  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return { valid: false, reason: 'INVALID_SIGNATURE', timestampSec: parsed.timestampSec };
  }

  return { valid: true, timestampSec: parsed.timestampSec };
}
