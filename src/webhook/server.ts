/**
 * Express server hosting the Helius webhook endpoint.
 *
 * Phase A:
 *   - GET  /health              -> liveness probe (200 OK + JSON)
 *   - POST /helius-webhook      -> validates signature, logs the payload,
 *                                  returns 200. Parsing/dispatch lands in Phase C.
 *
 * The signature validator and the parser live in their own files
 * (signature.ts, parser.ts) — server.ts only wires them together.
 */

import express, { type Request, type Response, type NextFunction } from 'express';
import type { AppConfig } from '../config';
import { logger } from '../utils/logger';
import { verifyHeliusSignature } from './signature';
import { dispatchAlerts } from '../tracking/alerts';
import type { HeliusEnhancedTx } from '../utils/helius';

let _server: ReturnType<express.Application['listen']> | null = null;

export function startWebhookServer(config: AppConfig): Promise<void> {
  const app = express();

  // We need the raw body to validate the Helius signature. Capture it
  // before json parsing.
  app.use(
    express.json({
      limit: '5mb',
      verify: (req: Request, _res, buf) => {
        (req as Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );

  // Tiny request logger — quiet by default, useful when debugging.
  app.use((req, _res, next) => {
    if (req.path !== '/health') {
      logger.debug('http request', { method: req.method, path: req.path });
    }
    next();
  });

  // -------------------------------------------------------------------
  // Health
  // -------------------------------------------------------------------
  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      phase: 'A',
      uptimeSec: Math.round(process.uptime()),
      now: new Date().toISOString(),
    });
  });

  // -------------------------------------------------------------------
  // Helius webhook receiver
  //
  // In Phase C this will:
  //   1. Validate signature (already wired)
  //   2. Parse each transaction via webhook/parser.ts
  //   3. Dispatch alerts via tracking/alerts.ts
  //   4. Log to Google Sheets via journal/sheets.ts
  //
  // For now we validate + log + 200 so the endpoint is registerable end-to-end.
  // -------------------------------------------------------------------
  app.post(config.server.webhookPath, async (req: Request, res: Response) => {
    const raw = (req as Request & { rawBody?: Buffer }).rawBody;
    const valid = verifyHeliusSignature(req, raw, config.helius.webhookSecret);
    if (!valid) {
      logger.warn('Rejected webhook with invalid signature', {
        ip: req.ip,
        ua: req.get('user-agent'),
      });
      return res.status(401).json({ error: 'invalid signature' });
    }

    // Helius always POSTs an array of enhanced transactions.
    const payload = Array.isArray(req.body)
      ? (req.body as HeliusEnhancedTx[])
      : [req.body as HeliusEnhancedTx];

    // Acknowledge FAST so Helius doesn't retry. Process dispatch off-thread.
    // Failures inside dispatchAlerts are logged but don't impact our 200.
    res.status(200).json({ received: payload.length });

    try {
      const dispatched = await dispatchAlerts(payload);
      logger.info('Webhook batch processed', {
        received: payload.length,
        dispatched,
      });
    } catch (err) {
      logger.error('dispatchAlerts threw', { error: (err as Error).message });
    }
  });

  // -------------------------------------------------------------------
  // 404 + error handlers
  // -------------------------------------------------------------------
  app.use((_req, res) => {
    res.status(404).json({ error: 'not found' });
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    logger.error('Unhandled HTTP error', { message: err.message });
    res.status(500).json({ error: 'internal error' });
  });

  return new Promise((resolve, reject) => {
    const server = app.listen(config.server.port, () => {
      logger.info('Webhook server listening', {
        port: config.server.port,
        path: config.server.webhookPath,
      });
      resolve();
    });
    server.on('error', (err: Error) => reject(err));
    _server = server;
  });
}

export function stopWebhookServer(): Promise<void> {
  return new Promise((resolve) => {
    if (!_server) return resolve();
    _server.close(() => {
      _server = null;
      resolve();
    });
  });
}
