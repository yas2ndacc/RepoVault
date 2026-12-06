import { useEffect } from 'react';
import { Navigate } from 'react-router';
import { useApp } from '../store';
import { Library } from './Library';
import { SetupWizard } from './SetupWizard';
import { ErrorView, Loading, NeedsInstall, NoAccess } from './Status';
import { Unlock } from './Unlock';

/** SPEC §5.1: lock after inactivity (default 15 min). */
function useAutoLock() {
  const phase = useApp((s) => s.phase);
  useEffect(() => {
    if (phase !== 'unlocked') return;
    const { touch } = useApp.getState();
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    events.forEach((e) => window.addEventListener(e, touch, { passive: true }));
    const timer = window.setInterval(() => {
      const s = useApp.getState();
      if (Date.now() - s.lastActivity > s.settings.autoLockMinutes * 60_000) s.lock();
    }, 15_000);
    return () => {
      events.forEach((e) => window.removeEventListener(e, touch));
      window.clearInterval(timer);
    };
  }, [phase]);
}

export function AppShell() {
  const phase = useApp((s) => s.phase);
  const init = useApp((s) => s.init);
  useAutoLock();
  useEffect(() => {
    if (useApp.getState().phase === 'loading') void init();
  }, [init]);

  switch (phase) {
    case 'loading':
      return <Loading />;
    case 'signed-out':
      return <Navigate to="/" replace />;
    case 'needs-install':
      return <NeedsInstall />;
    case 'no-access':
      return <NoAccess />;
    case 'setup':
      return <SetupWizard />;
    case 'locked':
      return <Unlock />;
    case 'unlocked':
      return <Library />;
    case 'error':
      return <ErrorView />;
  }
}
