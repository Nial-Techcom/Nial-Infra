import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../lib/api';
import { useAuth } from '../store/auth';
import { useLicense } from '../store/license';
import { useTopology } from '../store/topology';

const SEEN = 'nf-notice-seen';
const readSeen = () => { try { return localStorage.getItem(SEEN); } catch { return null; } };

/** Blocks the app during a maintenance (licence server unreachable for 72 h); otherwise shows the message of the licence server, once. */
export function LicenseGate() {
  const { t } = useTranslation();
  const summary = useLicense((s) => s.summary);
  const user = useAuth((s) => s.user);
  const token = useAuth((s) => s.token);
  const [seen, setSeen] = useState(readSeen);
  const [busy, setBusy] = useState(false);
  if (!token || !user || !summary) return null;
  const { link, notice } = summary;

  async function retry() {
    setBusy(true);
    try {
      if (user!.role === 'admin') await api.license.check();
      await useLicense.getState().refresh();
      if (!useLicense.getState().summary?.link?.maintenance) await useTopology.getState().loadClients();
    } catch { /* still down: the screen stays */ } finally { setBusy(false); }
  }

  if (link?.maintenance) {
    return (
      <div role="alertdialog" aria-modal="true" aria-labelledby="nf-lic-title" className="fixed inset-0 z-[90] flex items-center justify-center overflow-auto bg-bg/95 p-4 backdrop-blur-sm">
        <div className="w-full max-w-md rounded-lg border border-line bg-panel p-6 shadow-2xl">
          <h2 id="nf-lic-title" className="text-lg font-semibold">{t('license.maintTitle')}</h2>
          <p className="mt-2 text-sm text-mute">{t('license.maintBody')}</p>
          {user.role === 'admin' && <p className="mt-2 text-sm">{t('license.maintAdmin')}</p>}
          <p className="mt-3 text-xs text-mute">{t('license.lastContact')} : {new Date(link.lastContactAt).toLocaleString()}</p>
          <div className="mt-4 flex gap-2">
            <button className="nf-btn nf-btn-primary" disabled={busy} onClick={() => void retry()}>{t('license.recheck')}</button>
            <button className="nf-btn" onClick={() => useAuth.getState().logout()}>{t('common.logout')}</button>
          </div>
        </div>
      </div>
    );
  }
  if (!notice || notice.id === seen) return null;
  const close = () => { try { localStorage.setItem(SEEN, notice.id); } catch { /* shown again next time */ } setSeen(notice.id); };
  return (
    <div role="alertdialog" aria-modal="true" aria-labelledby="nf-notice-title" aria-describedby="nf-notice-text" className="fixed inset-0 z-[80] flex items-center justify-center overflow-auto bg-black/60 p-4">
      <div className="w-full max-w-md rounded-lg border border-line bg-panel p-6 shadow-2xl">
        <h2 id="nf-notice-title" className="break-words text-lg font-semibold">{notice.title}</h2>
        <p id="nf-notice-text" className="mt-2 whitespace-pre-wrap break-words text-sm">{notice.message}</p>
        <button autoFocus className="nf-btn nf-btn-primary mt-4" onClick={close}>{t('license.close')}</button>
      </div>
    </div>
  );
}
