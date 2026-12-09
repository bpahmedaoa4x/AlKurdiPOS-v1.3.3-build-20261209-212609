import React from 'react';

export const SplashScreen: React.FC = () => {
  return (
    <div
      style={{
        height: '100vh',
        display: 'grid',
        placeItems: 'center',
        background: 'radial-gradient(circle at center, #5B1B22 0%, #3F1016 75%)',
        color: '#F5ECDC',
        textAlign: 'center',
      }}
    >
      <div style={{ animation: 'modalEnter 0.6s ease' }}>
        <img src="./alkurdi-app-icon.png" alt="شعار صيدلية الكردي" className="splash-logo" />
        <h1 style={{ margin: '0 0 8px', fontSize: '2.5rem', color: '#F5ECDC' }}>صيدلية الكردي</h1>
        <p style={{ margin: 0, color: '#C8A97E', fontSize: '1.08rem' }}>
          Al-Kurdi Pharmacy POS &bull; نظام المبيعات والإدارة الصيدلانية المتكامل
        </p>
      </div>
    </div>
  );
};
