import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/* 版本号唯一来源：package.json */
const pkg = (() => {
  try {
    return require('../package.json');
  } catch {
    return { version: '0.0.0' };
  }
})();

const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
const FILES_DIR = path.resolve(process.env.FILES_DIR || path.join(DATA_DIR, 'files'));
const DIST_DIR = path.resolve(process.env.DIST_DIR || path.join(process.cwd(), 'web', 'dist'));

for (const dir of [DATA_DIR, FILES_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

function readOrCreateSecret() {
  const file = path.join(DATA_DIR, '.jwt-secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {
    /* first boot */
  }
  const secret = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(value));
}

function int(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  version: pkg.version || '0.0.0',
  port: int(process.env.PORT, 8080),
  host: process.env.HOST || '0.0.0.0',
  dataDir: DATA_DIR,
  filesDir: FILES_DIR,
  distDir: DIST_DIR,
  jwtSecret: readOrCreateSecret(),
  tokenTtl: process.env.TOKEN_TTL || '7d',
  allowRegistration: bool(process.env.ALLOW_REGISTRATION, true),
  maxUploadBytes: int(process.env.MAX_UPLOAD_MB, 0) > 0 ? int(process.env.MAX_UPLOAD_MB, 0) * 1024 * 1024 : 0,
  maxConcurrentTasks: Math.max(1, int(process.env.MAX_CONCURRENT_TASKS, 2)),
  maxTextPreview: 512 * 1024,
  maxSearchResults: 500,
  trustProxy: bool(process.env.TRUST_PROXY, true),
  defaultUser: { username: 'admin', password: 'admin' },
  siteName: process.env.SITE_NAME || 'FileNest',
};
