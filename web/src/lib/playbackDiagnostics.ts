type Source = 'library' | 'external' | 'unknown';
type Stage = 'Источник выбран' | 'Метаданные аудио' | 'Первый звук' | 'Повтор загрузки' | 'Ошибка';
type Trace = { started: number; source: Source; provider?: string; stages: { stage: Stage; ms: number }[] };

let active: Trace | undefined;
const recent: Trace[] = [];
const providers = new Set(['hitmoz', 'hitmos_fm', 'ytdlp', 'yt_reupload', 'soundcloud', 'internet_archive', 'nextcloud', 'slskd']);
let session = new AbortController();

export function resetPlaybackDiagnostics() {
  session.abort();
  session = new AbortController();
  active = undefined;
  recent.length = 0;
}

function reportStartup(trace: Trace, firstAudio: number | null) {
  const { signal } = session;
  window.setTimeout(() => {
    if (signal.aborted) return;
    const source = trace.source === 'external' && trace.provider && providers.has(trace.provider)
      ? trace.provider : trace.source;
    void fetch('/api/plays/startup', {
      method: 'POST', credentials: 'same-origin', signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source, first_audio_ms: firstAudio === null ? null : Math.min(120000, firstAudio),
        retried: trace.stages.some(event => event.stage === 'Повтор загрузки'),
      }),
    }).catch(() => {});
  }, trace.source === 'unknown' ? 1500 : 0);
}

export function beginPlaybackDiagnostic(source: Source) {
  active = { started: performance.now(), source, stages: [] };
  recent.push(active);
  if (recent.length > 20) recent.shift();
}

export function playbackDiagnostic(stage: Stage, source?: Source, provider?: string | null) {
  if (!active) return;
  if (source) active.source = source;
  if (provider) active.provider = provider;
  if (active.stages.length >= 16 ||
      (stage !== 'Повтор загрузки' && active.stages.some(event => event.stage === stage))) return;
  const ms = Math.round(performance.now() - active.started);
  const terminal = active.stages.some(event => event.stage === 'Первый звук' || event.stage === 'Ошибка');
  active.stages.push({ stage, ms });
  if (!terminal && (stage === 'Первый звук' || stage === 'Ошибка')) reportStartup(active, stage === 'Первый звук' ? ms : null);
}

export function playbackDiagnosticText() {
  if (!active) return 'QQMusic · попыток воспроизведения в этой вкладке пока нет.';
  const labels = { library: 'Библиотека', external: 'Внешний источник', unknown: 'Источник ещё не определён' };
  const lines = ['QQMusic · диагностика воспроизведения', labels[active.source]];
  for (const { stage, ms } of active.stages) lines.push(`${stage} · ${ms} мс`);
  if (!active.stages.some(event => event.stage === 'Первый звук')) {
    lines.push(`Без звука · ${Math.round(performance.now() - active.started)} мс с момента запуска`);
  }
  for (const source of ['library', 'external'] as const) {
    const times = recent.filter(t => t.source === source)
      .flatMap(t => t.stages.filter(event => event.stage === 'Первый звук').map(event => event.ms))
      .sort((a, b) => a - b);
    if (times.length) {
      const middle = Math.floor(times.length / 2);
      const median = times.length % 2 ? times[middle] : Math.round((times[middle - 1] + times[middle]) / 2);
      lines.push(`${labels[source]} · медиана до звука ${median} мс · ${times.length} запусков`);
    }
  }
  return lines.join('\n');
}
