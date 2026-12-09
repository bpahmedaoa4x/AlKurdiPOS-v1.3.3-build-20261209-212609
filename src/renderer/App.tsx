import React, { useCallback, useEffect, useState } from 'react';
import type {
  CustomerLedgerDetail,
  DebtPaymentReceiptData,
  LanConfig,
  LanStatus,
  PharmacistAccount,
  PharmacySettings,
  SaleRecord,
} from '../shared/types';
import { sound } from './utils/sound';
import { SplashScreen } from './components/SplashScreen';
import { HourglassHome } from './components/HourglassHome';
import { LanModal } from './components/LanModal';
import { AdminGateModal } from './components/AdminGateModal';
import { EmployeeLoginModal } from './components/EmployeeLoginModal';
import { SalesScreen } from './components/SalesScreen';
import { ManagerArea } from './components/ManagerArea';
import { PublicViews, PublicViewMode } from './components/PublicViews';
import { ReceiptPrintView } from './components/ReceiptPrintView';
import { BRIDGE_UNAVAILABLE_MESSAGE, getAlkurdiBridge, hasAlkurdiBridge } from './utils/bridge';

const DEFAULT_SETTINGS: PharmacySettings = {
  pharmacyName: 'صيدلية الكردي',
  address: 'السودان - الخرطوم',
  phone: '0912345678',
  receiptFooter: 'نتمنى لكم دوام الصحة والعافية - صيدلية الكردي',
  maxCashierDiscountPercent: 10,
  nearExpiryDays: 90,
  soundMuted: false,
  lanMode: 'STANDALONE',
  lanDeviceName: 'الجهاز الرئيسي',
  lanPort: 4545,
  lanServerIp: '192.168.43.1',
};

