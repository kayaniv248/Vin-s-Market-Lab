import { WifiOff } from 'lucide-react';
import { useOnlineStatus } from '../hooks/usePWAInstall';

export function OfflineIndicator() {
  const isOnline = useOnlineStatus();

  if (isOnline) return null;

  return (
    <div className="fixed bottom-20 left-3 right-3 z-40 mx-auto flex max-w-sm items-center justify-center gap-2 rounded-lg bg-[#92400e] px-3.5 py-2 text-xs font-medium text-white shadow-lg md:bottom-4 md:left-4 md:right-auto md:mx-0">
      <WifiOff className="h-3.5 w-3.5 shrink-0" />
      <span>Offline — Reconnect to resume live NSE quotes.</span>
    </div>
  );
}
