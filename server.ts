import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { erpStore } from './src/lib/erpStore';
import { computeFinancialSummary, computeTrialBalance } from './src/lib/erpEngine';
import {
  buildEscPosReceipt,
  buildEscPosTestPage,
  normalizePrinterTarget,
  sendToTcpPrinter,
} from './src/lib/escpos';
import type { ErpState, StaffUser } from './src/types/erp';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const KDS_STATUSES = ['NEW', 'PREPARING', 'READY', 'SERVED'] as const;
const TABLE_STATUSES = ['AVAILABLE', 'OCCUPIED', 'RESERVED'] as const;
const SHIFT_MOVEMENT_TYPES = ['IN', 'OUT'] as const;
const COUPON_TYPES = ['PERCENT', 'FIXED'] as const;

class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const VALID_LOG_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error', 'silent']);
const LOG_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

export interface ServerConfig {
  port: number;
  host: string;
  isProd: boolean;
  logLevel: LogLevel;
  authRequired: boolean;
  sessionSecret: string;
  trustProxy: boolean;
  allowDemoReset: boolean;
}

export interface CreateAppOptions {
  isProd?: boolean;
  corsOrigins?: string;
  enableVite?: boolean;
  distDir?: string;
  disableRateLimit?: boolean;
  authRequired?: boolean;
  sessionSecret?: string;
  trustProxy?: boolean;
  allowDemoReset?: boolean;
  logLevel?: LogLevel;
}

const APP_VERSION = '8.1.0';
const GZIP_MIN_BYTES = 1024;
const METRICS_WINDOW_SIZE = 500;
const PIN_RATE_WINDOW_MS = 60_000;
const PIN_RATE_MAX_ATTEMPTS = 20;
const SESSION_COOKIE_NAME = 'razd_session';
const SESSION_TTL_SEC = 12 * 60 * 60;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const AUTH_EXEMPT_PATHS = new Set(['/auth/verify-pin', '/auth/logout']);

function resolveActiveLogLevel(override?: LogLevel): LogLevel {
  if (process.env.NODE_ENV === 'test') return 'silent';
  if (override) return override;
  const raw = (process.env.LOG_LEVEL ?? 'info').trim().toLowerCase();
  return VALID_LOG_LEVELS.has(raw as LogLevel) ? (raw as LogLevel) : 'info';
}

function log(
  level: Exclude<LogLevel, 'silent'>,
  msg: string,
  meta?: Record<string, unknown>,
  minLevel?: LogLevel
): void {
  const active = resolveActiveLogLevel(minLevel);
  if (active === 'silent' || LOG_RANK[level] < LOG_RANK[active]) return;
  const line = `${JSON.stringify({ level, ts: new Date().toISOString(), msg, ...(meta ?? {}) })}
`;
  if (level === 'error') {
    process.stderr.write(line);
  } else {
    process.stdout.write(line);
  }
}

function isHttpsRequest(req: express.Request): boolean {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https';
}

function signSessionToken(user: StaffUser, secret: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      sub: user.id,
      role: user.role,
      exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC,
    }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    if (part.slice(0, eqIdx).trim() === name) {
      return part.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

function verifySessionToken(token: string | null, secret: string): StaffUser | null {
  if (!token) return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== token.lastIndexOf('.')) return null;
  const payloadPart = token.slice(0, dotIdx);
  const sigPart = token.slice(dotIdx + 1);
  if (!payloadPart || !sigPart) return null;

  const expectedSig = crypto.createHmac('sha256', secret).update(payloadPart).digest();
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(sigPart, 'base64url');
  } catch {
    return null;
  }
  if (expectedSig.length !== providedSig.length) return null;
  if (!crypto.timingSafeEqual(expectedSig, providedSig)) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (
    !isPlainObject(payload) ||
    typeof payload.sub !== 'string' ||
    typeof payload.exp !== 'number' ||
    payload.exp <= Math.floor(Date.now() / 1000)
  ) {
    return null;
  }

  return erpStore.getState().users.find((u) => u.id === payload.sub && u.active) ?? null;
}

