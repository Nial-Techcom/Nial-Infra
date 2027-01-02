import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../lib/api';
import { useUi } from '../store/ui';
import { Field } from './ui';

/** Problem report sent to Nial-Tech through the licence server (Administration), with or without a licence. */
export function ReportPanel() {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget, f = new FormData(form), v = (k: string) => String(f.get(k) ?? '').trim();
    setBusy(true);
    try { await api.license.report({ title: v('title'), message: v('message'), email: v('email') }); form.reset(); useUi.getState().toast(t('report.sent')); } catch (x) { useUi.getState().toast(errorText(x, t), 'error'); } finally { setBusy(false); }
  }
  return (
    <form className="space-y-3" onSubmit={send}>
      <p className="text-sm text-mute">{t('report.help')}</p>
      <Field label={t('report.title')}><input className="nf-input" name="title" required maxLength={120} /></Field>
      <Field label={t('report.message')}><textarea className="nf-input h-40" name="message" required maxLength={4000} /></Field>
      <Field label={t('report.email')}><input className="nf-input" name="email" type="email" maxLength={200} /></Field>
      <button className="nf-btn nf-btn-primary" disabled={busy}>{t('report.send')}</button>
    </form>
  );
}
