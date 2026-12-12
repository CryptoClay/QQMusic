import { withQuery, withRequestTimeout } from '../api/client';

export async function checkAudio(ref: string, localOnly = false): Promise<string> {
  try {
    return await withRequestTimeout(15000, async signal => {
      const response = await fetch(withQuery('/api/listen/stream', { ref, full: 1 }), {
        headers: { Range: 'bytes=0-31', 'X-QQMusic-Prefetch': '1' }, cache: 'no-store', signal,
      });
      const reader = response.body?.getReader();
      try {
        if (!response.ok) return `HTTP ${response.status} · `+ 'при открытии аудиопотока';
        if (localOnly && response.status !== 206) return 'Поток не поддерживает чтение фрагмента файла';
        if (!response.headers.get('content-type')?.match(/^(audio\/|application\/octet-stream)/i)) {
          return 'Источник вернул ответ без аудио';
        }
        const chunk = await reader?.read();
        return chunk?.value?.length ? 'Аудиопоток отдаёт данные' : 'Аудиопоток пуст';
      } finally {
        await reader?.cancel().catch(() => undefined);
      }
    });
  } catch (error) {
    return error instanceof Error && error.name === 'AbortError' ? 'Аудиопоток не ответил за 15 секунд' :
      'Не удалось прочитать аудиопоток. Проверьте соединение с Hub';
  }
}
