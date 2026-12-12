import { useState } from 'react';
import { request, withQuery } from '../api/client';
import { Button, Empty, ErrorState, Field, Loading, PageHeader } from '../components/ui';
import { useAsync } from '../lib/hooks';
import { fmtWhen } from '../lib/format';
import { Link, enc, goBack } from '../lib/router';
import { useSession } from '../lib/session';
import { attempt } from '../lib/ui';

const reasons = {
  playback: 'Трек не играет',
  version: 'Другая версия трека',
  artwork: 'Неверная обложка',
  metadata: 'Ошибка в названии или исполнителе',
};
type Reason = keyof typeof reasons;
type Status = 'open' | 'fixed' | 'dismissed';
interface Report {
  id: number;
  ref: string;
  artist: string;
  title: string;
  reason: Reason;
  created_at: string;
}

export function ReportTrackPage({ refId, title, artist }: { refId: string; title: string; artist: string }) {
  const [reason, setReason] = useState<Reason>('playback');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    const sent = await attempt(() => request('POST', '/api/community/track-reports', {
      json: { ref: refId, title, artist, reason },
    }), 'Сообщение отправлено');
    setBusy(false);
    if (sent) goBack('/home');
  };
  return <div className="mx-auto max-w-xl">
    <PageHeader title="Сообщить о треке" back="/home" />
    <div className="space-y-4 px-4">
      <p className="text-sm text-muted">{artist} — {title}</p>
      <Field label="Что случилось?">
        <select className="input" value={reason} onChange={event => setReason(event.target.value as Reason)}>
          {Object.entries(reasons).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </Field>
      <Button variant="primary" busy={busy} disabled={!refId || !title || !artist} onClick={submit}>Отправить</Button>
    </div>
  </div>;
}

export function TrackReportsPage() {
  const { me } = useSession();
  const [status, setStatus] = useState<Status>('open');
  const [before, setBefore] = useState<number>();
  const [busy, setBusy] = useState(false);
  const reports = useAsync(signal => request<{ items: Report[]; next: number | null }>('GET',
    withQuery('/api/community/track-reports', { status, before }), { signal }), [status, before], me.is_admin);
  if (!me.is_admin) return <Empty icon="lock" title="Требуются права администратора" />;
  const update = async (id: number, next: Status) => {
    setBusy(true);
    const saved = await attempt(() => request('PATCH', `/api/community/track-reports/${id}`, { json: { status: next } }));
    setBusy(false);
    if (saved) reports.reload();
  };
  return <div className="mx-auto max-w-4xl pb-8">
    <PageHeader title="Проблемы с треками" back="/admin" />
    <div className="space-y-3 px-4">
      <Field label="Статус">
        <select className="input" value={status} onChange={event => { setStatus(event.target.value as Status); setBefore(undefined); }}>
          <option value="open">Открытые</option><option value="fixed">Исправленные</option><option value="dismissed">Закрытые</option>
        </select>
      </Field>
      {reports.loading ? <Loading /> : reports.error ? <ErrorState text={reports.error} onRetry={() => reports.reload()} /> :
        reports.data?.items.length ? <ul className="divide-y divide-line">
          {reports.data.items.map(report => <li key={report.id} className="space-y-2 py-4">
            <Link to={`/track/${enc(report.ref)}?title=${enc(report.title)}&artist=${enc(report.artist)}`} className="font-semibold hover:underline">
              {report.artist} — {report.title}
            </Link>
            <p className="text-sm text-muted">{reasons[report.reason]} · {fmtWhen(report.created_at)}</p>
            <div className="flex flex-wrap gap-2">
              {status === 'open' ? <>
                <Button small disabled={busy} onClick={() => void update(report.id, 'fixed')}>Исправлено</Button>
                <Button small disabled={busy} onClick={() => void update(report.id, 'dismissed')}>Закрыть</Button>
              </> : <Button small disabled={busy} onClick={() => void update(report.id, 'open')}>Открыть снова</Button>}
            </div>
          </li>)}
        </ul> : <Empty icon="note" title="Сообщений нет" />}
      <div className="flex gap-2">
        {before && <Button small onClick={() => setBefore(undefined)}>К началу</Button>}
        {reports.data?.next && <Button small onClick={() => setBefore(reports.data?.next ?? undefined)}>Дальше</Button>}
      </div>
    </div>
  </div>;
}