export default function App() {
  const [booting, setBooting] = useState(true);
  const [startupError, setStartupError] = useState<string | null>(null);
  const [adminInitialized, setAdminInitialized] = useState(false);
  const [settings, setSettings] = useState<PharmacySettings>(DEFAULT_SETTINGS);
  const [lanStatus, setLanStatus] = useState<LanStatus | null>(null);

  const [screen, setScreen] = useState<'HOME' | 'POS' | 'MANAGER' | 'PUBLIC'>('HOME');
  const [publicMode, setPublicMode] = useState<PublicViewMode>('DIRECTORY');
  const [activePharmacist, setActivePharmacist] = useState<PharmacistAccount | null>(null);

  const [showAdminModal, setShowAdminModal] = useState(false);
  const [showEmpModal, setShowEmpModal] = useState(false);
  const [showLanModal, setShowLanModal] = useState(false);

  const [printSale, setPrintSale] = useState<SaleRecord | null>(null);
  const [printDebt, setPrintDebt] = useState<DebtPaymentReceiptData | null>(null);
  const [printStatement, setPrintStatement] = useState<CustomerLedgerDetail | null>(null);

  const refreshBootState = useCallback(async () => {
    if (!hasAlkurdiBridge()) {
      setStartupError(BRIDGE_UNAVAILABLE_MESSAGE);
      return;
    }

    try {
      const api = getAlkurdiBridge();
      const [init, cfg] = await Promise.all([
        api.invoke<boolean>('auth:isAdminInitialized'),
        api.invoke<PharmacySettings>('settings:get'),
      ]);
      setAdminInitialized(Boolean(init));
      if (cfg) {
        setSettings(cfg);
        sound.setMuted(Boolean(cfg.soundMuted));
      }
      // LAN is optional; a LAN-only failure must not block local pharmacy use.
      try {
        const lan = await api.invoke<LanStatus>('lan:status');
        if (lan) setLanStatus(lan);
      } catch {
        setLanStatus(null);
      }
      setStartupError(null);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      setStartupError(`تعذر تهيئة خدمات البرنامج: ${detail}`);
    }
  }, []);

  useEffect(() => {
    refreshBootState().finally(() => {
      setTimeout(() => setBooting(false), 850);
    });
    // Poll LAN status without stacking requests or forcing a full React tree
    // render every few seconds when nothing has changed. This matters on
    // long-running pharmacy PCs with large product / invoice tables.
    let disposed = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pollLanStatus = async () => {
      if (disposed || inFlight || !hasAlkurdiBridge() || startupError) return;
      inFlight = true;
      try {
        const next = await window.alkurdiApi.invoke<LanStatus>('lan:status');
        if (!disposed && next) {
          setLanStatus((previous) => {
            if (previous && JSON.stringify(previous) === JSON.stringify(next)) return previous;
            return next;
          });
        }
      } catch {
        // A temporary LAN failure must not interrupt local sales or manager UI.
      } finally {
        inFlight = false;
        if (!disposed) timer = setTimeout(pollLanStatus, 15000);
      }
    };
    timer = setTimeout(pollLanStatus, 15000);
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [refreshBootState, startupError]);

  const exitManager = useCallback(async () => {
    try {
      await window.alkurdiApi.invoke('auth:logout');
    } catch {
      // The session may already have expired.
    } finally {
      setScreen('HOME');
    }
  }, []);

  const triggerPrint = () => {
    setTimeout(() => {
      window.alkurdiApi.invoke('print:currentWindow').catch(() => window.print());
    }, 180);
  };

  if (booting) return <SplashScreen />;

  if (startupError) {
    return (
      <div
        className="app-shell"
        style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24, direction: 'rtl' }}
      >
        <section className="modal" role="alert" style={{ width: 'min(620px, 100%)', textAlign: 'center' }}>
          <h2 style={{ color: '#8B2635' }}>تعذر تشغيل خدمات البرنامج</h2>
          <p>{startupError}</p>
          <p style={{ color: '#766', fontSize: 13 }}>
            لم يتم فتح شاشة المدير أو الكاشير لأن الاتصال الداخلي لم يثبت سلامته. بيانات قاعدة البيانات لم تُحذف.
          </p>
          <button className="btn" onClick={() => window.location.reload()}>إعادة المحاولة</button>
        </section>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <div className="no-print" style={{ minHeight: '100%' }}>
        {screen === 'HOME' && (
          <HourglassHome
            adminInitialized={adminInitialized}
            settings={settings}
            lanStatus={lanStatus}
            onSelectManager={() => setShowAdminModal(true)}
            onSelectEmployee={() => {
              if (!adminInitialized) {
                setShowAdminModal(true);
              } else {
                setShowEmpModal(true);
              }
            }}
            onOpenLanModal={() => setShowLanModal(true)}
            onToggleMute={async () => {
              const nextMuted = !settings.soundMuted;
              sound.setMuted(nextMuted);
              const updated = await window.alkurdiApi.invoke<PharmacySettings>('settings:update', { soundMuted: nextMuted });
              setSettings(updated);
            }}
            onOpenPublicView={(v) => {
              setPublicMode(v);
              setScreen('PUBLIC');
            }}
          />
        )}

        {screen === 'POS' && activePharmacist && (
          <SalesScreen
            pharmacist={activePharmacist}
            settings={settings}
            lanStatus={lanStatus}
            onExit={async () => {
              // P1-01: revoke the pharmacist session on exit — a stale preload
              // token must not survive into the home screen.
              try {
                await window.alkurdiApi.invoke('auth:logout');
              } catch {
                // already logged out — nothing to do
              }
              setActivePharmacist(null);
              setScreen('HOME');
            }}
            onPrintSale={(sale) => {
              setPrintDebt(null);
              setPrintStatement(null);
              setPrintSale(sale);
              triggerPrint();
            }}
            onPrintDebtReceipt={(receipt) => {
              setPrintSale(null);
              setPrintStatement(null);
              setPrintDebt(receipt);
              triggerPrint();
            }}
            onPrintStatement={(st) => {
              setPrintSale(null);
              setPrintDebt(null);
              setPrintStatement(st);
              triggerPrint();
            }}
          />
        )}

        {screen === 'MANAGER' && (
          <ManagerArea
            settings={settings}
            lanStatus={lanStatus}
            onExit={exitManager}
            onSettingsChanged={(s) => {
              setSettings(s);
              sound.setMuted(s.soundMuted);
            }}
            onOpenLanModal={() => setShowLanModal(true)}
          />
        )}

        {screen === 'PUBLIC' && (
          <PublicViews
            view={publicMode}
            settings={settings}
            onBack={() => setScreen('HOME')}
            onChangeView={setPublicMode}
          />
        )}

        {showAdminModal && (
          <AdminGateModal
            adminInitialized={adminInitialized}
            onClose={() => setShowAdminModal(false)}
            onAdminSetupCompleted={() => setAdminInitialized(true)}
            onAuthenticated={() => {
              setShowAdminModal(false);
              setScreen('MANAGER');
            }}
          />
        )}

        {showEmpModal && (
          <EmployeeLoginModal
            onClose={() => setShowEmpModal(false)}
            onLoggedIn={(emp) => {
              setShowEmpModal(false);
              setActivePharmacist(emp);
              setScreen('POS');
            }}
          />
        )}

        {showLanModal && (
          <LanModal
            status={lanStatus}
            adminInitialized={adminInitialized}
            isManagerUnlocked={screen === 'MANAGER'}
            onClose={() => setShowLanModal(false)}
            onSaveConfig={async (cfg: LanConfig) => {
              const st = await window.alkurdiApi.invoke<LanStatus>('lan:apply', cfg);
              setLanStatus(st);
              await refreshBootState();
            }}
          />
        )}
      </div>

      <ReceiptPrintView
        settings={settings}
        sale={printSale}
        debtReceipt={printDebt}
        statement={printStatement}
      />
    </div>
  );
}
