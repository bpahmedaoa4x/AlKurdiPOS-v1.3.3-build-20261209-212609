import React from 'react';
import type { LanStatus, PharmacySettings } from '../../shared/types';
import { sound } from '../utils/sound';

interface Props {
  adminInitialized: boolean;
  settings: PharmacySettings;
  lanStatus: LanStatus | null;
  onSelectManager: () => void;
  onSelectEmployee: () => void;
  onOpenLanModal: () => void;
  onToggleMute: () => void;
  onOpenPublicView: (view: 'SHORTAGES' | 'EXPIRY' | 'DIRECTORY') => void;
}

export const HourglassHome: React.FC<Props> = ({
  adminInitialized,
  settings,
  lanStatus,
  onSelectManager,
  onSelectEmployee,
  onOpenLanModal,
  onToggleMute,
  onOpenPublicView,
}) => {
  return (
    <div className="page home-page" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', minHeight: '100vh' }}>
      <div className="watermark">الكردي</div>

      <header className="row-wrap" style={{ zIndex: 2, justifyContent: 'space-between' }}>
        <div className="row">
          <img src="./alkurdi-app-icon.png" alt="شعار صيدلية الكردي" className="brand-image" />
          <div>
            <h1 style={{ margin: 0, fontSize: '1.65rem', color: '#3F1016' }}>{settings.pharmacyName}</h1>
            <small style={{ color: '#7D2A33', fontWeight: 600 }}>
              {settings.address} &bull; هاتف: {settings.phone}
            </small>
          </div>
        </div>

        <div className="row-wrap">
          <button className="btn btn-secondary" onClick={() => { sound.playClick(); onOpenLanModal(); }}>
            {lanStatus?.mode === 'SERVER'
              ? `خادم رئيسي (${lanStatus.peers.length} متصل)`
              : lanStatus?.mode === 'CLIENT'
              ? `كاشير فرعي (${lanStatus.serverIp})`
              : 'وضع جهاز مستقل (LAN)'}
          </button>
          <button className="btn btn-secondary" onClick={() => { onToggleMute(); }}>
            {settings.soundMuted ? '🔇 الصوت مكتوم' : '🔊 المؤثرات الصوتية'}
          </button>
        </div>
      </header>

      <main style={{ zIndex: 2, margin: 'auto 0', padding: '18px 0' }}>
        <div style={{ textAlign: 'center', marginBottom: 24 }}>
          <span className="badge" style={{ border: '1px solid #C8A97E', padding: '7px 18px', fontSize: '0.95rem' }}>
            بوابة الدخول الذكية &bull; اختر الدائرة المناسبة للمتابعة
          </span>
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 0,
            flexWrap: 'wrap',
            maxWidth: 1040,
            margin: '0 auto',
          }}
        >
          {/* Right Circle: Manager */}
          <div
            className="home-role-card home-role-manager"
            role="button"
            tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); sound.playClick(); onSelectManager(); } }}
            onClick={() => { sound.playClick(); onSelectManager(); }}
            style={{
              width: 300,
              height: 245,
              borderRadius: 20,
              background: 'radial-gradient(circle at 30% 25%, #7D2A33, #3F1016)',
              border: '4px solid #C8A97E',
              color: '#F5ECDC',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 28,
              textAlign: 'center',
              cursor: 'pointer',
              boxShadow: '0 24px 60px rgba(63, 16, 22, 0.38)',
              transition: 'transform 0.25s ease, box-shadow 0.25s ease',
              zIndex: 3,
            }}
            onMouseEnter={(e) => (e.currentTarget.style.transform = 'scale(1.04)')}
            onMouseLeave={(e) => (e.currentTarget.style.transform = 'scale(1)')}
          >
            <div style={{ fontSize: '2.8rem', marginBottom: 8 }}>👑</div>
            <h2 style={{ margin: '0 0 8px', fontSize: '1.55rem', color: '#F5ECDC' }}>دائرة المدير</h2>
            <p style={{ margin: '0 0 14px', fontSize: '0.92rem', color: '#E8D8BD', lineHeight: 1.5 }}>
              التقارير المالية، أرباح الموظفين، المخزون والتشغيلات، الديون، والنسخ الاحتياطي
            </p>
            <span className="badge badge-warning">
              {adminInitialized ? 'محمي بكلمة مرور المدير' : 'إعداد المدير لأول مرة'}
            </span>
          </div>

          {/* Horizontal Inverted-X Hourglass Connector */}
          <div style={{ width: 170, height: 150, position: 'relative', margin: '0 -18px', zIndex: 2 }}>
            <svg viewBox="0 0 200 160" width="100%" height="100%">
              <defs>
                <linearGradient id="hgGrad" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#3F1016" />
                  <stop offset="50%" stopColor="#C8A97E" />
                  <stop offset="100%" stopColor="#5B1B22" />
                </linearGradient>
              </defs>
              <polygon
                points="0,18 100,68 200,18 200,142 100,92 0,142"
                fill="url(#hgGrad)"
                opacity="0.9"
                stroke="#C8A97E"
                strokeWidth="3"
              />
              <circle cx="100" cy="80" r="18" fill="#FBF6EC" stroke="#5B1B22" strokeWidth="4" />
            </svg>
          </div>

          {/* Left Circle: Employees / POS */}
          <div
            className="home-role-card home-role-employee"
            role="button"
            tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); sound.playClick(); onSelectEmployee(); } }}
            onClick={() => { sound.playClick(); onSelectEmployee(); }}
            style={{
              width: 300,
              height: 245,
              borderRadius: 20,
              background: 'radial-gradient(circle at 30% 25%, #FBF6EC, #E8D8BD)',
              border: '4px solid #5B1B22',
              color: '#2B1013',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 28,
              textAlign: 'center',
              cursor: 'pointer',
              boxShadow: '0 24px 60px rgba(43, 16, 19, 0.24)',
              transition: 'transform 0.25s ease, box-shadow 0.25s ease',
              zIndex: 3,
              opacity: adminInitialized ? 1 : 0.78,
            }}
            onMouseEnter={(e) => (e.currentTarget.style.transform = 'scale(1.04)')}
            onMouseLeave={(e) => (e.currentTarget.style.transform = 'scale(1)')}
          >
            <div style={{ fontSize: '2.8rem', marginBottom: 8 }}>💊</div>
            <h2 style={{ margin: '0 0 8px', fontSize: '1.55rem', color: '#3F1016' }}>دائرة الموظفين</h2>
            <p style={{ margin: '0 0 14px', fontSize: '0.92rem', color: '#5B1B22', lineHeight: 1.5 }}>
              نقطة البيع السريعة (POS)، قارئ الباركود الليزري، الدفع المختلط، وتحصيل الديون
            </p>
            <span className="badge" style={{ background: '#5B1B22', color: '#F5ECDC' }}>
              {adminInitialized ? 'دخول برمز الموظف + PIN' : 'مقفل حتى تفعيل المدير'}
            </span>
          </div>
        </div>
      </main>

      <footer className="row-wrap" style={{ zIndex: 2, justifyContent: 'center', gap: 12 }}>
        <button className="btn btn-secondary" onClick={() => onOpenPublicView('DIRECTORY')}>
          📖 دليل أسعار الأصناف والبدائل
        </button>
        <button className="btn btn-secondary" onClick={() => onOpenPublicView('SHORTAGES')}>
          📉 سجل النواقص وحد الطلب
        </button>
        <button className="btn btn-secondary" onClick={() => onOpenPublicView('EXPIRY')}>
          ⏳ رادار الصلاحية القريبة والمنتهية
        </button>
      </footer>
    </div>
  );
};
