import React, { useState } from 'react';
import type { PharmacistAccount } from '../../shared/types';
import { sound } from '../utils/sound';

interface Props {
  onClose: () => void;
  onLoggedIn: (pharmacist: PharmacistAccount) => void;
}

export const EmployeeLoginModal: React.FC<Props> = ({ onClose, onLoggedIn }) => {
  const [code, setCode] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      const emp = await window.alkurdiApi.invoke<PharmacistAccount>('auth:loginPharmacist', code, pin);
      sound.playWelcome();
      onLoggedIn(emp);
    } catch (err: any) {
      sound.playError();
      setError(err?.message || 'بيانات الدخول غير صحيحة');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
        <h2 style={{ marginTop: 0 }}>💊 دخول الموظفين السريع (POS)</h2>
        <p style={{ color: '#5B1B22', marginTop: 0 }}>أدخل رمز الموظف (مثلاً 1 أو 2) والرمز السري (PIN)</p>
        {error && <div className="badge badge-danger" style={{ width: '100%', padding: 10, marginBottom: 12 }}>{error}</div>}
        <form onSubmit={handleSubmit} className="grid">
          <div>
            <label>رمز الموظف (Code)</label>
            <input className="input" placeholder="مثال: 1" value={code} onChange={(e) => setCode(e.target.value)} autoFocus required />
          </div>
          <div>
            <label>الرمز السري (PIN من 3 إلى 5 أرقام)</label>
            <input className="input" type="password" placeholder="••••" value={pin} onChange={(e) => setPin(e.target.value)} required />
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-secondary" onClick={onClose}>إلغاء</button>
            <button type="submit" className="btn">دخول لنقطة البيع</button>
          </div>
        </form>
      </div>
    </div>
  );
};
