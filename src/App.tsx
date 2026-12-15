import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  Camera,
  CheckCircle2,
  Copy,
  Flashlight,
  FlashlightOff,
  Info,
  MessageSquare,
  RefreshCw,
  Send,
  SwitchCamera,
  Upload,
  X,
} from 'lucide-react';
import {OfflineIndicator} from './components/OfflineIndicator';
import {PWAInstallButton} from './components/PWAInstallButton';
import {RECEIPT_CONFIG} from './config/receiptConfig';
import {
  buildSmsIntentHref,
  canShareReceiptFile,
  dispatchReceiptViaSms,
  fetchServerSmsStatus,
  shareReceiptOnDevice,
} from './services/smsDispatcher';
import {
  captureAndCompressFromVideo,
  CompressedReceiptResult,
  compressImageFile,
  formatBytes,
} from './utils/compressReceiptImage';

type CameraState = 'initializing' | 'live' | 'denied' | 'unavailable';
type DispatchStage = 'idle' | 'compressing' | 'sending' | 'sent' | 'handoff' | 'error';

export default function App() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fallbackInputRef = useRef<HTMLInputElement | null>(null);
  const resetTimerRef = useRef<number | null>(null);

  const [cameraState, setCameraState] = useState<CameraState>('initializing');
  const [cameraError, setCameraError] = useState<string>('');
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchEnabled, setTorchEnabled] = useState(false);

  const [serverSmsConfigured, setServerSmsConfigured] = useState(false);
  const [stage, setStage] = useState<DispatchStage>('idle');
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [lastBytes, setLastBytes] = useState<number | null>(null);
  const [shutterFlash, setShutterFlash] = useState(false);

  // Volatile in-memory pending capture (only used if Android requires a fresh tap for Share/SMS)
  const [pendingCapture, setPendingCapture] = useState<CompressedReceiptResult | null>(null);
  const [pendingPreviewUrl, setPendingPreviewUrl] = useState<string | null>(null);

  const [showInfoSheet, setShowInfoSheet] = useState(false);
  const [copiedNumber, setCopiedNumber] = useState(false);

  const clearPendingCapture = useCallback(() => {
    setPendingPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setPendingCapture(null);
  }, []);

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    setTorchEnabled(false);
    setTorchSupported(false);
  }, []);

  const startCamera = useCallback(
    async (mode: 'environment' | 'user') => {
      stopStream();
      setCameraState('initializing');
      setCameraError('');

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setCameraState('unavailable');
        setCameraError('Live camera access is unavailable in this browser.');
        return;
      }

      try {
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: {ideal: mode},
              width: {ideal: 1920},
              height: {ideal: 1080},
            },
            audio: false,
          });
        } catch {
          // Fallback to any available video device
          stream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: false,
          });
        }

        streamRef.current = stream;

        const videoEl = videoRef.current;
        if (videoEl) {
          videoEl.srcObject = stream;
          await videoEl.play().catch(() => {});
        }

        const track = stream.getVideoTracks()[0];
        if (track && typeof track.getCapabilities === 'function') {
          const capabilities = track.getCapabilities() as MediaTrackCapabilities & {
            torch?: boolean;
          };
          setTorchSupported(Boolean(capabilities.torch));
        }

        setCameraState('live');
      } catch (err) {
        const message =
          err instanceof Error && err.name === 'NotAllowedError'
            ? 'Camera permission denied. Allow camera access to snap receipts.'
            : 'No live camera detected on this device.';
        setCameraError(message);
        setCameraState(
          err instanceof Error && err.name === 'NotAllowedError' ? 'denied' : 'unavailable'
        );
      }
    },
    [stopStream]
  );

  useEffect(() => {
    fetchServerSmsStatus().then((res) => setServerSmsConfigured(res.serverSmsConfigured));
    startCamera('environment');

    return () => {
      stopStream();
      if (resetTimerRef.current) {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, [startCamera, stopStream]);

  useEffect(() => {
    return () => {
      if (pendingPreviewUrl) {
        URL.revokeObjectURL(pendingPreviewUrl);
      }
    };
  }, [pendingPreviewUrl]);

  const toggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || !torchSupported) return;
    const next = !torchEnabled;
    try {
      await track.applyConstraints({
        advanced: [{torch: next} as MediaTrackConstraintSet],
      });
      setTorchEnabled(next);
    } catch {
      setTorchSupported(false);
    }
  };

  const handleFlipCamera = () => {
    const next = facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(next);
    startCamera(next);
  };

  const scheduleIdleReset = useCallback(() => {
    if (resetTimerRef.current) {
      window.clearTimeout(resetTimerRef.current);
    }
    resetTimerRef.current = window.setTimeout(() => {
      setStage('idle');
      setStatusMessage('');
      setLastBytes(null);
      clearPendingCapture();
    }, 3600);
  }, [clearPendingCapture]);

  const processAndSendCapture = async (capturePromise: Promise<CompressedReceiptResult>) => {
    if (stage === 'compressing' || stage === 'sending') return;

    if (resetTimerRef.current) {
      window.clearTimeout(resetTimerRef.current);
    }
    clearPendingCapture();
    setShutterFlash(true);
    window.setTimeout(() => setShutterFlash(false), 130);

    try {
      setStage('compressing');
      setStatusMessage('Compressing under 1 MB...');
      const compressed = await capturePromise;
      setLastBytes(compressed.bytes);

      setStage('sending');
      setStatusMessage(
        serverSmsConfigured
          ? `Sending ${formatBytes(compressed.bytes)}...`
          : `Preparing ${formatBytes(compressed.bytes)}...`
      );

      const outcome = await dispatchReceiptViaSms(compressed, serverSmsConfigured);

      if (outcome.status === 'sent_server' || outcome.status === 'shared_device') {
        setStage('sent');
        setStatusMessage(outcome.message);
        scheduleIdleReset();
        return;
      }

      if (outcome.status === 'cancelled') {
        setStage('idle');
        setStatusMessage('');
        return;
      }

      // Hold transiently in RAM so the user can tap once with fresh activation or open sms: URI
      const objectUrl = URL.createObjectURL(compressed.blob);
      setPendingCapture(compressed);
      setPendingPreviewUrl(objectUrl);
      setStage('handoff');
      setStatusMessage(outcome.message);
    } catch (err) {
      setStage('error');
      setStatusMessage(err instanceof Error ? err.message : 'Unable to send receipt.');
      scheduleIdleReset();
    }
  };

  const handlePrimaryCaptureAndSend = async () => {
    if (cameraState !== 'live' || !videoRef.current) {
      fallbackInputRef.current?.click();
      return;
    }
    await processAndSendCapture(
      captureAndCompressFromVideo(videoRef.current, RECEIPT_CONFIG.MAX_IMAGE_BYTES)
    );
  };

  const handleFallbackFileSelected = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    await processAndSendCapture(compressImageFile(file, RECEIPT_CONFIG.MAX_IMAGE_BYTES));
  };

  const handleRetryShareFromHandoff = async () => {
    if (!pendingCapture) return;
    const outcome = await shareReceiptOnDevice(pendingCapture);
    if (outcome.status === 'shared_device') {
      clearPendingCapture();
      setStage('sent');
      setStatusMessage(outcome.message);
      scheduleIdleReset();
      return;
    }

    if (outcome.status === 'needs_manual_handoff') {
      // Fall back directly to Android sms: URI pre-addressed to the configured phone number
      window.location.href = buildSmsIntentHref(
        RECEIPT_CONFIG.RECIPIENT_PHONE_NUMBER,
        RECEIPT_CONFIG.SMS_BODY_TEXT
      );
    }
  };

  const handleCopyNumber = async () => {
    try {
      await navigator.clipboard.writeText(RECEIPT_CONFIG.RECIPIENT_PHONE_NUMBER);
      setCopiedNumber(true);
      window.setTimeout(() => setCopiedNumber(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const isBusy = stage === 'compressing' || stage === 'sending';
  const canShareDirectly = pendingCapture ? canShareReceiptFile(pendingCapture.file) : false;

  return (
    <div className="relative flex h-[100dvh] w-full flex-col overflow-hidden bg-[#0B0D10] text-[#F5F7FA] lg:grid lg:grid-cols-[1fr_360px]">
      <OfflineIndicator />

      {/* Hidden camera fallback input for desktop/headless or denied live stream */}
      <input
        ref={fallbackInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={handleFallbackFileSelected}
        className="sr-only"
        aria-label="Capture receipt image"
      />

      {/* Primary Camera Viewfinder Stage */}
      <main className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[#050608]">
        {/* Compact Top Bar (<= 56px, respects 15% mobile sticky cap) */}
        <header className="pt-safe relative z-20 flex items-center justify-between gap-4 bg-gradient-to-b from-black/80 via-black/45 to-transparent px-4 pb-3">
          <div className="flex min-w-0 items-baseline gap-2.5">
            <span className="text-base font-bold tracking-tight text-white whitespace-nowrap shrink-0">
              ReceiptSnap
            </span>
            <span className="font-mono-tabular truncate text-xs text-[#CBD5E1]">
              To {RECEIPT_CONFIG.RECIPIENT_PHONE_NUMBER}
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {torchSupported && cameraState === 'live' && (
              <button
                type="button"
                onClick={toggleTorch}
                aria-label={torchEnabled ? 'Turn off flashlight' : 'Turn on flashlight'}
                className="flex h-11 w-11 items-center justify-center rounded-xl text-[#F5F7FA] transition-colors hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-[#FF4D00]"
              >
                {torchEnabled ? (
                  <Flashlight className="h-5 w-5 text-[#FF4D00]" />
                ) : (
                  <FlashlightOff className="h-5 w-5" />
                )}
              </button>
            )}

            {cameraState === 'live' && (
              <button
                type="button"
                onClick={handleFlipCamera}
                aria-label="Switch camera"
                className="flex h-11 w-11 items-center justify-center rounded-xl text-[#F5F7FA] transition-colors hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-[#FF4D00]"
              >
                <SwitchCamera className="h-5 w-5" />
              </button>
            )}

            <button
              type="button"
              onClick={() => setShowInfoSheet(true)}
              aria-label="App settings and install info"
              className="flex h-11 w-11 items-center justify-center rounded-xl text-[#F5F7FA] transition-colors hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-[#FF4D00] lg:hidden"
            >
              <Info className="h-5 w-5" />
            </button>
          </div>
        </header>

        {/* Live Video Element */}
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-200 ${
            cameraState === 'live' ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        />

        {/* Subtle Receipt Framing Reticle (only when live) */}
        {cameraState === 'live' && stage !== 'handoff' && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-8 inset-y-20 z-10 mx-auto max-w-md sm:inset-x-16"
          >
            <div className="absolute left-0 top-0 h-7 w-7 border-l-2 border-t-2 border-white/75 rounded-tl-lg" />
            <div className="absolute right-0 top-0 h-7 w-7 border-r-2 border-t-2 border-white/75 rounded-tr-lg" />
            <div className="absolute bottom-0 left-0 h-7 w-7 border-b-2 border-l-2 border-white/75 rounded-bl-lg" />
            <div className="absolute bottom-0 right-0 h-7 w-7 border-b-2 border-r-2 border-white/75 rounded-br-lg" />
          </div>
        )}

        {/* Shutter Flash Feedback */}
        {shutterFlash && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-30 bg-white/80 transition-opacity duration-100"
          />
        )}

        {/* Fallback Camera State (when permission denied or no hardware camera attached) */}
        {cameraState !== 'live' && (
          <div className="relative z-10 flex flex-1 flex-col items-center justify-center px-6 text-center">
            <div className="w-full max-w-sm rounded-2xl border border-white/10 bg-[#14181F] p-6">
              <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-white/5 text-[#FF4D00]">
                <Camera className="h-7 w-7" />
              </div>
              <h1 className="mt-4 text-lg font-semibold text-white">
                {cameraState === 'initializing' ? 'Starting Camera' : 'Camera Unavailable'}
              </h1>
              <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
                {cameraState === 'initializing'
                  ? 'Opening rear viewfinder for instant receipt capture.'
                  : cameraError ||
                    'Grant camera permission or select a photo to compress under 1 MB and send.'}
              </p>

              {cameraState !== 'initializing' && (
                <div className="mt-6 flex flex-col gap-3">
                  <button
                    type="button"
                    onClick={() => startCamera(facingMode)}
                    className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-[#FF4D00] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#E04400] whitespace-nowrap"
                  >
                    <RefreshCw className="h-4 w-4" />
                    Retry Camera
                  </button>
                  <button
                    type="button"
                    onClick={() => fallbackInputRef.current?.click()}
                    className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl border border-white/15 bg-white/5 px-4 py-2.5 text-sm font-medium text-[#F5F7FA] transition-colors hover:bg-white/10 whitespace-nowrap"
                  >
                    <Upload className="h-4 w-4" />
                    Capture or Pick Receipt
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Transient Send / Error Banner */}
        {(stage === 'sent' || stage === 'error' || isBusy) && (
          <div className="pointer-events-none relative z-20 mt-auto mb-2 flex justify-center px-4">
            <div
              role="status"
              className={`flex items-center gap-2.5 rounded-xl border px-4 py-2.5 text-sm font-medium backdrop-blur-md ${
                stage === 'sent'
                  ? 'border-emerald-500/40 bg-[#0B1712]/90 text-emerald-200'
                  : stage === 'error'
                  ? 'border-red-500/40 bg-[#1B0E10]/90 text-red-200'
                  : 'border-white/15 bg-[#14181F]/90 text-[#F5F7FA]'
              }`}
            >
              {stage === 'sent' && <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />}
              <span>{statusMessage}</span>
              {lastBytes !== null && (
                <>
                  <span aria-hidden="true" className="text-white/40">
                    ·
                  </span>
                  <span className="font-mono-tabular text-xs text-white/80">
                    {formatBytes(lastBytes)}
                  </span>
                </>
              )}
            </div>
          </div>
        )}

        {/* Transient Handoff Overlay (shown only if device requires a fresh tap for Android Share / sms:) */}
        {stage === 'handoff' && pendingCapture && (
          <div className="absolute inset-0 z-30 flex items-end justify-center bg-black/75 p-4 backdrop-blur-sm sm:items-center">
            <div className="w-full max-w-sm rounded-2xl border border-white/10 bg-[#14181F] p-5 text-[#F5F7FA]">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold text-white">Receipt Ready for SMS</h2>
                  <p className="mt-1 font-mono-tabular text-xs text-[#94A3B8]">
                    {formatBytes(pendingCapture.bytes)} · {pendingCapture.width}×{pendingCapture.height} · Not saved to gallery
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    clearPendingCapture();
                    setStage('idle');
                    setStatusMessage('');
                  }}
                  aria-label="Discard captured receipt"
                  className="flex h-11 w-11 items-center justify-center rounded-xl text-[#94A3B8] hover:bg-white/10 hover:text-white"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>

              {pendingPreviewUrl && (
                <div className="mt-3 overflow-hidden rounded-xl border border-white/10 bg-black">
                  <img
                    src={pendingPreviewUrl}
                    alt="Compressed receipt preview in memory"
                    className="max-h-56 w-full object-contain"
                    referrerPolicy="no-referrer"
                  />
                </div>
              )}

              <div className="mt-4 flex flex-col gap-2.5">
                {canShareDirectly ? (
                  <button
                    type="button"
                    onClick={handleRetryShareFromHandoff}
                    className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-[#FF4D00] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#E04400] whitespace-nowrap"
                  >
                    <Send className="h-4 w-4" />
                    Send to Messages
                  </button>
                ) : (
                  <a
                    href={buildSmsIntentHref(
                      RECEIPT_CONFIG.RECIPIENT_PHONE_NUMBER,
                      RECEIPT_CONFIG.SMS_BODY_TEXT
                    )}
                    className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-[#FF4D00] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#E04400] whitespace-nowrap"
                  >
                    <MessageSquare className="h-4 w-4" />
                    Open SMS App ({RECEIPT_CONFIG.RECIPIENT_PHONE_NUMBER})
                  </a>
                )}

                <button
                  type="button"
                  onClick={handleCopyNumber}
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-xs font-medium text-[#CBD5E1] transition-colors hover:bg-white/10 whitespace-nowrap"
                >
                  <Copy className="h-3.5 w-3.5" />
                  {copiedNumber
                    ? 'Number Copied'
                    : `Copy ${RECEIPT_CONFIG.RECIPIENT_PHONE_NUMBER}`}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Bottom Natural Thumb Zone: ONE Primary Button Click */}
        <footer className="pb-safe relative z-20 mt-auto flex flex-col items-center gap-2.5 bg-gradient-to-t from-black/90 via-black/60 to-transparent px-4 pt-6">
          <button
            type="button"
            disabled={isBusy || cameraState === 'initializing'}
            onClick={handlePrimaryCaptureAndSend}
            aria-label="Capture receipt and send via SMS"
            className="group flex min-h-[56px] w-full max-w-xs items-center justify-center gap-3 rounded-2xl bg-[#FF4D00] px-6 py-3.5 text-base font-semibold text-white transition-transform duration-150 hover:bg-[#E04400] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white whitespace-nowrap"
          >
            <Send className="h-5 w-5 shrink-0" aria-hidden="true" />
            <span>{isBusy ? 'Sending Receipt...' : 'Capture & Send SMS'}</span>
          </button>

          <p className="font-mono-tabular text-center text-[11px] text-[#94A3B8]">
            Max 950 KB · Gallery Save Disabled · {serverSmsConfigured ? 'Direct MMS' : 'Device SMS'}
          </p>
        </footer>
      </main>

      {/* Desktop Side Rail (keeps 1440px view full-width & purposeful) */}
      <aside className="hidden border-l border-white/10 bg-[#14181F] p-6 lg:flex lg:flex-col lg:justify-between">
        <div>
          <h2 className="text-base font-semibold text-white">Private Dispatch Settings</h2>
          <p className="mt-1.5 text-sm leading-relaxed text-[#94A3B8]">
            Point the camera at any receipt and tap once to compress under 1 MB and send without
            saving to your gallery.
          </p>

          <dl className="mt-6 divide-y divide-white/10 border-y border-white/10 text-sm">
            <div className="flex items-center justify-between gap-4 py-3.5">
              <dt className="text-[#94A3B8]">Destination</dt>
              <dd className="font-mono-tabular font-medium text-white">
                {RECEIPT_CONFIG.RECIPIENT_PHONE_NUMBER}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 py-3.5">
              <dt className="text-[#94A3B8]">Image Cap</dt>
              <dd className="font-mono-tabular font-medium text-white">
                {formatBytes(RECEIPT_CONFIG.MAX_IMAGE_BYTES)} (&lt; 1 MB)
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 py-3.5">
              <dt className="text-[#94A3B8]">Save to Gallery</dt>
              <dd className="font-medium text-white">Disabled</dd>
            </div>
            <div className="flex items-center justify-between gap-4 py-3.5">
              <dt className="text-[#94A3B8]">Send Route</dt>
              <dd className="font-medium text-white">
                {serverSmsConfigured ? 'Direct Server MMS' : 'Android Share / SMS'}
              </dd>
            </div>
          </dl>

          <p className="mt-5 text-xs leading-relaxed text-[#94A3B8]">
            To change the destination phone number, edit{' '}
            <code className="font-mono-tabular text-[#F5F7FA]">
              src/config/receiptConfig.ts
            </code>{' '}
            directly.
          </p>
        </div>

        <div className="flex flex-col gap-3 pt-6">
          <PWAInstallButton />
          <button
            type="button"
            onClick={handleCopyNumber}
            className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-sm font-medium text-[#F5F7FA] transition-colors hover:bg-white/10 whitespace-nowrap"
          >
            <Copy className="h-4 w-4" />
            {copiedNumber ? 'Phone Number Copied' : 'Copy Destination Number'}
          </button>
        </div>
      </aside>

      {/* Mobile Info & PWA Install Bottom Sheet */}
      {showInfoSheet && (
        <div
          className="fixed inset-0 z-50 flex items-end bg-black/70 backdrop-blur-sm lg:hidden"
          onClick={() => setShowInfoSheet(false)}
        >
          <div
            className="w-full rounded-t-3xl border-t border-white/10 bg-[#14181F] p-5 pb-8 text-[#F5F7FA]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mx-auto mb-4 h-1.5 w-10 rounded-full bg-white/20" />
            <div className="flex items-center justify-between gap-4">
              <h2 className="text-base font-semibold text-white">Private App Info</h2>
              <button
                type="button"
                onClick={() => setShowInfoSheet(false)}
                aria-label="Close info sheet"
                className="flex h-11 w-11 items-center justify-center rounded-xl text-[#94A3B8] hover:bg-white/10 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <dl className="mt-3 divide-y divide-white/10 border-y border-white/10 text-sm">
              <div className="flex items-center justify-between gap-4 py-3">
                <dt className="text-[#94A3B8]">SMS Destination</dt>
                <dd className="font-mono-tabular font-medium text-white">
                  {RECEIPT_CONFIG.RECIPIENT_PHONE_NUMBER}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4 py-3">
                <dt className="text-[#94A3B8]">Max Upload Size</dt>
                <dd className="font-mono-tabular font-medium text-white">
                  {formatBytes(RECEIPT_CONFIG.MAX_IMAGE_BYTES)}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4 py-3">
                <dt className="text-[#94A3B8]">Save to Gallery</dt>
                <dd className="font-medium text-white">Disabled</dd>
              </div>
            </dl>

            <p className="mt-4 text-xs leading-relaxed text-[#94A3B8]">
              Edit <code className="font-mono-tabular text-white">src/config/receiptConfig.ts</code>{' '}
              to change the phone number before rebuilding.
            </p>

            <div className="mt-5 flex flex-col gap-3">
              <PWAInstallButton />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
