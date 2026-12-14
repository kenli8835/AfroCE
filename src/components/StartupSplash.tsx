import { useEffect, useState } from 'react';
import brandLogo from '../assets/brand-logo.png';

const HOLD_MS = 1800;
const FADE_MS = 360;

export function StartupSplash() {
  const [phase, setPhase] = useState<'show' | 'fade' | 'gone'>('show');

  useEffect(() => {
    const fadeTimer = window.setTimeout(() => setPhase('fade'), HOLD_MS);
    const goneTimer = window.setTimeout(() => setPhase('gone'), HOLD_MS + FADE_MS);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ') {
        setPhase('fade');
        window.setTimeout(() => setPhase('gone'), FADE_MS);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(fadeTimer);
      window.clearTimeout(goneTimer);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  if (phase === 'gone') return null;

  return (
    <div
      data-testid="startup-splash"
      className={`ce-splash${phase === 'fade' ? ' is-fading' : ''}`}
      role="status"
      aria-label="欢迎使用AfroCE传导骚扰测试软件"
      onClick={() => {
        setPhase('fade');
        window.setTimeout(() => setPhase('gone'), FADE_MS);
      }}
    >
      <div className="ce-splash-spacer" />
      <div className="ce-splash-center">
        <div className="ce-splash-logo-wrap">
          <img
            src={brandLogo}
            alt="AfroCE Logo"
            width={360}
            height={360}
            className="ce-splash-logo"
          />
        </div>
        <h1 className="ce-splash-title">欢迎使用AfroCE传导骚扰测试软件</h1>
        <div className="ce-splash-bar" aria-hidden="true">
          <span className="ce-splash-bar-fill" />
        </div>
      </div>
      <footer className="ce-splash-footer">本软件由kenli制作 版本 v{import.meta.env.VITE_AFROCE_VERSION}</footer>
    </div>
  );
}
