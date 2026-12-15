import {RECEIPT_CONFIG} from '../config/receiptConfig';
import {blobToBase64, CompressedReceiptResult} from '../utils/compressReceiptImage';

export interface SmsDispatchResult {
  status: 'sent_server' | 'shared_device' | 'needs_manual_handoff' | 'cancelled';
  bytes: number;
  message: string;
}

export async function fetchServerSmsStatus(): Promise<{serverSmsConfigured: boolean}> {
  try {
    const res = await fetch('/api/sms-status', {cache: 'no-store'});
    if (!res.ok) {
      return {serverSmsConfigured: false};
    }
    const data = (await res.json()) as {serverSmsConfigured?: boolean};
    return {serverSmsConfigured: Boolean(data.serverSmsConfigured)};
  } catch {
    return {serverSmsConfigured: false};
  }
}

export function buildSmsIntentHref(phoneNumber: string, bodyText: string): string {
  const cleanNumber = phoneNumber.trim();
  const encodedBody = encodeURIComponent(bodyText);
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  return isIOS ? `sms:${cleanNumber}&body=${encodedBody}` : `sms:${cleanNumber}?body=${encodedBody}`;
}

export function canShareReceiptFile(file: File): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') {
    return false;
  }
  if (typeof navigator.canShare === 'function') {
    try {
      return navigator.canShare({files: [file]});
    } catch {
      return false;
    }
  }
  return false;
}

export async function shareReceiptOnDevice(
  capture: CompressedReceiptResult
): Promise<SmsDispatchResult> {
  if (!canShareReceiptFile(capture.file)) {
    return {
      status: 'needs_manual_handoff',
      bytes: capture.bytes,
      message: 'Ready to send via SMS app',
    };
  }

  try {
    await navigator.share({
      files: [capture.file],
      title: 'Receipt',
      text: `${RECEIPT_CONFIG.SMS_BODY_TEXT} (${RECEIPT_CONFIG.RECIPIENT_PHONE_NUMBER})`,
    });
    return {
      status: 'shared_device',
      bytes: capture.bytes,
      message: `Handed off to Messages (${Math.round(capture.bytes / 1024)} KB)`,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return {
        status: 'cancelled',
        bytes: capture.bytes,
        message: 'Share dismissed',
      };
    }
    return {
      status: 'needs_manual_handoff',
      bytes: capture.bytes,
      message: 'Tap below to open Messages',
    };
  }
}

export async function dispatchReceiptViaSms(
  capture: CompressedReceiptResult,
  serverSmsConfigured: boolean
): Promise<SmsDispatchResult> {
  if (capture.bytes >= 1_000_000) {
    throw new Error('Compressed image exceeded 1 MB limit.');
  }

  if (serverSmsConfigured) {
    const imageBase64 = await blobToBase64(capture.blob);
    const response = await fetch('/api/send-receipt', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        to: RECEIPT_CONFIG.RECIPIENT_PHONE_NUMBER,
        message: RECEIPT_CONFIG.SMS_BODY_TEXT,
        imageBase64,
        mimeType: 'image/jpeg',
      }),
    });

    if (!response.ok) {
      const errData = (await response.json().catch(() => ({}))) as {error?: string};
      throw new Error(errData.error || 'Failed to send MMS receipt.');
    }

    return {
      status: 'sent_server',
      bytes: capture.bytes,
      message: `Sent to ${RECEIPT_CONFIG.RECIPIENT_PHONE_NUMBER}`,
    };
  }

  return shareReceiptOnDevice(capture);
}
