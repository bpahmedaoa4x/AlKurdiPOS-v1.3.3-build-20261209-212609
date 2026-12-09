import http from 'node:http';
import dgram from 'node:dgram';
import os from 'node:os';
import crypto from 'node:crypto';
import type { LanConfig, LanPeerInfo, LanStatus } from '../src/shared/types';
import { generatePairingKey } from './security';
import { LAN_FORWARDABLE_CHANNELS } from './channels';

const DISCOVERY_PORT = 41234;
const DISCOVERY_MAGIC = 'ALKURDI_POS_LAN_V1';
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB
const RATE_LIMIT_PER_MIN = 240;

export function getLocalIps(): string[] {
  const nets = os.networkInterfaces();
  const ips: string[] = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) ips.push(net.address);
    }
  }
  return ips.length ? ips : ['127.0.0.1'];
}

function safeKeyEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export class LanManager {
  private config: LanConfig;
  private server: http.Server | null = null;
  private udpSocket: dgram.Socket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private peers = new Map<string, LanPeerInfo>();
  private discoveredServers = new Map<string, { name: string; ip: string; port: number }>();
  private ipBuckets = new Map<string, { count: number; windowStart: number }>();
  private clientConnected = false;
  private latencyMs: number | null = null;
  private lastError: string | null = null;
  private rpcHandler: (method: string, args: any[], peerMeta: Partial<LanPeerInfo> & { sessionToken?: string }) => Promise<any>;

  constructor(
    initialConfig: LanConfig,
    rpcHandler: (method: string, args: any[], peerMeta: Partial<LanPeerInfo> & { sessionToken?: string }) => Promise<any>
  ) {
    this.config = this.normalizeConfig(initialConfig);
    this.rpcHandler = rpcHandler;
  }

  private normalizeConfig(cfg: LanConfig): LanConfig {
    const serverIp = (cfg.serverIp || cfg.serverHost || '192.168.43.1').trim();
    let pairingKey = (cfg.pairingKey || '').trim();
    if (cfg.mode === 'SERVER' && !pairingKey) {
      pairingKey = generatePairingKey();
    }
    return {
      ...cfg,
      serverIp,
      serverHost: serverIp,
      port: Number(cfg.port || 4545),
      deviceName: (cfg.deviceName || 'Cashier-1').trim(),
      pairingKey,
    };
  }

  public getConfig(): LanConfig {
    return this.config;
  }

  public async applyConfig(newConfig: LanConfig): Promise<LanStatus> {
    await this.stop();
    this.config = this.normalizeConfig(newConfig);
    this.lastError = null;
    if (this.config.mode === 'SERVER') {
      await this.startServer();
      this.clientConnected = true;
      this.latencyMs = 0;
    } else if (this.config.mode === 'CLIENT') {
      await this.startDiscoveryListener();
      await this.pingServer();
      this.pingTimer = setInterval(() => {
        this.pingServer().catch(() => {});
      }, 5000);
    } else {
      this.clientConnected = true;
      this.latencyMs = null;
    }
    return this.getStatus();
  }

  private checkIpRateLimit(ip: string): boolean {
    const now = Date.now();
    const b = this.ipBuckets.get(ip);
    if (!b || now - b.windowStart > 60_000) {
      this.ipBuckets.set(ip, { count: 1, windowStart: now });
      return true;
    }
    b.count += 1;
    return b.count <= RATE_LIMIT_PER_MIN;
  }

  private verifyRequestKey(req: http.IncomingMessage): boolean {
    const expected = (this.config.pairingKey || '').trim();
    if (!expected) return false;
    const provided = String(req.headers['x-lan-key'] || '').trim();
    return safeKeyEqual(provided, expected);
  }

  private async startServer(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const clientIp = (req.socket.remoteAddress || '').replace('::ffff:', '') || 'unknown';
      if (!this.checkIpRateLimit(clientIp)) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'تم تجاوز الحد المسموح للطلبات من هذا الجهاز.' }));
        return;
      }

      if (req.method === 'GET' && req.url === '/ping') {
        if (!this.verifyRequestKey(req)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'مفتاح إقران الشبكة المحلية (Pairing Key) غير صحيح.' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'AlKurdiPOS-Server', deviceName: this.config.deviceName }));
        return;
      }

      if (req.method === 'POST' && req.url === '/rpc') {
        if (!this.verifyRequestKey(req)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'غير مصرح: مفتاح إقران الشبكة المحلية غير صحيح.' }));
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let aborted = false;

        req.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_BODY_BYTES) {
            aborted = true;
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'حجم الطلب يتجاوز الحد المسموح (2MB).' }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });

        req.on('end', async () => {
          if (aborted) return;
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const method = String(payload?.method || '');
            if (!LAN_FORWARDABLE_CHANNELS.has(method)) {
              throw new Error('القناة المطلوبة غير مسموحة عبر شبكة الكاشير.');
            }
            if (payload?.args !== undefined && !Array.isArray(payload.args)) {
              throw new Error('صيغة معاملات طلب الشبكة غير صالحة.');
            }
            const peerId = String(payload.deviceId || clientIp || 'peer');
            this.peers.set(peerId, {
              deviceId: peerId,
              deviceName: String(payload.deviceName || 'جهاز كاشير'),
              ip: clientIp,
              pharmacistName: String(payload.pharmacistName || 'بدون تسجيل'),
              pharmacistCode: String(payload.pharmacistCode || '-'),
              lastSeenAt: new Date().toISOString(),
            });
            const sessionToken = String(req.headers['x-session-token'] || payload.sessionToken || '');
            const data = await this.rpcHandler(method, payload.args || [], { ...payload, ip: clientIp, sessionToken });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, data }));
          } catch (err: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'خطأ في خادم الشبكة' }));
          }
        });
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'AlKurdiPOS-Server', deviceName: this.config.deviceName }));
    });

    const server = this.server;
    await new Promise<void>((resolve, reject) => {
      const onInitialError = (error: Error) => {
        this.lastError = `تعذر تشغيل خادم الشبكة على المنفذ ${this.config.port}: ${error.message}`;
        reject(error);
      };
      server!.once('error', onInitialError);
      server!.listen(this.config.port, '0.0.0.0', () => {
        server!.off('error', onInitialError);
        resolve();
      });
    });
    server.on('error', (error) => {
      this.lastError = `خطأ في خادم الشبكة: ${error.message}`;
    });
    this.startUdpResponder();
  }

  private startUdpResponder(): void {
    try {
      this.udpSocket = dgram.createSocket('udp4');
      this.udpSocket.on('error', (error) => {
        this.lastError = `تعذر تشغيل اكتشاف الشبكة UDP: ${error.message}`;
      });
      this.udpSocket.on('message', (msg, rinfo) => {
        try {
          const parsed = JSON.parse(msg.toString('utf8'));
          if (parsed.magic === DISCOVERY_MAGIC && parsed.type === 'DISCOVER_REQ') {
            const reply = Buffer.from(
              JSON.stringify({
                magic: DISCOVERY_MAGIC,
                type: 'DISCOVER_RES',
                deviceName: this.config.deviceName,
                port: this.config.port,
              })
            );
            this.udpSocket?.send(reply, rinfo.port, rinfo.address);
          }
        } catch {}
      });
      this.udpSocket.bind(DISCOVERY_PORT);
    } catch {}
  }

  private async startDiscoveryListener(): Promise<void> {
    try {
      this.udpSocket = dgram.createSocket('udp4');
      this.udpSocket.on('error', (error) => {
        this.lastError = `تعذر تشغيل مستمع اكتشاف الشبكة: ${error.message}`;
        this.clientConnected = false;
      });
      this.udpSocket.on('message', (msg, rinfo) => {
        try {
          const parsed = JSON.parse(msg.toString('utf8'));
          if (parsed.magic === DISCOVERY_MAGIC) {
            this.discoveredServers.set(rinfo.address, {
              name: parsed.deviceName || 'الجهاز الرئيسي',
              ip: rinfo.address,
              port: parsed.port || 4545,
            });
          }
        } catch {}
      });
      this.udpSocket.bind(() => {
        try {
          this.udpSocket?.setBroadcast(true);
          const probe = Buffer.from(JSON.stringify({ magic: DISCOVERY_MAGIC, type: 'DISCOVER_REQ' }));
          this.udpSocket?.send(probe, DISCOVERY_PORT, '255.255.255.255');
        } catch {}
      });
    } catch {}
  }

  public async pingServer(): Promise<boolean> {
    if (this.config.mode !== 'CLIENT') {
      this.clientConnected = true;
      return true;
    }
    const started = Date.now();
    return new Promise<boolean>((resolve) => {
      const req = http.request(
        {
          hostname: this.config.serverIp,
          port: this.config.port,
          path: '/ping',
          method: 'GET',
          headers: { 'x-lan-key': this.config.pairingKey || '' },
          timeout: 3000,
        },
        (res) => {
          let raw = '';
          res.on('data', (c) => (raw += c));
          res.on('end', () => {
            if (res.statusCode === 200) {
              this.clientConnected = true;
              this.latencyMs = Date.now() - started;
              this.lastError = null;
              resolve(true);
            } else {
              this.clientConnected = false;
              this.latencyMs = null;
              try {
                const parsed = JSON.parse(raw);
                this.lastError = parsed.error || `HTTP ${res.statusCode}`;
              } catch {
                this.lastError = `HTTP ${res.statusCode}`;
              }
              resolve(false);
            }
          });
        }
      );
      req.on('error', (err) => {
        this.clientConnected = false;
        this.latencyMs = null;
        this.lastError = err.message || 'تعذر الوصول للخادم الرئيسي';
        resolve(false);
      });
      req.on('timeout', () => {
        req.destroy();
        this.clientConnected = false;
        this.latencyMs = null;
        this.lastError = 'انتهت مهلة الاتصال بالخادم الرئيسي';
        resolve(false);
      });
      req.end();
    });
  }

  public async callServerRpc(
    method: string,
    args: any[],
    pharmacistMeta?: { pharmacistName?: string; pharmacistCode?: string; sessionToken?: string }
  ): Promise<any> {
    const payload = JSON.stringify({
      method,
      args,
      deviceId: this.config.deviceName,
      deviceName: this.config.deviceName,
      pharmacistName: pharmacistMeta?.pharmacistName,
      pharmacistCode: pharmacistMeta?.pharmacistCode,
      sessionToken: pharmacistMeta?.sessionToken,
    });

    const started = Date.now();
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: this.config.serverIp,
          port: this.config.port,
          path: '/rpc',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
            'x-lan-key': this.config.pairingKey || '',
            'x-session-token': pharmacistMeta?.sessionToken || '',
          },
          timeout: 8000,
        },
        (res) => {
          let raw = '';
          res.on('data', (c) => (raw += c));
          res.on('end', () => {
            try {
              const parsed = JSON.parse(raw);
              if (!parsed.ok) {
                if (res.statusCode === 401) this.clientConnected = false;
                reject(new Error(parsed.error || 'فشل تنفيذ العملية على الجهاز الرئيسي'));
              } else {
                this.clientConnected = true;
                this.latencyMs = Date.now() - started;
                this.lastError = null;
                resolve(parsed.data);
              }
            } catch {
              reject(new Error('استجابة غير صالحة من الجهاز الرئيسي'));
            }
          });
        }
      );
      req.on('error', () => {
        this.clientConnected = false;
        reject(
          new Error(
            'تعذر الاتصال بالجهاز الرئيسي عبر الشبكة المحلية. تأكد من تشغيل الجهاز الرئيسي كـ (خادم) ومطابقة مفتاح الربط (Pairing Key).'
          )
        );
      });
      req.on('timeout', () => {
        req.destroy();
        this.clientConnected = false;
        reject(new Error('انتهت مهلة الاتصال بالجهاز الرئيسي عبر الشبكة المحلية'));
      });
      req.write(payload);
      req.end();
    });
  }

  public getStatus(): LanStatus {
    const now = Date.now();
    const activePeers = Array.from(this.peers.values()).filter(
      (p) => now - new Date(p.lastSeenAt).getTime() < 60_000
    );
    return {
      mode: this.config.mode,
      deviceName: this.config.deviceName,
      localIps: getLocalIps(),
      port: this.config.port,
      serverIp: this.config.serverIp,
      connected: this.config.mode === 'CLIENT' ? this.clientConnected : this.config.mode === 'SERVER' ? !this.lastError : true,
      peers: activePeers,
      connectedClients: activePeers,
      discoveredServers: Array.from(this.discoveredServers.values()),
      latencyMs: this.latencyMs,
      lastError: this.lastError,
      pairingKey: this.config.pairingKey,
      config: this.config,
    };
  }

  public async stop(): Promise<void> {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.server) {
      const server = this.server;
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
          // A stuck/idle LAN client must never prevent application shutdown.
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
        } catch {
          resolve();
        }
      });
      this.server = null;
    }
    if (this.udpSocket) {
      try {
        this.udpSocket.close();
      } catch {}
      this.udpSocket = null;
    }
  }
}