function buildSessionCookie(value: string, maxAgeSec: number, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${value}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

const CAPACITOR_NATIVE_ORIGINS = new Set([
  'capacitor://localhost',
  'ionic://localhost',
  'http://localhost',
  'https://localhost',
]);

function isOriginAllowedForCsrf(
  origin: string,
  hostHeader: string | undefined,
  allowedOrigins: string[],
  allowWildcard: boolean
): boolean {
  if (allowWildcard || allowedOrigins.includes(origin) || CAPACITOR_NATIVE_ORIGINS.has(origin)) return true;
  const host = (hostHeader ?? '').trim().toLowerCase();
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function sanitizeUser(user: StaffUser): StaffUser {
  return { ...user, pin: '' };
}

function sanitizeStateForClient(state: ErpState): ErpState {
  return {
    ...state,
    users: state.users.map(sanitizeUser),
  };
}

function sanitizeRequestId(raw: string | string[] | undefined): string {
  const value = (Array.isArray(raw) ? raw[0] : raw) ?? '';
  const cleaned = value.trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
  return cleaned || crypto.randomUUID();
}

function isCompressibleContentType(contentType: unknown): boolean {
  if (typeof contentType !== 'string') return false;
  const mime = contentType.split(';')[0].trim().toLowerCase();
  return (
    mime === 'application/json' ||
    mime === 'application/javascript' ||
    mime.startsWith('text/')
  );
}

function appendVary(res: express.Response, headerName: string): void {
  const existing = res.getHeader('Vary');
  const current = Array.isArray(existing) ? existing.join(', ') : String(existing ?? '');
  const parts = current
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (!parts.includes(headerName.toLowerCase())) {
    res.append('Vary', headerName);
  }
}

function timingSafePinEquals(stored: string, candidate: string): boolean {
  const a = Buffer.from(stored, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function parsePort(raw: string | undefined, fallback = 3000): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT value: "${raw}". Expected an integer between 1 and 65535.`);
  }
  return port;
}

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const port = parsePort(env.PORT, 3000);
  const host = (env.HOST ?? '').trim() || '0.0.0.0';
  const isProd = env.NODE_ENV === 'production';

  const rawLogLevel = (env.LOG_LEVEL ?? '').trim().toLowerCase();
  let logLevel: LogLevel;
  if (!rawLogLevel) {
    logLevel = env.NODE_ENV === 'test' ? 'silent' : 'info';
  } else if (VALID_LOG_LEVELS.has(rawLogLevel as LogLevel)) {
    logLevel = rawLogLevel as LogLevel;
  } else {
    throw new Error(
      `Invalid LOG_LEVEL value: "${env.LOG_LEVEL}". Expected one of: debug, info, warn, error, silent.`
    );
  }

  const authRequired = env.AUTH_REQUIRED === 'true';
  const sessionSecret = env.SESSION_SECRET ?? '';
  if (authRequired && isProd && sessionSecret.length < 16) {
    throw new Error(
      'Invalid SESSION_SECRET: must be at least 16 characters when AUTH_REQUIRED=true in production.'
    );
  }

  const trustProxy = env.TRUST_PROXY === 'true';
  const allowDemoReset =
    env.ALLOW_DEMO_RESET !== undefined && env.ALLOW_DEMO_RESET.trim() !== ''
      ? env.ALLOW_DEMO_RESET === 'true'
      : !isProd;

  return {
    port,
    host,
    isProd,
    logLevel,
    authRequired,
    sessionSecret,
    trustProxy,
    allowDemoReset,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeInput<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeInput(item)) as T;
  }
  if (isPlainObject(value)) {
    const clean: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      clean[key] = sanitizeInput(value[key]);
    }
    return clean as T;
  }
  return value;
}

function requireId(raw: string | string[] | undefined, label = 'المعرف'): string {
  const value = ((Array.isArray(raw) ? raw[0] : raw) ?? '').trim();
  if (
    !value ||
    value.length > 128 ||
    /[\x00-\x1f\x7f/\\]/.test(value) ||
    value.includes('..')
  ) {
    throw new HttpError(400, `${label} غير صالح`);
  }
  return value;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, `الحقل المطلوب غير صالح: ${label}`);
  }
  return value;
}

function requireFiniteNumber(
  value: unknown,
  label: string,
  opts?: { positive?: boolean; nonNegative?: boolean; nonZero?: boolean }
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new HttpError(400, `القيمة الرقمية غير صالحة: ${label}`);
  }
  if (opts?.positive && value <= 0) {
    throw new HttpError(400, `يجب أن تكون القيمة أكبر من صفر: ${label}`);
  }
  if (opts?.nonNegative && value < 0) {
    throw new HttpError(400, `لا يمكن أن تكون القيمة سالبة: ${label}`);
  }
  if (opts?.nonZero && value === 0) {
    throw new HttpError(400, `يجب أن تكون القيمة غير صفرية: ${label}`);
  }
  return value;
}

function requireNonEmptyArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new HttpError(400, `يجب توفير قائمة غير فارغة: ${label}`);
  }
  return value;
}

function requireEnum<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new HttpError(400, `قيمة غير صالحة للحقل: ${label}`);
  }
  return value as T;
}

function classifyError(err: unknown): { status: number; message: string; internal: boolean } {
  if (err instanceof HttpError) {
    return { status: err.statusCode, message: err.message, internal: false };
  }
  if (
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err instanceof RangeError ||
    err instanceof URIError
  ) {
    return { status: 500, message: 'حدث خطأ داخلي في الخادم', internal: true };
  }
  if (err instanceof Error) {
    const message = err.message || 'حدث خطأ غير متوقع';
    if (message.includes('تتطلب صلاحية')) {
      return { status: 403, message, internal: false };
    }
    if (message.includes('غير موجود')) {
      return { status: 404, message, internal: false };
    }
    if (message.includes('مسبقاً') || message.includes('وردية مفتوحة حالياً')) {
      return { status: 409, message, internal: false };
    }
    return { status: 400, message, internal: false };
  }
  return { status: 500, message: 'حدث خطأ داخلي في الخادم', internal: true };
}

export async function createApp(options: CreateAppOptions = {}): Promise<express.Express> {
  const isProd = options.isProd ?? process.env.NODE_ENV === 'production';
  const enableVite = options.enableVite ?? !isProd;
  const distDir = path.resolve(options.distDir ?? path.resolve(process.cwd(), 'dist'));
  const authRequired = options.authRequired ?? process.env.AUTH_REQUIRED === 'true';
  const configuredSecret = options.sessionSecret ?? process.env.SESSION_SECRET ?? '';
  if (authRequired && isProd && configuredSecret.length < 16) {
    throw new Error(
      'Invalid SESSION_SECRET: must be at least 16 characters when AUTH_REQUIRED=true in production.'
    );
  }
  const sessionSecret = configuredSecret || crypto.randomBytes(32).toString('hex');
  const trustProxy = options.trustProxy ?? process.env.TRUST_PROXY === 'true';
  const allowDemoReset =
    options.allowDemoReset ??
    (process.env.ALLOW_DEMO_RESET !== undefined && process.env.ALLOW_DEMO_RESET.trim() !== ''
      ? process.env.ALLOW_DEMO_RESET === 'true'
      : !isProd);
  const logLevel = options.logLevel;

  const rawCors = options.corsOrigins ?? process.env.CORS_ORIGINS ?? '';
  const allowedOrigins = rawCors
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  const allowWildcard = allowedOrigins.includes('*');

  const app = express();
  app.disable('x-powered-by');
  if (trustProxy) {
    app.set('trust proxy', 1);
  }

  // Scoped per app instance for test isolation
  const startedAt = Date.now();
  let totalRequests = 0;
  let error4xx = 0;
  let error5xx = 0;
  const latencyWindow: number[] = [];
  app.use((req, res, next) => {
    const requestId = sanitizeRequestId(req.headers['x-request-id']);
    const startNs = process.hrtime.bigint();
    res.setHeader('X-Request-Id', requestId);

    const origWriteHead = res.writeHead.bind(res) as typeof res.writeHead;
    res.writeHead = ((...args: Parameters<typeof res.writeHead>) => {
      if (!res.getHeader('Server-Timing')) {
        const durMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        res.setHeader('Server-Timing', `app;dur=${durMs.toFixed(2)}`);
      }
      return origWriteHead(...args);
    }) as typeof res.writeHead;

    res.on('finish', () => {
      const durMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      totalRequests += 1;
      if (res.statusCode >= 400 && res.statusCode < 500) error4xx += 1;
      else if (res.statusCode >= 500) error5xx += 1;
      if (latencyWindow.length >= METRICS_WINDOW_SIZE) latencyWindow.shift();
      latencyWindow.push(durMs);

      const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
      log(
        level,
        'http_request',
        {
          requestId,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          durationMs: Number(durMs.toFixed(2)),
        },
        logLevel
      );
    });

    next();
  });

  app.use((req, res, next) => {
    const acceptEncoding = String(req.headers['accept-encoding'] ?? '').toLowerCase();
    if (req.method === 'HEAD' || !acceptEncoding.includes('gzip')) {
      next();
      return;
    }

    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    let mode: 'pending' | 'buffer' | 'passthrough' = 'pending';
    const chunks: Buffer[] = [];

    const toBuf = (chunk: unknown, encoding?: BufferEncoding): Buffer =>
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding ?? 'utf8');

    const decideMode = (): 'buffer' | 'passthrough' => {
      if (
        res.headersSent ||
        res.statusCode === 204 ||
        res.statusCode === 304 ||
        res.getHeader('Content-Encoding') ||
        !isCompressibleContentType(res.getHeader('Content-Type'))
      ) {
        return 'passthrough';
      }
      return 'buffer';
    };

    res.write = ((
      chunk: unknown,
      encodingOrCb?: BufferEncoding | ((error?: Error | null) => void),
      cb?: (error?: Error | null) => void
    ) => {
      if (mode === 'pending') mode = decideMode();
      if (mode === 'passthrough') {
        return (origWrite as (...a: unknown[]) => boolean)(chunk, encodingOrCb, cb);
      }
      const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      const done = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
      if (chunk !== undefined && chunk !== null) {
        chunks.push(toBuf(chunk, encoding));
      }
      done?.(null);
      return true;
    }) as typeof res.write;

    res.end = ((
      chunkOrCb?: unknown,
      encodingOrCb?: BufferEncoding | (() => void),
      cb?: () => void
    ) => {
      let chunk: unknown;
      let encoding: BufferEncoding | undefined;
      let done: (() => void) | undefined;

      if (typeof chunkOrCb === 'function') {
        done = chunkOrCb as () => void;
      } else {
        chunk = chunkOrCb;
        if (typeof encodingOrCb === 'function') {
          done = encodingOrCb;
        } else {
          encoding = encodingOrCb;
          done = cb;
        }
      }

      if (mode === 'pending') mode = decideMode();
      if (mode === 'passthrough') {
        if (chunk !== undefined && chunk !== null) {
          return encoding
            ? (origEnd as (...a: unknown[]) => express.Response)(chunk, encoding, done)
            : (origEnd as (...a: unknown[]) => express.Response)(chunk, done);
        }
        return (origEnd as (...a: unknown[]) => express.Response)(done);
      }

      if (chunk !== undefined && chunk !== null) {
        chunks.push(toBuf(chunk, encoding));
      }
      const full = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      if (full.length >= GZIP_MIN_BYTES && !res.headersSent && !res.getHeader('Content-Encoding')) {
        const compressed = gzipSync(full);
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', String(compressed.length));
        appendVary(res, 'Accept-Encoding');
        return (origEnd as (...a: unknown[]) => express.Response)(compressed, done);
      }
      return (origEnd as (...a: unknown[]) => express.Response)(full, done);
    }) as typeof res.end;

    next();
  });

  const csp = isProd
    ? "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'"
    : "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self' ws: wss:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'";

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', csp);
    if (isProd && isHttpsRequest(req)) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const isOriginAllowed =
      Boolean(origin) &&
      (allowWildcard || allowedOrigins.includes(origin!) || CAPACITOR_NATIVE_ORIGINS.has(origin!));
    if (origin) {
      if (allowWildcard) {
        res.setHeader('Access-Control-Allow-Origin', '*');
      } else if (isOriginAllowed) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.append('Vary', 'Origin');
      } else if (req.method === 'OPTIONS' && req.path.startsWith('/api/')) {
        res.status(403).json({ error: 'المصدر غير مصرح له بالوصول (CORS)' });
        return;
      }
      if (isOriginAllowed) {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      }
    }
    if (req.method === 'OPTIONS' && req.path.startsWith('/api/')) {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '2mb' }));

  app.use('/api', (req, res, next) => {
    if (MUTATING_METHODS.has(req.method)) {
      const origin = req.headers.origin;
      if (origin && !isOriginAllowedForCsrf(origin, req.headers.host, allowedOrigins, allowWildcard)) {
        res.status(403).json({ error: 'تم رفض الطلب بسبب عدم تطابق المصدر (CSRF)' });
        return;
      }
    }
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
      if (req.body === undefined) {
        req.body = {};
      } else if (!isPlainObject(req.body)) {
        res.status(400).json({ error: 'صيغة البيانات المرسلة غير صالحة (يجب أن تكون كائن JSON)' });
        return;
      } else {
        req.body = sanitizeInput(req.body);
      }
    }
    if (authRequired && MUTATING_METHODS.has(req.method) && !AUTH_EXEMPT_PATHS.has(req.path)) {
      const token = parseCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
      const sessionUser = verifySessionToken(token, sessionSecret);
      if (!sessionUser) {
        res.status(401).json({ error: 'تسجيل الدخول مطلوب' });
        return;
      }
      // Bind userId from verified session so clients cannot spoof another staff member
      req.body = isPlainObject(req.body)
        ? { ...req.body, userId: sessionUser.id }
        : { userId: sessionUser.id };
    }
    next();
  });

  const wrap =
    (handler: (req: express.Request, res: express.Response) => unknown) =>
    async (req: express.Request, res: express.Response) => {
      try {
        const result = await handler(req, res);
        if (result !== undefined && !res.headersSent) {
          res.json(result);
        }
      } catch (err) {
        const { status, message, internal } = classifyError(err);
        if (internal) {
          log(
            'error',
            'api_error',
            {
              method: req.method,
              path: req.path,
              error: err instanceof Error ? err.message : String(err),
            },
            logLevel
          );
        }
        if (!res.headersSent) {
          res.status(status).json({ error: message });
        }
      }
    };

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', version: APP_VERSION, timestamp: new Date().toISOString() });
  });

  app.get('/api/ready', (_req, res) => {
    try {
      const state = erpStore.getState();
      if (!state || !Array.isArray(state.products) || !Array.isArray(state.users)) {
        res.status(503).json({ ready: false, reason: 'store_not_loaded' });
        return;
      }
    } catch {
      res.status(503).json({ ready: false, reason: 'store_unavailable' });
      return;
    }
    if (isProd && !fs.existsSync(path.join(distDir, 'index.html'))) {
      res.status(503).json({ ready: false, reason: 'frontend_build_missing' });
      return;
    }
    res.json({ ready: true, version: APP_VERSION });
  });

  app.get('/api/metrics', (_req, res) => {
    const count = latencyWindow.length;
    const avgLatencyMs =
      count > 0
        ? Number((latencyWindow.reduce((sum, v) => sum + v, 0) / count).toFixed(2))
        : 0;
    const p95LatencyMs =
      count > 0
        ? Number(
            [...latencyWindow]
              .sort((a, b) => a - b)
              [Math.min(count - 1, Math.ceil(count * 0.95) - 1)].toFixed(2)
          )
        : 0;
    res.json({
      uptime: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
      totalRequests,
      error4xx,
      error5xx,
      avgLatencyMs,
      p95LatencyMs,
      rssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
    });
  });

  // shortcut: in-memory per-process rate limit, move to Redis if horizontally scaled
  const pinAttemptsByIp = new Map<string, number[]>();
  app.post(
    '/api/auth/verify-pin',
    wrap((req, res) => {
      if (!options.disableRateLimit) {
        const ip = req.ip || req.socket.remoteAddress || 'unknown';
        const now = Date.now();
        const cutoff = now - PIN_RATE_WINDOW_MS;
        const recent = (pinAttemptsByIp.get(ip) ?? []).filter((t) => t > cutoff);
        if (recent.length >= PIN_RATE_MAX_ATTEMPTS) {
          const retryAfter = Math.max(1, Math.ceil((recent[0] + PIN_RATE_WINDOW_MS - now) / 1000));
          res.setHeader('Retry-After', String(retryAfter));
          res.status(429).json({ error: 'تم تجاوز الحد المسموح لمحاولات التحقق من رمز PIN' });
          return;
        }
        recent.push(now);
        pinAttemptsByIp.set(ip, recent);
        if (pinAttemptsByIp.size > 1000) {
          for (const [key, times] of pinAttemptsByIp) {
            if (times.every((t) => t <= cutoff)) pinAttemptsByIp.delete(key);
          }
        }
      }

      const userId = requireString(req.body.userId, 'userId').trim();
      const pin = requireString(req.body.pin, 'pin').trim();
      const storeWithVerify = erpStore as { verifyStaffPin?: (id: string, p: string) => unknown };

      let matchedUser: StaffUser | undefined;
      if (typeof storeWithVerify.verifyStaffPin === 'function') {
        const verified = storeWithVerify.verifyStaffPin(userId, pin);
        if (verified && typeof verified === 'object') {
          matchedUser = verified as StaffUser;
        } else if (verified === true) {
          matchedUser = erpStore.getState().users.find((u) => u.id === userId && u.active);
        }
      } else {
        const candidate = erpStore.getState().users.find((u) => u.id === userId && u.active);
        if (candidate && timingSafePinEquals(candidate.pin, pin)) {
          matchedUser = candidate;
        }
      }

      if (!matchedUser) {
        res.status(401).json({ error: 'رمز PIN أو المستخدم غير صحيح' });
        return;
      }

      const token = signSessionToken(matchedUser, sessionSecret);
      res.setHeader('Set-Cookie', buildSessionCookie(token, SESSION_TTL_SEC, isHttpsRequest(req)));
      return { ok: true, user: sanitizeUser(matchedUser) };
    })
  );

  app.get(
    '/api/auth/me',
    wrap((req) => {
      const token = parseCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
      const user = verifySessionToken(token, sessionSecret);
      return { authenticated: Boolean(user), user: user ? sanitizeUser(user) : null };
    })
  );

  app.post(
    '/api/auth/logout',
    wrap((req, res) => {
      res.setHeader('Set-Cookie', buildSessionCookie('', 0, isHttpsRequest(req)));
      return { ok: true };
    })
  );

  app.get(
    '/api/bootstrap',
    wrap((req) => {
      const state = erpStore.getState();
      const trialBalance = computeTrialBalance(state.accounts, state.journalEntries);
      const summary = computeFinancialSummary(state.journalEntries, state.invoices);
      const token = parseCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
      const sessionUser = verifySessionToken(token, sessionSecret);
      return {
        state: sanitizeStateForClient(state),
        trialBalance,
        summary,
        authRequired,
        authenticatedUser: sessionUser ? sanitizeUser(sessionUser) : null,
      };
    })
  );

  app.post(
    '/api/checkout',
    wrap((req) => {
      const body = req.body as Record<string, unknown>;
      const items = requireNonEmptyArray(body.items, 'items');
      for (const item of items) {
        if (!isPlainObject(item)) throw new HttpError(400, 'صنف غير صالح في السلة');
        requireString(item.productId, 'items[].productId');
        requireFiniteNumber(item.qty, 'items[].qty', { positive: true });
      }
      const payments = requireNonEmptyArray(body.payments, 'payments');
      for (const payment of payments) {
        if (!isPlainObject(payment)) throw new HttpError(400, 'دفعة غير صالحة');
        requireString(payment.method, 'payments[].method');
        requireFiniteNumber(payment.amountMinor, 'payments[].amountMinor', { nonNegative: true });
      }
      const invoice = erpStore.finalizeSale(req.body);
      const state = erpStore.getState();
      return {
        invoice,
        state: sanitizeStateForClient(state),
        trialBalance: computeTrialBalance(state.accounts, state.journalEntries),
        summary: computeFinancialSummary(state.journalEntries, state.invoices),
      };
    })
  );

  app.post(
    '/api/invoices/:id/credit-note',
    wrap((req) => {
      const origInvoiceId = requireId(req.params.id, 'معرف الفاتورة');
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : '';
      const userId = typeof req.body?.userId === 'string' && req.body.userId.trim() ? req.body.userId : 'u-owner';
      const creditNote = erpStore.issueCreditNote({
        origInvoiceId,
        reason,
        refundMethod: req.body?.refundMethod,
        userId,
      });
      const state = erpStore.getState();
      return {
        creditNote,
        state: sanitizeStateForClient(state),
        trialBalance: computeTrialBalance(state.accounts, state.journalEntries),
        summary: computeFinancialSummary(state.journalEntries, state.invoices),
      };
    })
  );

  app.post(
    '/api/held-carts',
    wrap((req) => {
      const body = req.body as Record<string, unknown>;
      const items = requireNonEmptyArray(body.items, 'items');
      for (const item of items) {
        if (!isPlainObject(item)) throw new HttpError(400, 'صنف غير صالح في الطلب المعلق');
        requireString(item.productId, 'items[].productId');
        requireFiniteNumber(item.qty, 'items[].qty', { positive: true });
      }
      const held = erpStore.holdCart({
        ...req.body,
        label: typeof body.label === 'string' ? body.label : '',
        discountMinor: typeof body.discountMinor === 'number' && Number.isFinite(body.discountMinor) ? body.discountMinor : 0,
      });
      return { held, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/held-carts/:id/resume',
    wrap((req) => {
      const held = erpStore.resumeHeldCart(requireId(req.params.id, 'معرف الطلب المعلق'));
      return { held, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/quotations',
    wrap((req) => {
      const items = requireNonEmptyArray(req.body.items, 'items');
      for (const item of items) {
        if (!isPlainObject(item)) throw new HttpError(400, 'صنف غير صالح في عرض السعر');
        requireString(item.productId, 'items[].productId');
        requireFiniteNumber(item.qty, 'items[].qty', { positive: true });
      }
      const quotation = erpStore.createQuotation(req.body);
      return { quotation, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/quotations/:id/convert',
    wrap((req) => {
      const result = erpStore.convertQuotation(
        requireId(req.params.id, 'معرف عرض السعر'),
        typeof req.body?.userId === 'string' && req.body.userId.trim() ? req.body.userId : 'u-owner',
        req.body?.method ?? 'CARD_MADA'
      );
      const state = erpStore.getState();
      return {
        ...result,
        state: sanitizeStateForClient(state),
        trialBalance: computeTrialBalance(state.accounts, state.journalEntries),
        summary: computeFinancialSummary(state.journalEntries, state.invoices),
      };
    })
  );

  app.post(
    '/api/products',
    wrap((req) => {
      requireString(req.body.sku, 'sku');
      requireString(req.body.nameAr, 'nameAr');
      requireFiniteNumber(req.body.priceMinor, 'priceMinor', { nonNegative: true });
      const product = erpStore.upsertProduct(req.body);
      return { product, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/products/:id/toggle',
    wrap((req) => {
      const productId = requireId(req.params.id, 'معرف المنتج');
      const product = erpStore.toggleProductActive(productId, req.body?.userId);
      return { product, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/inventory/adjust',
    wrap((req) => {
      requireString(req.body.productId, 'productId');
      requireFiniteNumber(req.body.deltaQty, 'deltaQty', { nonZero: true });
      const resData = erpStore.adjustStock({
        ...req.body,
        reason: typeof req.body.reason === 'string' ? req.body.reason : '',
      });
      const state = erpStore.getState();
      return {
        ...resData,
        state: sanitizeStateForClient(state),
        trialBalance: computeTrialBalance(state.accounts, state.journalEntries),
        summary: computeFinancialSummary(state.journalEntries, state.invoices),
      };
    })
  );

  app.post(
    '/api/suppliers',
    wrap((req) => {
      requireString(req.body.name, 'name');
      const supplier = erpStore.upsertSupplier(req.body);
      return { supplier, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/suppliers/:id/pay',
    wrap((req) => {
      const supplierId = requireId(req.params.id, 'معرف المورد');
      const amountMinor = requireFiniteNumber(req.body.amountMinor, 'amountMinor', { positive: true });
      const supplier = erpStore.recordSupplierPayment({ supplierId, amountMinor });
      const state = erpStore.getState();
      return {
        supplier,
        state: sanitizeStateForClient(state),
        trialBalance: computeTrialBalance(state.accounts, state.journalEntries),
        summary: computeFinancialSummary(state.journalEntries, state.invoices),
      };
    })
  );

  app.post(
    '/api/purchases',
    wrap((req) => {
      requireString(req.body.supplierId, 'supplierId');
      requireNonEmptyArray(req.body.items, 'items');
      const po = erpStore.receivePurchaseOrder(req.body);
      const state = erpStore.getState();
      return {
        purchaseOrder: po,
        state: sanitizeStateForClient(state),
        trialBalance: computeTrialBalance(state.accounts, state.journalEntries),
        summary: computeFinancialSummary(state.journalEntries, state.invoices),
      };
    })
  );

  app.post(
    '/api/customers',
    wrap((req) => {
      requireString(req.body.name, 'name');
      requireString(req.body.phone, 'phone');
      const customer = erpStore.upsertCustomer(req.body);
      return { customer, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/customers/:id/pay-debt',
    wrap((req) => {
      const customerId = requireId(req.params.id, 'معرف العميل');
      const amountMinor = requireFiniteNumber(req.body.amountMinor, 'amountMinor', { positive: true });
      const customer = erpStore.recordCustomerDebtPayment({ customerId, amountMinor });
      const state = erpStore.getState();
      return {
        customer,
        state: sanitizeStateForClient(state),
        trialBalance: computeTrialBalance(state.accounts, state.journalEntries),
        summary: computeFinancialSummary(state.journalEntries, state.invoices),
      };
    })
  );

  app.post(
    '/api/expenses',
    wrap((req) => {
      requireFiniteNumber(req.body.amountMinor, 'amountMinor', { positive: true });
      const expense = erpStore.recordExpense(req.body);
      const state = erpStore.getState();
      return {
        expense,
        state: sanitizeStateForClient(state),
        trialBalance: computeTrialBalance(state.accounts, state.journalEntries),
        summary: computeFinancialSummary(state.journalEntries, state.invoices),
      };
    })
  );

  app.post(
    '/api/journals',
    wrap((req) => {
      requireString(req.body.memo, 'memo');
      requireNonEmptyArray(req.body.lines, 'lines');
      const entry = erpStore.postManualJournal(req.body);
      const state = erpStore.getState();
      return {
        entry,
        state: sanitizeStateForClient(state),
        trialBalance: computeTrialBalance(state.accounts, state.journalEntries),
        summary: computeFinancialSummary(state.journalEntries, state.invoices),
      };
    })
  );

  app.post(
    '/api/shifts/open',
    wrap((req) => {
      requireString(req.body.userId, 'userId');
      requireFiniteNumber(req.body.openingCashMinor, 'openingCashMinor', { nonNegative: true });
      const shift = erpStore.openShift(req.body);
      return { shift, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/shifts/cash-movement',
    wrap((req) => {
      requireEnum(req.body.type, SHIFT_MOVEMENT_TYPES, 'type');
      requireFiniteNumber(req.body.amountMinor, 'amountMinor', { positive: true });
      const shift = erpStore.addShiftCashMovement({
        ...req.body,
        reason: typeof req.body.reason === 'string' ? req.body.reason : '',
      });
      return { shift, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/shifts/close',
    wrap((req) => {
      requireFiniteNumber(req.body.declaredCashMinor, 'declaredCashMinor', { nonNegative: true });
      requireFiniteNumber(req.body.declaredCardMinor, 'declaredCardMinor', { nonNegative: true });
      const shift = erpStore.closeShiftBlind(req.body);
      return { shift, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/kds/:id/status',
    wrap((req) => {
      const id = requireId(req.params.id, 'معرف طلب المطبخ');
      const status = requireEnum(req.body.status, KDS_STATUSES, 'status');
      const order = erpStore.updateKdsStatus(id, status);
      return { order, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/tables/:id/status',
    wrap((req) => {
      const id = requireId(req.params.id, 'معرف الطاولة');
      const status = requireEnum(req.body.status, TABLE_STATUSES, 'status');
      const table = erpStore.setTableStatus(id, status);
      return { table, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/display/sync',
    wrap((req) => {
      const customerDisplay = erpStore.syncCustomerDisplay(req.body);
      return { customerDisplay };
    })
  );

  app.post(
    '/api/tax/drain',
    wrap(() => {
      const result = erpStore.drainTaxOutbox();
      return { ...result, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/products/import',
    wrap((req) => {
      if (!Array.isArray(req.body.rows)) {
        throw new HttpError(400, 'قائمة المنتجات غير صالحة');
      }
      const result = erpStore.importProductsBatch(req.body.rows);
      return { ...result, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/customers/import',
    wrap((req) => {
      if (!Array.isArray(req.body.rows)) {
        throw new HttpError(400, 'قائمة العملاء غير صالحة');
      }
      const result = erpStore.importCustomersBatch(req.body.rows);
      return { ...result, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/onboarding/clean-start',
    wrap((req) => {
      const state = erpStore.cleanStartStore(req.body && typeof req.body === 'object' ? req.body : undefined);
      return {
        state: sanitizeStateForClient(state),
        trialBalance: computeTrialBalance(state.accounts, state.journalEntries),
        summary: computeFinancialSummary(state.journalEntries, state.invoices),
      };
    })
  );

  app.post(
    '/api/config',
    wrap((req) => {
      const config = erpStore.updateConfig(req.body);
      return { config, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/coupons',
    wrap((req) => {
      requireString(req.body.code, 'code');
      requireEnum(req.body.type, COUPON_TYPES, 'type');
      requireFiniteNumber(req.body.value, 'value', { positive: true });
      const coupon = erpStore.upsertCoupon(req.body);
      return { coupon, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/coupons/:id/toggle',
    wrap((req) => {
      const coupon = erpStore.toggleCoupon(requireId(req.params.id, 'معرف الكوبون'));
      return { coupon, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/staff',
    wrap((req) => {
      requireString(req.body.name, 'name');
      requireString(req.body.pin, 'pin');
      const user = erpStore.addStaffUser(req.body);
      return { user: sanitizeUser(user), state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/staff/:id/toggle',
    wrap((req) => {
      const staffId = requireId(req.params.id, 'معرف الموظف');
      const user = erpStore.toggleStaffActive(staffId, req.body?.userId);
      return { user: sanitizeUser(user), state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/branches',
    wrap((req) => {
      requireString(req.body.code, 'code');
      requireString(req.body.nameAr, 'nameAr');
      const branch = erpStore.addBranch(req.body);
      return { branch, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/branches/:id/switch',
    wrap((req) => {
      const branch = erpStore.switchBranch(requireId(req.params.id, 'معرف الفرع'), req.body?.userId);
      return { branch, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/transfers',
    wrap((req) => {
      requireString(req.body.fromBranchId, 'fromBranchId');
      requireString(req.body.toBranchId, 'toBranchId');
      requireString(req.body.productId, 'productId');
      requireFiniteNumber(req.body.qty, 'qty', { positive: true });
      const transfer = erpStore.createBranchTransfer(req.body);
      return { transfer, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/transfers/:id/receive',
    wrap((req) => {
      const transfer = erpStore.receiveBranchTransfer(
        requireId(req.params.id, 'معرف أمر التحويل'),
        req.body?.userId
      );
      return { transfer, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/waste',
    wrap((req) => {
      requireString(req.body.productId, 'productId');
      requireFiniteNumber(req.body.qty, 'qty', { positive: true });
      const waste = erpStore.recordWaste({
        ...req.body,
        reason: typeof req.body.reason === 'string' ? req.body.reason : '',
      });
      const state = erpStore.getState();
      return {
        waste,
        state: sanitizeStateForClient(state),
        trialBalance: computeTrialBalance(state.accounts, state.journalEntries),
        summary: computeFinancialSummary(state.journalEntries, state.invoices),
      };
    })
  );

  app.post(
    '/api/raw-materials/restock',
    wrap((req) => {
      requireString(req.body.rawMaterialId, 'rawMaterialId');
      requireFiniteNumber(req.body.qty, 'qty', { positive: true });
      const rawMaterial = erpStore.restockRawMaterial(req.body);
      return { rawMaterial, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/products/:id/recipe',
    wrap((req) => {
      const productId = requireId(req.params.id, 'معرف المنتج');
      if (req.body.recipe !== undefined && !Array.isArray(req.body.recipe)) {
        throw new HttpError(400, 'قائمة مكونات الوصفة غير صالحة');
      }
      const product = erpStore.updateProductRecipe({
        productId,
        recipe: req.body?.recipe ?? [],
        userId: req.body?.userId,
      });
      return { product, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/attendance/toggle',
    wrap((req) => {
      const userId = requireString(req.body.userId, 'userId');
      const result = erpStore.toggleClockInOut(userId);
      return { ...result, state: sanitizeStateForClient(erpStore.getState()) };
    })
  );

  app.post(
    '/api/payroll/run',
    wrap((req) => {
      const payrollRun = erpStore.runPayroll(req.body ?? {});
      const state = erpStore.getState();
      return {
        payrollRun,
        state: sanitizeStateForClient(state),
        trialBalance: computeTrialBalance(state.accounts, state.journalEntries),
        summary: computeFinancialSummary(state.journalEntries, state.invoices),
      };
    })
  );

  app.post(
    '/api/demo/reset',
    wrap((_req, res) => {
      if (!allowDemoReset) {
        res.status(403).json({ error: 'Workspace reset is disabled in production' });
        return;
      }
      const state = erpStore.resetDemo();
      return {
        state: sanitizeStateForClient(state),
        trialBalance: computeTrialBalance(state.accounts, state.journalEntries),
        summary: computeFinancialSummary(state.journalEntries, state.invoices),
      };
    })
  );

  app.post(
    '/api/print/receipt',
    wrap(async (req) => {
      const invoiceId = requireString(req.body?.invoiceId, 'invoiceId');
      const state = erpStore.getState();
      const invoice = state.invoices.find((i) => i.id === invoiceId);
      if (!invoice) {
        throw new HttpError(404, 'الفاتورة غير موجودة');
      }
      const { host, port } = normalizePrinterTarget(
        req.body?.host ?? state.config.printerIp,
        req.body?.port ?? state.config.printerPort
      );
      const openDrawer =
        req.body?.openDrawer !== undefined
          ? Boolean(req.body.openDrawer)
          : Boolean(state.config.openDrawerOnCash && invoice.payments.some((p) => p.method === 'CASH'));
      const payload = buildEscPosReceipt(invoice, state.config, { openDrawer });
      try {
        await sendToTcpPrinter(host, port, payload);
      } catch (err) {
        throw new HttpError(502, err instanceof Error ? err.message : 'تعذر الاتصال بالطابعة');
      }
      return { ok: true, host, port, bytes: payload.length };
    })
  );

  app.post(
    '/api/print/test',
    wrap(async (req) => {
      const state = erpStore.getState();
      const { host, port } = normalizePrinterTarget(
        req.body?.host ?? state.config.printerIp,
        req.body?.port ?? state.config.printerPort
      );
      const payload = buildEscPosTestPage(state.config);
      try {
        await sendToTcpPrinter(host, port, payload);
      } catch (err) {
        throw new HttpError(502, err instanceof Error ? err.message : 'تعذر الاتصال بالطابعة');
      }
      return { ok: true, host, port, bytes: payload.length };
    })
  );

  app.get(
    '/api/backups',
    wrap(() => ({
      backups: erpStore.listBackups(),
      storage: erpStore.getStorageInfo(),
    }))
  );

  app.get('/api/backups/:filename/download', (req, res) => {
    try {
      const filename = requireId(req.params.filename, 'اسم الملف');
      const data = erpStore.readBackupBuffer(filename);
      res.setHeader('Content-Type', 'application/gzip');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(data);
    } catch (err) {
      const { status, message } = classifyError(err);
      res.status(status).json({ error: message });
    }
  });

  app.post(
    '/api/backup/sqlite',
    wrap(() => {
      const backup = erpStore.createSqliteBackup();
      return {
        ok: true,
        backup: { filename: backup.filename, bytes: backup.bytes, createdAt: backup.createdAt },
        backups: erpStore.listBackups(),
        storage: erpStore.getStorageInfo(),
      };
    })
  );

  app.post(
    '/api/backup',
    wrap((_req, res) => {
      const storeWithBackup = erpStore as { createBackup?: () => unknown };
      if (typeof storeWithBackup.createBackup !== 'function') {
        res.status(501).json({ error: 'النسخ الاحتياطي غير متاح حالياً' });
        return;
      }
      return { ok: true, backup: storeWithBackup.createBackup() };
    })
  );

  app.post(
    '/api/backup/restore',
    wrap((req) => {
      let state: ErpState;
      if (typeof req.body?.filename === 'string' && req.body.filename.trim()) {
        const buf = erpStore.readBackupBuffer(req.body.filename.trim());
        state = erpStore.restoreFromBuffer(buf, req.body?.userId);
      } else if (typeof req.body?.sqliteBase64 === 'string' && req.body.sqliteBase64.trim()) {
        const buf = Buffer.from(req.body.sqliteBase64.trim(), 'base64');
        state = erpStore.restoreFromBuffer(buf, req.body?.userId);
      } else {
        state = erpStore.restoreBackup(req.body?.snapshot, req.body?.userId);
      }
      return {
        ok: true,
        state: sanitizeStateForClient(state),
        trialBalance: computeTrialBalance(state.accounts, state.journalEntries),
        summary: computeFinancialSummary(state.journalEntries, state.invoices),
        backups: erpStore.listBackups(),
        storage: erpStore.getStorageInfo(),
      };
    })
  );

  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'المسار غير موجود' });
  });

  if (enableVite) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const indexHtmlPath = path.join(distDir, 'index.html');

    // Guard against encoded path traversal or null bytes before static serving
    app.use((req, res, next) => {
      let decoded: string;
      try {
        decoded = decodeURIComponent(req.path);
      } catch {
        res.status(400).json({ error: 'مسار غير صالح' });
        return;
      }
      if (decoded.includes('\0') || decoded.split('/').includes('..')) {
        res.status(400).json({ error: 'مسار غير صالح' });
        return;
      }
      const resolved = path.resolve(distDir, `.${decoded}`);
      if (resolved !== distDir && !resolved.startsWith(`${distDir}${path.sep}`)) {
        res.status(403).json({ error: 'الوصول مرفوض' });
        return;
      }
      next();
    });

    app.use(express.static(distDir, { dotfiles: 'ignore', index: false }));

    app.get('*', (_req, res) => {
      if (!fs.existsSync(indexHtmlPath)) {
        res.status(503).json({ error: 'واجهة التطبيق غير مبنية بعد' });
        return;
      }
      res.sendFile(indexHtmlPath);
    });
  }

  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      if (res.headersSent) return;
      const e = err as { status?: number; statusCode?: number; type?: string };
      if (err instanceof SyntaxError && (e.status === 400 || e.statusCode === 400) && 'body' in err) {
        res.status(400).json({ error: 'صيغة JSON غير صالحة' });
        return;
      }
      if (e?.type === 'entity.too.large' || e?.status === 413) {
        res.status(413).json({ error: 'حجم الطلب يتجاوز الحد المسموح به' });
        return;
      }
      log(
        'error',
        'server_error',
        {
          method: req.method,
          path: req.path,
          error: err instanceof Error ? err.message : String(err),
        },
        logLevel
      );
      res.status(500).json({ error: 'حدث خطأ داخلي في الخادم' });
    }
  );

  return app;
}

async function startServer() {
  const config = loadServerConfig(process.env);
  const app = await createApp({
    isProd: config.isProd,
    authRequired: config.authRequired,
    sessionSecret: config.sessionSecret,
    trustProxy: config.trustProxy,
    allowDemoReset: config.allowDemoReset,
    logLevel: config.logLevel,
  });

  const server = app.listen(config.port, config.host, () => {
    log(
      'info',
      'server_listening',
      { host: config.host, port: config.port, isProd: config.isProd },
      config.logLevel
    );
  });

  // Prevent slowloris and hung sockets
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('info', 'shutdown_initiated', { signal }, config.logLevel);
    const forceTimer = setTimeout(() => {
      log('error', 'shutdown_forced', undefined, config.logLevel);
      process.exit(1);
    }, 10_000);
    forceTimer.unref();
    server.close((err) => {
      clearTimeout(forceTimer);
      if (err) {
        log('error', 'shutdown_error', { error: err.message }, config.logLevel);
        process.exit(1);
      }
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  startServer().catch((err) => {
    log('error', 'server_start_failed', { error: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  });
}
