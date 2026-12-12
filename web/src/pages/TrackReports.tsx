import { useState } from 'react';
import { checkAudio } from '../lib/audioCheck';
import type { LibrarySong } from '../lib/community';
import { LibrarySearch } from './Community';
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
  const [active, setActive] = useState<number>();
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
              <Button small onClick={() => setActive(active === report.id ? undefined : report.id)}>
                {active === report.id ? 'Свернуть' : 'Проверить и исправить'}
              </Button>
              {status === 'open' ? <>
                <Button small disabled={busy} onClick={() => void update(report.id, 'fixed')}>Исправлено</Button>
                <Button small disabled={busy} onClick={() => void update(report.id, 'dismissed')}>Закрыть</Button>
              </> : <Button small disabled={busy} onClick={() => void update(report.id, 'open')}>Открыть снова</Button>}
            </div>
            {active === report.id && <ReportRepair report={report} onChange={() => reports.reload(true)} />}
          </li>)}
        </ul> : <Empty icon="note" title="Сообщений нет" />}
      <div className="flex gap-2">
        {before && <Button small onClick={() => setBefore(undefined)}>К началу</Button>}
        {reports.data?.next && <Button small onClick={() => setBefore(reports.data?.next ?? undefined)}>Дальше</Button>}
      </div>
    </div>
  </div>;
}


interface RepairHistory {
  bound: { id: number; album_id: number | null; artist: string; title: string }[];
  fixes: { id: number; changes: { track_id: number; title: string; before: string | null; after: string | null }[];
    created_at: string; undone_at: string | null }[];
}

function ReportRepair({ report, onChange }: { report: Report; onChange: () => void }) {
  const endpoint = '/api/community/track-reports/' + report.id + '/fixes';
  const history = useAsync(signal => request<RepairHistory>('GET', endpoint, { signal }), [endpoint]);
  const [selected, setSelected] = useState<LibrarySong>();
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState(false);
  const change = async (undo?: number) => {
    setBusy(true);
    const updated = await attempt(() => undo
      ? request('POST', endpoint + '/' + undo + '/undo')
      : request('POST', endpoint, { json: { track_id: selected?.id } }),
      undo ? 'Привязка восстановлена' : 'Источник обновлён');
    setBusy(false);
    if (updated) {
      history.reload();
      setResult('');
      setSelected(undefined);
      onChange();
    }
  };
  return <section className="space-y-3 border-l border-line pl-3">
    <div className="flex flex-wrap items-center gap-2">
      <Button small busy={checking} onClick={async () => {
        setChecking(true);
        setResult(await checkAudio(report.ref));
        setChecking(false);
      }}>Проверить аудио</Button>
      <span className="text-sm text-muted" role="status">{result}</span>
    </div>
    {history.loading ? <Loading /> : history.error ? <ErrorState text={history.error} onRetry={() => history.reload()} /> :
      history.data && <>
        {history.data.bound.map(row => <p key={row.id} className="text-sm text-muted">
          Файл в библиотеке · {row.artist} — {row.title}{' '}
          {row.album_id && <Link to={'/library/album/' + row.album_id} className="text-accent">Открыть альбом</Link>}
        </p>)}
        {report.ref.startsWith('dz:') && <>
          <LibrarySearch onPick={setSelected} disabled={busy} />
          {selected && <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm">{selected.artist} — {selected.title}</p>
            <Button small variant="primary" busy={busy} onClick={() => void change()}>Привязать этот файл</Button>
          </div>}
        </>}
        {!!history.data.fixes.length && <ul aria-label="История привязок" className="divide-y divide-line">
          {history.data.fixes.map(fix => <li key={fix.id} className="space-y-1 py-2 text-sm">
            <p className="text-muted">{fmtWhen(fix.created_at)}{fix.undone_at ? ' · Отменено' : ''}</p>
            {fix.changes.map(row => <p key={row.track_id}>{row.title} · {row.before ?? 'без привязки'} → {row.after ?? 'без привязки'}</p>)}
            {!fix.undone_at && <Button small disabled={busy} onClick={() => void change(fix.id)}>Отменить привязку</Button>}
          </li>)}
        </ul>}
      </>}
  </section>;
}
