import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type UserRole = 'MANAGER' | 'PHARMACIST' | 'CASHIER' | 'AUDITOR';

export interface ActiveSession {
  token: string;
  userId: number;
  code: string;
  name: string;
  role: UserRole;
  createdAt: number;
  expiresAt: number;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const MAX_ATTEMPTS = 5;
const BASE_LOCK_MS = 30_000;

interface RateEntry {
  failures: number;
  lockedUntil: number;
}

const rateBuckets = new Map<string, RateEntry>();
const sessions = new Map<string, ActiveSession>();

export function checkRateLimit(bucketKey: string): void {
  const entry = rateBuckets.get(bucketKey);
  if (!entry) return;
  const now = Date.now();
  if (entry.lockedUntil > now) {
    const waitSec = Math.ceil((entry.lockedUntil - now) / 1000);
    throw new Error(`تم قفل المحاولات مؤقتاً لحماية النظام. يرجى الانتظار ${waitSec} ثانية.`);
  }
}

export function recordAuthResult(bucketKey: string, success: boolean): void {
  if (success) {
    rateBuckets.delete(bucketKey);
    return;
  }
  const prev = rateBuckets.get(bucketKey) || { failures: 0, lockedUntil: 0 };
  const failures = prev.failures + 1;
  let lockedUntil = 0;
  if (failures >= MAX_ATTEMPTS) {
    const multiplier = Math.min(8, Math.pow(2, failures - MAX_ATTEMPTS));
    lockedUntil = Date.now() + BASE_LOCK_MS * multiplier;
  }
  rateBuckets.set(bucketKey, { failures, lockedUntil });
}

export function clearRateLimitsForTests(): void {
  rateBuckets.clear();
}

export function hashSecret(secret: string, saltHex?: string): { salt: string; hash: string } {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(secret), salt, 64).toString('hex');
  return { salt, hash: derived };
}

