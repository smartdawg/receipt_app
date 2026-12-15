import crypto from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import dotenv from 'dotenv';
import express from 'express';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const HARD_MAX_BYTES = 1_000_000;
const MEDIA_TTL_MS = 5 * 60 * 1000;

interface TransientMediaEntry {
  buffer: Buffer;
  mimeType: string;
  expiresAt: number;
}

const transientMediaStore = new Map<string, TransientMediaEntry>();

function purgeExpiredMedia() {
  const now = Date.now();
  for (const [token, entry] of transientMediaStore.entries()) {
    if (entry.expiresAt <= now) {
      transientMediaStore.delete(token);
    }
  }
}

setInterval(purgeExpiredMedia, 60_000).unref();

function isTwilioConfigured(): boolean {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
      process.env.TWILIO_AUTH_TOKEN &&
      process.env.TWILIO_FROM_NUMBER
  );
}

function resolvePublicBaseUrl(req: express.Request): string {
  const configuredAppUrl = process.env.APP_URL?.trim();
  if (configuredAppUrl && configuredAppUrl !== 'MY_APP_URL') {
    return configuredAppUrl.replace(/\/+$/, '');
  }
  const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
  const host = req.get('x-forwarded-host') || req.get('host') || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

async function startServer() {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({limit: '2mb'}));

  app.get('/api/sms-status', (_req, res) => {
    res.json({
      serverSmsConfigured: isTwilioConfigured(),
      maxBytes: HARD_MAX_BYTES,
      saveToGallery: false,
    });
  });

  app.get('/api/media/:token', (req, res) => {
    purgeExpiredMedia();
    const token = String(req.params.token || '');
    const entry = transientMediaStore.get(token);
    if (!entry) {
      res.status(404).send('Not found');
      return;
    }

    res.setHeader('Content-Type', entry.mimeType);
    res.setHeader('Content-Length', String(entry.buffer.length));
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.send(entry.buffer);
  });

  app.post('/api/send-receipt', async (req, res) => {
    try {
      const body = req.body as {
        to?: string;
        message?: string;
        imageBase64?: string;
        mimeType?: string;
      };

      const to = typeof body?.to === 'string' ? body.to.trim() : '';
      const message = typeof body?.message === 'string' ? body.message.trim() : 'Receipt';
      const imageBase64 = typeof body?.imageBase64 === 'string' ? body.imageBase64.trim() : '';
      const mimeType = body?.mimeType === 'image/png' ? 'image/png' : 'image/jpeg';

      if (!/^\+[1-9]\d{6,14}$/.test(to)) {
        res.status(400).json({error: 'Recipient phone number must be valid E.164 format (e.g. +14155550123).'});
        return;
      }

      if (!imageBase64) {
        res.status(400).json({error: 'Missing receipt image data.'});
        return;
      }

      const imageBuffer = Buffer.from(imageBase64, 'base64');
      if (imageBuffer.length === 0 || imageBuffer.length >= HARD_MAX_BYTES) {
        res.status(413).json({
          error: `Image must be strictly smaller than 1 MB (received ${imageBuffer.length} bytes).`,
        });
        return;
      }

      if (!isTwilioConfigured()) {
        res.status(501).json({
          error: 'Server MMS relay is not configured. Use device SMS/Share handoff.',
        });
        return;
      }

      const accountSid = process.env.TWILIO_ACCOUNT_SID!;
      const authToken = process.env.TWILIO_AUTH_TOKEN!;
      const fromNumber = process.env.TWILIO_FROM_NUMBER!;

      const token = crypto.randomBytes(24).toString('hex');
      transientMediaStore.set(token, {
        buffer: imageBuffer,
        mimeType,
        expiresAt: Date.now() + MEDIA_TTL_MS,
      });

      const mediaUrl = `${resolvePublicBaseUrl(req)}/api/media/${token}`;
      const form = new URLSearchParams();
      form.set('To', to);
      form.set('From', fromNumber);
      form.set('Body', message);
      form.set('MediaUrl', mediaUrl);

      const authHeader = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
      const twilioResponse = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`,
        {
          method: 'POST',
          headers: {
            Authorization: `Basic ${authHeader}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
        }
      );

      if (!twilioResponse.ok) {
        transientMediaStore.delete(token);
        const errPayload = await twilioResponse.text();
        res.status(502).json({
          error: 'SMS carrier gateway rejected the message.',
          details: errPayload.slice(0, 300),
        });
        return;
      }

      const twilioJson = (await twilioResponse.json()) as {sid?: string};

      // Keep buffer briefly for Twilio media fetch, then auto-expire from RAM
      setTimeout(() => {
        transientMediaStore.delete(token);
      }, 30_000).unref();

      res.json({
        ok: true,
        sid: twilioJson.sid || null,
        bytes: imageBuffer.length,
        to,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected server error';
      res.status(500).json({error: message});
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const {createServer: createViteServer} = await import('vite');
    const vite = await createViteServer({
      server: {middlewareMode: true},
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`ReceiptSnap SMS server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
