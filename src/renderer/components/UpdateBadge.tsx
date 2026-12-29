import { useEffect, useState } from 'react';

type UpdateStatus =
  | { type: 'checking' }
  | { type: 'available'; version: string }
  | { type: 'not-available'; version: string }
  | { type: 'downloading'; percent: number; bytesPerSecond: number }
  | { type: 'downloaded'; version: string }
  | { type: 'error'; message: string };

export default function UpdateBadge() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);

  useEffect(() => {
    let off: (() => void) | undefined;
    (async () => {
      try {
        const initial = await window.api.invoke<UpdateStatus | null>(
          'updater:status',
        );
        if (initial) setStatus(initial);
      } catch {
        /* ignore */
      }
      off = window.api.on('updater:status', (payload) => {
        setStatus(payload as UpdateStatus);
      });
    })();
    return () => {
      off?.();
    };
  }, []);

  if (status?.type === 'available')
    return <span className='ml-auto text-brand'>새 버전 {status.version}이 나왔어요</span>;

  if (status?.type === 'downloading')
    return <span className='ml-auto'>새 버전 받는 중 {status.percent}%</span>;

  if (status?.type === 'downloaded')
    return (
      <button
        type='button'
        onClick={() => window.api.invoke('updater:quitAndInstall')}
        className='ml-auto font-semibold text-brand'
      >
        재시작하고 업데이트
      </button>
    );

  return null;
}
