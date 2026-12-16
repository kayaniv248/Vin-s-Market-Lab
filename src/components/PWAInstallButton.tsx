import { useState } from 'react';
import { Check, Copy, Download, ExternalLink, Laptop, ShieldCheck, Smartphone, X } from 'lucide-react';
import { usePWAInstall, type DevicePlatform } from '../hooks/usePWAInstall';

type GuideTab = DevicePlatform | 'playstore';

export function PWAInstallButton() {
  const { isInstallable, isInstalled, platform, isEmbedded, install } = usePWAInstall();
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideTab, setGuideTab] = useState<GuideTab>(platform);
  const [copied, setCopied] = useState(false);

  // Automatically hide once running inside the installed Android or Desktop app window
  if (isInstalled) return null;

  const handleClick = async () => {
    if (isInstallable) {
      await install();
      return;
    }
    setGuideTab(platform);
    setGuideOpen(true);
  };

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(window.location.origin);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard blocked in restricted context
    }
  };

  return (
    <>
      <button
        onClick={handleClick}
        className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-[#141a26] hover:border-[#1b8a4b] hover:text-[#1b8a4b] transition-colors whitespace-nowrap shrink-0"
        title="Install Vin's Market on Android or Desktop"
      >
        <Download className="h-3.5 w-3.5 text-[#1b8a4b]" />
        <span>Install</span>
        <span className="hidden sm:inline">App</span>
      </button>

      {guideOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0f172a]/50 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setGuideOpen(false);
          }}
        >
          <div className="w-full max-w-md rounded-xl border border-[#d9dee6] bg-white p-5 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-bold text-[#141a26]">Install Vin&apos;s Market App</h3>
                <p className="mt-0.5 text-xs text-[#6b7385]">
                  Run full-screen on mobile, desktop, or package for Google Play Store.
                </p>
              </div>
              <button
                onClick={() => setGuideOpen(false)}
                aria-label="Close install guide"
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[#6b7385] hover:bg-[#f1f3f7]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {isEmbedded && guideTab !== 'playstore' && (
              <div className="mt-3 rounded-lg border border-[#fde68a] bg-[#fffbeb] px-3 py-2 text-xs text-[#92400e]">
                Open the app link directly in <strong>Chrome</strong> or <strong>Edge</strong> (outside this preview frame) for one-tap install.
              </div>
            )}

            {/* Platform Switcher */}
            <div className="mt-4 grid grid-cols-4 gap-1 rounded-lg bg-[#f1f3f7] p-1">
              {([
                ['android', 'Android', Smartphone],
                ['desktop', 'Desktop', Laptop],
                ['ios', 'iPhone', Smartphone],
                ['playstore', 'Play Store', ShieldCheck],
              ] as const).map(([key, label, Icon]) => {
                const active = guideTab === key;
                return (
                  <button
                    key={key}
                    onClick={() => setGuideTab(key)}
                    className={`inline-flex min-h-[36px] items-center justify-center gap-1 rounded-md px-1.5 text-[11px] font-semibold transition-colors ${
                      active ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#525b6e] hover:text-[#141a26]'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{label}</span>
                  </button>
                );
              })}
            </div>

            <div className="mt-4 space-y-2.5 text-xs leading-relaxed text-[#374151]">
              {guideTab === 'android' && (
                <ol className="list-decimal space-y-2 pl-4">
                  <li>Open Vin&apos;s Market in <strong>Google Chrome</strong> on your Android phone.</li>
                  <li>Tap the <strong>three-dot menu (⋮)</strong> at the top-right corner.</li>
                  <li>Tap <strong>Add to Home screen → Install</strong>. Vin&apos;s Market appears in your Android app drawer with its own icon and full-screen view.</li>
                </ol>
              )}

              {guideTab === 'desktop' && (
                <ol className="list-decimal space-y-2 pl-4">
                  <li>Open Vin&apos;s Market in <strong>Chrome</strong> or <strong>Microsoft Edge</strong> on Windows, macOS, or Linux.</li>
                  <li>Click the <strong>Install icon</strong> on the right side of the browser address bar (or open Menu <strong>⋮ → Cast, save, and share → Install page as app</strong>).</li>
                  <li>Click <strong>Install</strong> to launch Vin&apos;s Market in its own standalone desktop window and taskbar/dock shortcut.</li>
                </ol>
              )}

              {guideTab === 'ios' && (
                <ol className="list-decimal space-y-2 pl-4">
                  <li>Open Vin&apos;s Market in <strong>Safari</strong> on iPhone or iPad.</li>
                  <li>Tap the <strong>Share</strong> icon in the Safari toolbar.</li>
                  <li>Scroll down and tap <strong>Add to Home Screen</strong>, then tap <strong>Add</strong>.</li>
                </ol>
              )}

              {guideTab === 'playstore' && (
                <div className="space-y-3">
                  <ol className="list-decimal space-y-1.5 pl-4">
                    <li>Publish the app to its HTTPS URL (TLS security certificate is provisioned automatically).</li>
                    <li>Package the signed Android App Bundle (<strong>.aab</strong>) with <strong>PWABuilder</strong> or <strong>Bubblewrap CLI</strong> using your private upload keystore.</li>
                    <li>Copy your <strong>SHA-256 certificate fingerprint</strong> from Google Play Console (<em>Setup → App signing</em>) into the <code>ANDROID_SHA256_FINGERPRINTS</code> environment variable so Android verifies your domain automatically.</li>
                  </ol>

                  <div className="flex flex-wrap gap-2 pt-1">
                    <a
                      href="/.well-known/assetlinks.json"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 py-1.5 text-[11px] font-semibold text-[#141a26] hover:border-[#1b8a4b] hover:text-[#1b8a4b]"
                    >
                      assetlinks.json
                      <ExternalLink className="h-3 w-3" />
                    </a>
                    <a
                      href="/privacy"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 py-1.5 text-[11px] font-semibold text-[#141a26] hover:border-[#1b8a4b] hover:text-[#1b8a4b]"
                    >
                      Privacy Policy
                      <ExternalLink className="h-3 w-3" />
                    </a>
                    <a
                      href="/.well-known/security.txt"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 py-1.5 text-[11px] font-semibold text-[#141a26] hover:border-[#1b8a4b] hover:text-[#1b8a4b]"
                    >
                      security.txt
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                </div>
              )}
            </div>

            <div className="mt-5 flex items-center gap-2">
              <button
                onClick={handleCopyUrl}
                className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-md bg-[#141a26] px-3 text-xs font-semibold text-white hover:bg-[#263042]"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-[#4ade80]" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? 'App Link Copied' : 'Copy App Link'}
              </button>
              <button
                onClick={() => setGuideOpen(false)}
                className="inline-flex min-h-[40px] items-center justify-center rounded-md border border-[#d9dee6] bg-white px-4 text-xs font-semibold text-[#374151] hover:bg-[#f8f9fb]"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
