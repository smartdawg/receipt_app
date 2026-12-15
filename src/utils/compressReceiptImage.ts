export interface CompressedReceiptResult {
  blob: Blob;
  file: File;
  bytes: number;
  width: number;
  height: number;
  quality: number;
}

const HARD_ONE_MB_LIMIT = 1_000_000;

function canvasToJpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('Failed to encode receipt image.'));
          return;
        }
        resolve(blob);
      },
      'image/jpeg',
      quality
    );
  });
}

async function compressCanvasUnderLimit(
  sourceCanvas: HTMLCanvasElement,
  targetMaxBytes: number
): Promise<CompressedReceiptResult> {
  const safeLimit = Math.min(targetMaxBytes, HARD_ONE_MB_LIMIT - 1);
  let width = sourceCanvas.width;
  let height = sourceCanvas.height;

  const MAX_INITIAL_EDGE = 1600;
  const maxEdge = Math.max(width, height);
  if (maxEdge > MAX_INITIAL_EDGE) {
    const ratio = MAX_INITIAL_EDGE / maxEdge;
    width = Math.max(1, Math.round(width * ratio));
    height = Math.max(1, Math.round(height * ratio));
  }

  const workingCanvas = document.createElement('canvas');
  const ctx = workingCanvas.getContext('2d', {alpha: false});
  if (!ctx) {
    throw new Error('Unable to initialize image compression context.');
  }

  const qualitySteps = [0.86, 0.76, 0.66, 0.56, 0.46, 0.36];

  for (let scaleAttempt = 0; scaleAttempt < 5; scaleAttempt++) {
    workingCanvas.width = width;
    workingCanvas.height = height;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(sourceCanvas, 0, 0, width, height);

    for (const quality of qualitySteps) {
      const blob = await canvasToJpegBlob(workingCanvas, quality);
      if (blob.size <= safeLimit) {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const file = new File([blob], `receipt-${timestamp}.jpg`, {
          type: 'image/jpeg',
          lastModified: Date.now(),
        });

        return {
          blob,
          file,
          bytes: blob.size,
          width,
          height,
          quality,
        };
      }
    }

    width = Math.max(320, Math.round(width * 0.78));
    height = Math.max(320, Math.round(height * 0.78));
  }

  // Final fallback at reduced resolution and lowest acceptable receipt-legible quality
  workingCanvas.width = width;
  workingCanvas.height = height;
  ctx.drawImage(sourceCanvas, 0, 0, width, height);
  const fallbackBlob = await canvasToJpegBlob(workingCanvas, 0.32);
  if (fallbackBlob.size >= HARD_ONE_MB_LIMIT) {
    throw new Error('Captured image exceeded the 1 MB limit after compression.');
  }

  const file = new File([fallbackBlob], `receipt-${Date.now()}.jpg`, {
    type: 'image/jpeg',
    lastModified: Date.now(),
  });

  return {
    blob: fallbackBlob,
    file,
    bytes: fallbackBlob.size,
    width,
    height,
    quality: 0.32,
  };
}

export async function captureAndCompressFromVideo(
  video: HTMLVideoElement,
  targetMaxBytes: number
): Promise<CompressedReceiptResult> {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) {
    throw new Error('Camera feed is not ready yet.');
  }

  const captureCanvas = document.createElement('canvas');
  captureCanvas.width = vw;
  captureCanvas.height = vh;
  const ctx = captureCanvas.getContext('2d', {alpha: false});
  if (!ctx) {
    throw new Error('Could not access camera frame buffer.');
  }
  ctx.drawImage(video, 0, 0, vw, vh);

  return compressCanvasUnderLimit(captureCanvas, targetMaxBytes);
}

export async function compressImageFile(
  file: File,
  targetMaxBytes: number
): Promise<CompressedReceiptResult> {
  const bitmap = await createImageBitmap(file);
  try {
    const captureCanvas = document.createElement('canvas');
    captureCanvas.width = bitmap.width;
    captureCanvas.height = bitmap.height;
    const ctx = captureCanvas.getContext('2d', {alpha: false});
    if (!ctx) {
      throw new Error('Could not process selected image.');
    }
    ctx.drawImage(bitmap, 0, 0);
    return await compressCanvasUnderLimit(captureCanvas, targetMaxBytes);
  } finally {
    bitmap.close();
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1000) {
    return `${Math.round(kb)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const base64 = result.includes(',') ? result.split(',')[1] : result;
      if (!base64) {
        reject(new Error('Failed to encode image payload.'));
        return;
      }
      resolve(base64);
    };
    reader.onerror = () => reject(new Error('Failed to read captured image.'));
    reader.readAsDataURL(blob);
  });
}
