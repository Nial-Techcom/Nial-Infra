import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { licenseRequestMailto, type LicenseStatus } from '@nial-infra/shared';
import { api, errorText } from '../lib/api';
import { useLicense } from '../store/license';
import { useUi } from '../store/ui';
import { Field } from './ui';

/** Licence, link with the licence server, request / install a licence (Administration). */
export function LicensePanel({ onChange }: { onChange?: () => void }) {
  const { t } = useTranslation();
  const link = useLicense((x) => x.summary?.link);
  const [s, setS] = useState<LicenseStatus | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const fail = (e: unknown) => useUi.getState().toast(errorText(e, t), 'error');
  useEffect(() => { api.license.get().then((r) => setS(r.license)).catch(fail); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Waiting for Nial-Tech: show the licence as soon as it arrives.
  const pending = s?.request === 'pending';
  useEffect(() => {
    if (!pending) return;
    const i = setInterval(() => { api.license.get().then((r) => { setS(r.license); if (r.license.request !== 'pending') { void useLicense.getState().refresh(); onChange?.(); } }).catch(() => undefined); }, 15_000);
    return () => clearInterval(i);
  }, [pending]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!s) return <p className="text-sm text-mute">…</p>;

  async function ask(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget), v = (k: string) => String(f.get(k) ?? '').trim();
    setBusy(true);
    try { apply((await api.license.request({ customer: v('customer'), email: v('email'), note: v('note') })).license); useUi.getState().toast(t('license.askSent')); } catch (x) { fail(x); } finally { setBusy(false); }
  }
  const apply = (l: LicenseStatus) => { setS(l); void useLicense.getState().refresh(); onChange?.(); };
  async function install() {
    setBusy(true);
    try { apply((await api.license.import(text.trim())).license); setText(''); useUi.getState().toast(t('license.installed')); } catch (e) { fail(e); } finally { setBusy(false); }
  }
  async function recheck() {
    setBusy(true);
    try { apply((await api.license.check()).license); } catch (e) { fail(e); } finally { setBusy(false); }
  }
  const mail = licenseRequestMailto(s.contact, t('license.mailSubject'), t('license.mailBody', { id: s.installationId }));
  const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : t('license.never'));

  return (
    <div className="space-y-4">
      <div className="rounded border border-line p-3 text-sm">
        <p className="font-semibold">
          {s.state === 'licensed' ? t('license.licensed') : t('license.free')}
        </p>
        {s.state === 'free' && s.reason && <p className="mt-1 text-mute">{t(`license.reason_${s.reason}`)}</p>}
        {s.license && (
          <dl className="mt-2 grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-xs">
            <dt className="text-mute">{t('license.customer')}</dt><dd>{s.license.customer} · {s.license.email}</dd>
            <dt className="text-mute">{t('license.expires')}</dt><dd>{day(s.license.expiresAt)}</dd>
            <dt className="text-mute">{t('license.lastCheck')}</dt><dd>{s.verifiedAt ? new Date(s.verifiedAt).toLocaleString() : '—'}</dd>
          </dl>
        )}
        {s.state === 'free' && <p className="mt-1 text-xs text-mute">{t('license.freeHelp')}</p>}
        {link && (
          <p className="mt-2 flex flex-wrap items-center gap-x-2 border-t border-line pt-2">
            <span aria-hidden className={`inline-block h-2 w-2 rounded-full ${link.state === 'connected' ? 'bg-emerald-500' : link.state === 'lost' ? 'bg-crit' : 'bg-mute'}`} />
            <span>{t('license.link')} : <strong>{t(`license.link_${link.state}`)}</strong></span>
            <span className="text-xs text-mute">{t('license.lastContact')} : {new Date(link.lastContactAt).toLocaleString()}</span>
            {link.independent && <span className="basis-full text-xs">{t('license.independent')}</span>}
          </p>
        )}
        <button className="nf-btn mt-2" disabled={busy} onClick={recheck}>{t('license.recheck')}</button>
      </div>

      {pending ? <p role="status" className="rounded border border-line p-3 text-sm">{t('license.askPending')}</p> : (
        <form className="space-y-2 rounded border border-line p-3" onSubmit={ask}>
          <p className="text-sm font-semibold">{t('license.askTitle')}</p>
          <p className="text-xs text-mute">{t('license.askHelp')}</p>
          {s.request === 'refused' && <p role="status" className="text-sm text-crit">{t('license.askRefused', { contact: s.contact })}</p>}
          <Field label={t('license.askName')}><input className="nf-input" name="customer" required maxLength={120} defaultValue={s.license?.customer} /></Field>
          <Field label={t('license.askEmail')}><input className="nf-input" name="email" type="email" required maxLength={200} defaultValue={s.license?.email} /></Field>
          <Field label={t('license.askNote')}><input className="nf-input" name="note" maxLength={300} /></Field>
          <button className="nf-btn nf-btn-primary" disabled={busy}>{t('license.askSend')}</button>
        </form>
      )}

      <Field label={t('license.installationId')}>
        <div className="flex gap-2">
          <input className="nf-input mono flex-1" readOnly value={s.installationId} onFocus={(e) => e.currentTarget.select()} />
          <button className="nf-btn" onClick={() => { void navigator.clipboard?.writeText(s.installationId); useUi.getState().toast(t('license.copied')); }}>⧉</button>
        </div>
      </Field>
      <details className="rounded border border-line p-3">
        <summary className="cursor-pointer text-sm">{t('license.manual')}</summary>
        <div className="mt-3 space-y-3">
          <div>
            <a className="nf-btn inline-block" href={mail}>{t('license.request')}</a>
            <p className="mt-1 text-xs text-mute">{t('license.requestHelp', { contact: s.contact })}</p>
          </div>
          <Field label={t('license.paste')}>
            <textarea className="nf-input mono h-24 text-xs" placeholder={t('license.pastePlaceholder')} value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
          <button className="nf-btn nf-btn-primary" disabled={busy || !text.trim()} onClick={install}>{t('license.import')}</button>
        </div>
      </details>
    </div>
  );
}
