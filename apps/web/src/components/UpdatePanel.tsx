import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { UpdateInfo } from '@nial-infra/shared';
import { api, errorText } from '../lib/api';
import { useLicense } from '../store/license';
import { useUi } from '../store/ui';

const COMMAND = './scripts/update.sh';

/** Updates (Administration). Licensed servers only: the server refuses these routes without a licence. */
export function UpdatePanel({ onLicense }: { onLicense: () => void }) {
  const { t } = useTranslation();
  const state = useLicense((x) => x.summary?.state);
  const [u, setU] = useState<UpdateInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const licensed = state === 'licensed';
  const run = async (call: () => Promise<{ update: UpdateInfo }>) => {
    setBusy(true);
    try { setU((await call()).update); } catch (e) { useUi.getState().toast(errorText(e, t), 'error'); } finally { setBusy(false); }
  };
  useEffect(() => { if (licensed) void run(api.license.update); }, [licensed]); // eslint-disable-line react-hooks/exhaustive-deps

  if (state === 'free') return (
    <div className="space-y-3 rounded border border-line p-4 text-sm">
      <p>{t('update.locked')}</p>
      <button className="nf-btn nf-btn-primary" onClick={onLicense}>{t('update.getLicense')}</button>
    </div>
  );
  if (!u) return <p className="text-sm text-mute">…</p>;
  return (
    <div className="space-y-4 text-sm">
      <div className="rounded border border-line p-3">
        <p role="status" className="font-semibold">{u.available ? t('update.available', { version: u.latest }) : u.latest ? t('update.upToDate') : t('update.unknown')}</p>
        <dl className="mt-2 grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-xs">
          <dt className="text-mute">{t('update.current')}</dt><dd>{u.current}</dd>
          <dt className="text-mute">{t('update.latest')}</dt><dd>{u.latest ?? '—'}</dd>
          <dt className="text-mute">{t('update.checkedAt')}</dt><dd>{u.checkedAt ? new Date(u.checkedAt).toLocaleString() : '—'}</dd>
        </dl>
        <button className="nf-btn mt-2" disabled={busy} onClick={() => void run(api.license.checkUpdate)}>{t('update.check')}</button>
      </div>
      {u.available && (
        <>
          <div>
            <p>{t('update.how')}</p>
            <div className="mt-2 flex gap-2">
              <input className="nf-input mono flex-1" readOnly aria-label={t('update.how')} value={COMMAND} onFocus={(e) => e.currentTarget.select()} />
              <button className="nf-btn" aria-label="Copy" onClick={() => { void navigator.clipboard?.writeText(COMMAND); useUi.getState().toast(t('license.copied')); }}>⧉</button>
            </div>
            <p className="mt-1 text-xs text-mute">{t('update.safe')}</p>
          </div>
          {u.notes && <div><p className="font-semibold">{t('update.notes')}</p><p className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-line p-3 text-xs">{u.notes}</p></div>}
        </>
      )}
    </div>
  );
}
