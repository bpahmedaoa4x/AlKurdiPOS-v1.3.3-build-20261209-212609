import React, { useState } from 'react';
import type { LanConfig, LanMode, LanStatus } from '../../shared/types';

interface Props {
  status: LanStatus | null;
  adminInitialized?: boolean;
  isManagerUnlocked?: boolean;
  onClose: () => void;
  onSaveConfig: (cfg: LanConfig) => Promise<void>;
}

export const LanModal: React.FC<Props> = ({
  status,
  adminInitialized = false,
  isManagerUnlocked = false,
  onClose,
  onSaveConfig,
}) => {
  const [mode, setMode] = useState<LanMode>(status?.mode || 'STANDALONE');
  const [deviceName, setDeviceName] = useState(status?.deviceName || 'Cashier-1');
  const [port, setPort] = useState(status?.port || 4545);
  const [serverIp, setServerIp] = useState(status?.serverIp || '192.168.43.1');
  const [pairingKey, setPairingKey] = useState(status?.pairingKey || '');
  const [adminPassword, setAdminPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const requiresAdminPassword = adminInitialized && !isManagerUnlocked;

  const handleSave = async () => {
    setErr('');
    if (requiresAdminPassword && !adminPassword.trim()) {
      setErr('يرجى إدخال كلمة مرور المدير لتعديل إعدادات الشبكة من الشاشة الرئيسية.');
      return;
    }
    setSaving(true);
    try {
      await onSaveConfig({
        mode,
        deviceName: deviceName.trim() || 'Cashier-1',
        port: Number(port) || 4545,
        serverIp: serverIp.trim() || '192.168.43.1',
        serverHost: serverIp.trim() || '192.168.43.1',
        pairingKey: pairingKey.trim(),
        ...(requiresAdminPassword ? { adminPassword } : {}),
      });
      onClose();
    } catch (e: any) {
      setErr(e?.message || 'فشل تطبيق إعدادات الشبكة المحلية');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" style={{ width: 620 }} onClick={(e) => e.stopPropagation()}>
        <div className="row-between" style={{ marginBottom: 14 }}>
          <h3 style={{ margin: 0, color: '#3F1016' }}>🌐 إعدادات الربط الشبكي المحلي (Hotspot / LAN)</h3>
          <button className="btn btn-secondary" onClick={onClose}>إغلاق ✕</button>
        </div>

        <div className="card" style={{ background: '#FFF4E5', border: '1px solid #D7A34A', marginBottom: 12 }}>
          <strong style={{ color: '#7A3E00' }}>تنبيه أمان الشبكة:</strong>
          <div style={{ fontSize: 12, lineHeight: 1.7, marginTop: 4, color: '#5F420D' }}>
            الاتصال المحلي الحالي يستخدم HTTP بدون تشفير للنقل. شغّل أجهزة الصيدلية على Hotspot أو شبكة WPA2/WPA3 قوية ومعزولة عن الضيوف، ولا تستخدم شبكة عامة أو مفتوحة. لا تعتبر مفتاح الإقران بديلاً عن حماية شبكة الواي فاي.
          </div>
        </div>

        <div className="card" style={{ background: '#FBF5EA', marginBottom: 12 }}>
          <div style={{ fontSize: 13, marginBottom: 6 }}>
            <strong>عناوين هذا الجهاز (IPv4):</strong> {(status?.localIps || ['127.0.0.1']).join(' ، ')}
          </div>
          <div style={{ fontSize: 13, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <span>
              <strong>الحالة الفعلية:</strong>{' '}
              {status?.connected ? (
                <span style={{ color: '#246B43', fontWeight: 700 }}>
                  ● متصل {typeof status?.latencyMs === 'number' ? `(${status.latencyMs} ms)` : ''}
                </span>
              ) : (
                <span style={{ color: '#B4232C', fontWeight: 700 }}>● غير متصل بالخادم</span>
              )}
            </span>
            {status?.lastError && <span style={{ color: '#B4232C', fontSize: 12 }}>({status.lastError})</span>}
          </div>
        </div>

        {err && <div className="badge badge-danger" style={{ marginBottom: 10, display: 'block', padding: 10 }}>{err}</div>}

        <div className="grid grid-2" style={{ marginBottom: 12 }}>
          <div>
            <label>وضع تشغيل هذا الجهاز</label>
            <select className="select" value={mode} onChange={(e) => setMode(e.target.value as LanMode)}>
              <option value="STANDALONE">جهاز مستقل (Standalone)</option>
              <option value="SERVER">الجهاز الرئيسي - خادم الصيدلية (Server)</option>
              <option value="CLIENT">كاشير فرعي يتصل بالرئيسي (Client)</option>
            </select>
          </div>
          <div>
            <label>اسم هذا الجهاز</label>
            <input className="input" value={deviceName} onChange={(e) => setDeviceName(e.target.value)} />
          </div>
          <div>
            <label>منفذ الشبكة (Port)</label>
            <input className="input" type="number" value={port} onChange={(e) => setPort(Number(e.target.value))} />
          </div>
          <div>
            <label>مفتاح الإقران الأمني (Pairing Key)</label>
            <input
              className="input"
              placeholder="يُولّد تلقائياً في الخادم ويُنسخ للفرعي"
              value={pairingKey}
              onChange={(e) => setPairingKey(e.target.value)}
            />
          </div>
        </div>

        {mode === 'CLIENT' && (
          <div style={{ marginBottom: 12 }}>
            <label>عنوان IP للجهاز الرئيسي (Server IP)</label>
            <input className="input" value={serverIp} onChange={(e) => setServerIp(e.target.value)} />
            {(status?.discoveredServers || []).length > 0 && (
              <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {status!.discoveredServers.map((srv) => (
                  <button
                    key={srv.ip}
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => {
                      setServerIp(srv.ip);
                      setPort(srv.port);
                    }}
                  >
                    استخدام الخادم المكتشف: {srv.name} ({srv.ip}:{srv.port})
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {requiresAdminPassword && (
          <div style={{ marginBottom: 12 }}>
            <label style={{ fontWeight: 700, color: '#3F1016' }}>🔒 كلمة مرور المدير (لتأكيد حفظ إعدادات الشبكة)</label>
            <input
              className="input"
              type="password"
              placeholder="أدخل كلمة مرور المدير..."
              value={adminPassword}
              onChange={(e) => setAdminPassword(e.target.value)}
            />
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button className="btn btn-secondary" onClick={onClose}>إلغاء</button>
          <button className="btn btn-gold" disabled={saving} onClick={handleSave}>
            {saving ? 'جارٍ الحفظ...' : 'حفظ وتطبيق إعدادات الشبكة'}
          </button>
        </div>
      </div>
    </div>
  );
};
