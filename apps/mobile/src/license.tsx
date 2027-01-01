import { useCallback, useEffect, useState } from 'react';
import { AppState, ScrollView, Text, View } from 'react-native';
import type { LicenseSummary } from '@nial-infra/shared';
import { api, licenseListeners, useSession, useT, useTopology } from './store';
import { useTheme } from './theme';
import { Button } from './ui';

/** Blocks the app during a maintenance (licence server unreachable for 72 h); otherwise shows the message of the licence server, once per launch. */
export function LicenseGate() {
  const t = useT();
  const c = useTheme();
  const token = useSession((s) => s.token);
  const user = useSession((s) => s.user);
  const [sum, setSum] = useState<LicenseSummary | null>(null);
  const [seen, setSeen] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try { const s = await api.license.status(); setSum(s); return s; } catch { return null; /* ConnectionGate covers network problems */ }
  }, []);

  useEffect(() => {
    if (!token) { setSum(null); return; }
    void refresh();
    const run = () => void refresh();
    const timer = setInterval(run, 60_000);
    licenseListeners.add(run);
    const sub = AppState.addEventListener('change', (st) => { if (st === 'active') run(); });
    return () => { clearInterval(timer); licenseListeners.delete(run); sub.remove(); };
  }, [token, refresh]);

  if (!token || !user || !sum) return null;
  const { link, notice } = sum;
  const maintenance = !!link?.maintenance;
  if (!maintenance && (!notice || notice.id === seen)) return null;

  async function retry() {
    setBusy(true);
    try { if (user!.role === 'admin') await api.license.check(); } catch { /* still down: the screen stays */ }
    const s = await refresh();
    if (s && !s.link?.maintenance) await useTopology.getState().loadClients();
    setBusy(false);
  }
  return (
    <View accessibilityViewIsModal style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 90, backgroundColor: c.bg }}>
      <ScrollView contentContainerStyle={{ padding: 24, gap: 12, flexGrow: 1, justifyContent: 'center' }}>
        <Text style={{ color: c.ink, fontSize: 20, fontWeight: '700', textAlign: 'center' }}>{maintenance ? t('license.maintTitle') : notice!.title}</Text>
        <Text style={{ color: maintenance ? c.mute : c.ink, fontSize: 15, textAlign: 'center' }}>{maintenance ? t('license.maintBody') : notice!.message}</Text>
        {maintenance ? (
          <>
            {user.role === 'admin' && <Text style={{ color: c.ink, fontSize: 14, textAlign: 'center' }}>{t('license.maintAdmin')}</Text>}
            <Button kind="primary" title={t('license.recheck')} busy={busy} onPress={() => void retry()} />
            <Button kind="danger" title={t('common.logout')} onPress={() => void useSession.getState().logout()} />
          </>
        ) : <Button kind="primary" title={t('license.close')} onPress={() => setSeen(notice!.id)} />}
      </ScrollView>
    </View>
  );
}
