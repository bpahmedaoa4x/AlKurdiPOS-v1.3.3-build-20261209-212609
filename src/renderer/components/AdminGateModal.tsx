import React, { useState } from 'react';
import { sound } from '../utils/sound';
import { invokeApi } from '../utils/bridge';

interface Props {
  adminInitialized: boolean;
  onClose: () => void;
  onAuthenticated: () => void;
  onAdminSetupCompleted: () => void;
}

export const AdminGateModal: React.FC<Props> = ({
  adminInitialized,
  onClose,
  onAuthenticated,
  onAdminSetupCompleted,
}) => {
  const [password, setPassword] = useState('');
  const [confirmPass, setConfirmPass] = useState('');
  const [recoveryKey, setRecoveryKey] = useState('');
  const [generatedKey, setGeneratedKey] = useState<string | null>(null);
  const [recoveryMode, setRecoveryMode] = useState(false);
  const [error, setError] = useState('');

  const handleFirstSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (password.trim().length < 6) {
      sound.playError();
      return setError('كلمة المرور يجب أن تتكون من 6 خانات على الأقل');
    }
    if (password !== confirmPass) {
      sound.playError();
      return setError('كلمتا المرور غير متطابقتين');
    }
    try {
      const res = await invokeApi<{ recoveryKey: string }>('auth:setupInitialAdmin', password);
      sound.playSuccess();
      setGeneratedKey(res.recoveryKey);
    } catch (err: any) {
      sound.playError();
      setError(err?.message || 'فشل إعداد كلمة مرور المدير');
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      const res = await invokeApi<{ verified: boolean; sessionToken?: string }>('auth:loginAdmin', password);
      if (!res || !res.verified) {
        sound.playError();
        return setError('كلمة مرور المدير غير صحيحة');
      }
      sound.playSuccess();
      onAuthenticated();
    } catch (err: any) {
      sound.playError();
      setError(err?.message || 'كلمة مرور المدير غير صحيحة');
    }
  };

  const handleRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (password.trim().length < 6) {
      setError('كلمة المرور الجديدة يجب ألا تقل عن 6 خانات');
      sound.playError();
      return;
    }
    try {
      const res = await invokeApi<{ ok: boolean; newRecoveryKey?: string }>('auth:resetByRecovery', recoveryKey, password);
      sound.playSuccess();
      if (res && res.newRecoveryKey) {
        setGeneratedKey(res.newRecoveryKey);
      } else {
        onAuthenticated();
      }
    } catch (err: any) {
      sound.playError();
      setError(err?.message || 'مفتاح الاسترداد غير صحيح');
    }
  };

  if (generatedKey) {
    return (
      <div className="modal-backdrop">
        <div className="modal" style={{ textAlign: 'center' }}>
          <h2 style={{ color: '#287451' }}>✅ تم تفعيل حماية المدير بنجاح</h2>
          <p>احتفظ بمفتاح الطوارئ والاسترداد التالي في مكان آمن خارج الجهاز (يظهر مرة واحدة فقط):</p>
          <div
            style={{
              padding: 16,
              margin: '14px 0',
              borderRadius: 14,
              background: '#3F1016',
              color: '#C8A97E',
              fontSize: '1.35rem',
              fontWeight: 900,
              letterSpacing: 2,
              direction: 'ltr',
            }}
          >
            {generatedKey}
          </div>
          <div className="row" style={{ justifyContent: 'center' }}>
            <button
              className="btn btn-secondary"
              onClick={() => navigator.clipboard?.writeText(generatedKey)}
            >
              📋 نسخ مفتاح الطوارئ
            </button>
            <button
              className="btn btn-success"
              onClick={() => {
                onAdminSetupCompleted();
                onAuthenticated();
              }}
            >
              حفظت المفتاح - دخول لوحة المدير
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
        <h2 style={{ marginTop: 0 }}>
          {!adminInitialized ? '👑 إعداد كلمة مرور المدير لأول مرة' : recoveryMode ? '🔑 استعادة كلمة المرور بمفتاح الطوارئ' : '👑 دخول دائرة المدير'}
        </h2>
        {error && <div className="badge badge-danger" style={{ width: '100%', padding: 10, marginBottom: 12 }}>{error}</div>}

        {!adminInitialized ? (
          <form onSubmit={handleFirstSetup} className="grid">
            <input className="input" type="password" placeholder="كلمة مرور المدير الجديدة (6 خانات فأكثر)" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus required />
            <input className="input" type="password" placeholder="تأكيد كلمة مرور المدير" value={confirmPass} onChange={(e) => setConfirmPass(e.target.value)} required />
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="btn btn-secondary" onClick={onClose}>إلغاء</button>
              <button type="submit" className="btn">تفعيل وإنشاء مفتاح الطوارئ</button>
            </div>
          </form>
        ) : recoveryMode ? (
          <form onSubmit={handleRecovery} className="grid">
            <input className="input" placeholder="مفتاح الطوارئ (XXXXX-XXXXX-XXXXX-XXXXX)" value={recoveryKey} onChange={(e) => setRecoveryKey(e.target.value)} required />
            <input className="input" type="password" placeholder="كلمة المرور الجديدة" value={password} onChange={(e) => setPassword(e.target.value)} required />
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <button type="button" className="btn btn-secondary" onClick={() => setRecoveryMode(false)}>رجوع</button>
              <button type="submit" className="btn btn-success">تعيين كلمة المرور الجديدة</button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleLogin} className="grid">
            <input className="input" type="password" placeholder="أدخل كلمة مرور المدير" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus required />
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <button type="button" className="btn btn-secondary" onClick={() => setRecoveryMode(true)}>نسيت كلمة المرور؟</button>
              <div className="row">
                <button type="button" className="btn btn-secondary" onClick={onClose}>إلغاء</button>
                <button type="submit" className="btn">دخول</button>
              </div>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
