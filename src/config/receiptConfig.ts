/**
 * Private ReceiptSnap SMS Configuration
 *
 * Edit RECIPIENT_PHONE_NUMBER directly before building or deploying your private app.
 * Use E.164 format with country code (for example: "+14155550123").
 */
export const RECEIPT_CONFIG = {
  RECIPIENT_PHONE_NUMBER: '+16298883616',
  SMS_BODY_TEXT: 'Receipt image',
  /** Strictly below 1 MB (1,000,000 bytes) for reliable MMS delivery */
  MAX_IMAGE_BYTES: 950 * 1024,
  /** Gallery saving is permanently disabled; captures live only in memory until sent */
  SAVE_TO_GALLERY_ENABLED: false,
} as const;