export function verifySecret(secret: string, saltHex: string, expectedHashHex: string): boolean {
  if (!secret || !saltHex || !expectedHashHex) return false;
  try {
    const { hash } = hashSecret(secret, saltHex);
    const a = Buffer.from(hash, 'hex');
    const b = Buffer.from(expectedHashHex, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function generateRecoveryKey(): string {
  const p1 = crypto.randomBytes(2).toString('hex').toUpperCase();
  const p2 = crypto.randomBytes(2).toString('hex').toUpperCase();
  const p3 = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `KURDI-${p1}-${p2}-${p3}`;
}

export function generatePairingKey(): string {
  return crypto.randomBytes(12).toString('hex').toUpperCase();
}

export function mapRoleTitleToRole(roleTitle: string): UserRole {
  const t = String(roleTitle || '').trim().toUpperCase();
  // Never infer elevated privileges from a substring such as "مدير مناوب".
  // Roles must match one of these explicit canonical labels exactly.
  if (t === 'مدير' || t === 'MANAGER') return 'MANAGER';
  if (t === 'مراجع' || t === 'AUDITOR') return 'AUDITOR';
  if (t === 'كاشير' || t === 'CASHIER') return 'CASHIER';
  return 'PHARMACIST';
}

export function createSession(user: { id: number; code: string; name: string; role: UserRole }): ActiveSession {
  const now = Date.now();
  const token = crypto.randomBytes(32).toString('hex');
  const session: ActiveSession = {
    token,
    userId: user.id,
    code: user.code,
    name: user.name,
    role: user.role,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  };
  sessions.set(token, session);
  return session;
}

export function getValidSession(token?: string | null): ActiveSession | null {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (Date.now() > s.expiresAt) {
    sessions.delete(token);
    return null;
  }
  s.expiresAt = Date.now() + SESSION_TTL_MS;
  return s;
}

export function revokeSession(token?: string | null): void {
  if (token) sessions.delete(token);
}

export function revokeSessionsForUser(userId: number): void {
  for (const [token, session] of sessions.entries()) {
    if (session.userId === Number(userId)) sessions.delete(token);
  }
}

export function revokeSessionsForRole(role: UserRole, exceptToken?: string): void {
  for (const [token, session] of sessions.entries()) {
    if (session.role === role && token !== exceptToken) sessions.delete(token);
  }
}

export function revokeAllSessions(): void {
  sessions.clear();
}

export function ensureSystemSecrets(userDataDir: string): { hmacKey: Buffer; backupKey: Buffer } {
  const secretFile = path.join(userDataDir, '.alkurdi-keystore.json');
  fs.mkdirSync(userDataDir, { recursive: true });
  if (fs.existsSync(secretFile)) {
    let parsed: any;
    try {
      parsed = JSON.parse(fs.readFileSync(secretFile, 'utf8'));
    } catch {
      throw new Error('ملف مفاتيح الحماية تالف أو غير مقروء. أوقف التشغيل ولا تحذف الملف؛ استعد نسخة الملف الأصلية قبل فتح قاعدة البيانات حتى لا تفقد القدرة على فك النسخ المشفرة.');
    }
    const validHex = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
    if (!validHex(parsed?.hmacKeyHex) || !validHex(parsed?.backupKeyHex)) {
      throw new Error('ملف مفاتيح الحماية موجود لكنه ناقص أو غير صالح. لم يتم توليد مفاتيح بديلة حفاظاً على النسخ الاحتياطية وسجل التدقيق القديم. استعد ملف المفاتيح الأصلي.');
    }
    return { hmacKey: Buffer.from(parsed.hmacKeyHex, 'hex'), backupKey: Buffer.from(parsed.backupKeyHex, 'hex') };
  }

  const hmacKey = crypto.randomBytes(32);
  const backupKey = crypto.randomBytes(32);
  const payload = JSON.stringify({ hmacKeyHex: hmacKey.toString('hex'), backupKeyHex: backupKey.toString('hex') }, null, 2);
  const temp = `${secretFile}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, secretFile);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch {}
    // Another process may have created a valid file at the same time.
    if (!fs.existsSync(secretFile)) throw err;
    return ensureSystemSecrets(userDataDir);
  }
  return { hmacKey, backupKey };
}

export function computeAuditHmac(
  hmacKey: Buffer | string,
  payload: {
    prevHash: string;
    action: string;
    actor?: string;
    actorName?: string;
    details?: string;
    detailsJson?: string;
    timestamp?: string;
    createdAt?: string;
  }
): string {
  const keyBuf = typeof hmacKey === "string" ? Buffer.from(hmacKey, "hex") : hmacKey;
  const detailsStr = payload.detailsJson ?? payload.details ?? "";
  const ts = payload.timestamp ?? payload.createdAt ?? "";
  const act = payload.actor ?? payload.actorName ?? "";
  const data = `${payload.prevHash}|${payload.action}|${act}|${detailsStr}|${ts}`;
  return crypto.createHmac("sha256", keyBuf).update(data, "utf8").digest("hex");
}

const BACKUP_MAGIC = Buffer.from('AKBKV1', 'ascii');
const BACKUP_PASS_MAGIC = Buffer.from('AKBKP1', 'ascii');

export function deriveKeyFromPassphrase(passphrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(String(passphrase).trim(), salt, 32);
}

export function encryptBackupWithPassphrase(plainSqliteBuffer: Buffer, passphrase: string): Buffer {
  if (!passphrase || String(passphrase).trim().length < 4) {
    throw new Error('كلمة مرور تشفير النسخة الاحتياطية يجب ألا تقل عن 4 خانات.');
  }
  const salt = crypto.randomBytes(16);
  const keyBuf = deriveKeyFromPassphrase(passphrase, salt);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const encrypted = Buffer.concat([cipher.update(plainSqliteBuffer), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([BACKUP_PASS_MAGIC, salt, iv, authTag, encrypted]);
}

export function isPassphraseEncryptedBackup(fileBuffer: Buffer): boolean {
  return fileBuffer.length >= 6 + 16 + 12 + 16 && fileBuffer.subarray(0, 6).equals(BACKUP_PASS_MAGIC);
}

export function decryptBackupBuffer(fileBuffer: Buffer, backupKey: Buffer | string, passphrase?: string): Buffer {
  if (fileBuffer.length >= 16 && fileBuffer.subarray(0, 15).toString('ascii') === 'SQLite format 3') {
    return fileBuffer;
  }
  if (isPassphraseEncryptedBackup(fileBuffer)) {
    if (!passphrase || !String(passphrase).trim()) {
      throw new Error('هذه النسخة الاحتياطية مشفرة بكلمة مرور قابلة للنقل؛ يرجى إدخال كلمة المرور أو مفتاح الطوارئ لفك التشفير.');
    }
    const salt = fileBuffer.subarray(6, 22);
    const iv = fileBuffer.subarray(22, 34);
    const authTag = fileBuffer.subarray(34, 50);
    const ciphertext = fileBuffer.subarray(50);
    try {
      const keyBuf = deriveKeyFromPassphrase(passphrase, salt);
      const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error('كلمة مرور فك تشفير النسخة الاحتياطية غير صحيحة أو الملف تالف.');
    }
  }
  const keyBuf = typeof backupKey === 'string' ? Buffer.from(backupKey, 'hex') : backupKey;
  if (fileBuffer.length < 6 + 12 + 16 || !fileBuffer.subarray(0, 6).equals(BACKUP_MAGIC)) {
    throw new Error('صيغة ملف النسخة الاحتياطية غير صالحة أو غير مدعومة.');
  }
  const iv = fileBuffer.subarray(6, 18);
  const authTag = fileBuffer.subarray(18, 34);
  const ciphertext = fileBuffer.subarray(34);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('تعذر فك تشفير النسخة الاحتياطية بمفتاح هذا الجهاز. إذا كانت النسخة مأخوذة من جهاز آخر يرجى استخدام النسخة المشفرة بكلمة مرور.');
  }
}

export function encryptBackupBuffer(plainSqliteBuffer: Buffer, backupKey: Buffer | string): Buffer {
  const keyBuf = typeof backupKey === 'string' ? Buffer.from(backupKey, 'hex') : backupKey;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const encrypted = Buffer.concat([cipher.update(plainSqliteBuffer), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([BACKUP_MAGIC, iv, authTag, encrypted]);
}

export function redactSensitiveDetails(details: string): string {
  if (!details) return '';
  return details
    .replace(/"(password|pin|newPassword|currentPassword|adminOverridePassword|managerOverridePassword|recoveryKey|pairingKey|lanPairingKey)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"')
    .slice(0, 4000);
}

export function hasRolePermission(role: UserRole, allowedRoles: UserRole[]): boolean {
  return allowedRoles.includes(role);
}

export const encryptBufferAesGcm = encryptBackupBuffer;
export const decryptBufferAesGcm = decryptBackupBuffer;
