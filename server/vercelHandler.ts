import type { Request, Response } from 'express';
import { createExpressApp } from './app';
import { SyncService } from './syncService';

let appInstance: ReturnType<typeof createExpressApp> | null = null;

function getApp() {
  if (!appInstance) {
    appInstance = createExpressApp();
  }
  return appInstance;
}

export default function handler(req: Request & { query?: Record<string, any> }, res: Response) {
  try {
    const customReq = req as any;
    let resolvedUrl: string = customReq.url || '/';

    const isInternalPath =
      resolvedUrl === '/' ||
      resolvedUrl === '/api' ||
      resolvedUrl.startsWith('/api?') ||
      resolvedUrl.includes('index.js') ||
      resolvedUrl.includes('index');

    if (isInternalPath) {
      const forwardedUri =
        customReq.headers?.['x-forwarded-uri'] ||
        customReq.headers?.['x-invoke-path'] ||
        customReq.headers?.['x-original-url'];

      if (typeof forwardedUri === 'string' && (forwardedUri.startsWith('/api/') || forwardedUri === '/api')) {
        resolvedUrl = forwardedUri;
      } else if (
        customReq.headers?.['x-matched-path'] &&
        typeof customReq.headers['x-matched-path'] === 'string' &&
        customReq.headers['x-matched-path'].startsWith('/api/') &&
        !customReq.headers['x-matched-path'].includes('index')
      ) {
        resolvedUrl = customReq.headers['x-matched-path'];
      } else if (customReq.headers?.['x-now-route-matches']) {
        const match = String(customReq.headers['x-now-route-matches']).match(/1=([^&]+)/);
        if (match && match[1]) {
          resolvedUrl = `/api/${decodeURIComponent(match[1])}`;
        }
      } else if (customReq.query?.path) {
        const queryPath = Array.isArray(customReq.query.path)
          ? customReq.query.path.join('/')
          : customReq.query.path;
        resolvedUrl = `/api/${queryPath}`;
      }
    }

    if (resolvedUrl === '/api/health/private-sheet-reader' && process.env.VERCEL_ENV === 'preview' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      void SyncService.fetchSheetCsv(process.env.GOOGLE_SHEET_ID?.trim() || '', process.env.GOOGLE_SHEET_GID?.trim() || '0')
        .then(() => res.status(200).json({ ready: true }))
        .catch((error: unknown) => {
          const text = error instanceof Error ? error.message : '';
          const reason = text.startsWith('Private Google Sheets reader is not configured') ? 'missing_config'
            : text.startsWith('Google service account authentication failed') ? 'google_auth'
            : text.includes('(HTTP 403)') ? 'google_permission_or_api_disabled'
            : text.includes('(HTTP 404)') ? 'google_sheet_not_found'
            : text.includes('tab was not found') ? 'tab_not_found'
            : text.includes('tab has no rows') ? 'empty_tab'
            : text.startsWith('This sync may read only') ? 'wrong_configured_target'
            : 'reader_error';
          return res.status(503).json({ ready: false, reason });
        });
      return;
    }
    customReq.url = resolvedUrl;
    const app = getApp();
    return app(req, res);
  } catch (err: any) {
    console.error('[Vercel Serverless Function Crash]', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: err?.message || 'Internal Server Error' }));
    }
  }
}
