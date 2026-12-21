// Settings modal — Appearance + Models. Mounted once at App level and
// driven by uiStore.settingsOpen.
//
// Provider credentials and upstream URLs are SERVER configuration only
// (server/.env). Earlier versions collected API keys here and stored them in
// plaintext localStorage without ever using them; that data is purged on load.
// The Models section now shows which channels the server actually has
// configured, fetched from /api/ai/providers (no secrets are returned).

import { useEffect, useState } from 'react';
import { Check, Moon, Settings, Sun, X } from 'lucide-react';
import clsx from 'clsx';
import { useUIStore, type Theme } from '@/store/uiStore';
import { useIntentStore } from '@/store/intentStore';
import { MODEL_OPTIONS } from '@/lib/ai/models';
import type { AIModel } from '@/types/intent';

const LEGACY_PROVIDER_KEY = 'asx.providers';

/** Remove plaintext API keys persisted by earlier versions. */
export function purgeLegacyProviderSettings(): void {
  try {
    window.localStorage.removeItem(LEGACY_PROVIDER_KEY);
  } catch {
    // storage unavailable — nothing persisted either
  }
}

type Section = 'preferences' | 'models';

interface ProviderStatus {
  state: 'loading' | 'ok' | 'unavailable' | 'unauthorized';
  channels: { channel: string; models: string[] | null }[];
  ollama: boolean;
}

export default function SettingsModal() {
  const open = useUIStore((s) => s.settingsOpen);
  const close = useUIStore((s) => s.closeSettings);
  const theme = useUIStore((s) => s.theme);
  const setTheme = useUIStore((s) => s.setTheme);
  const activeModel = useIntentStore((s) => s.model);
  const setActiveModel = useIntentStore((s) => s.setModel);

  const [section, setSection] = useState<Section>('preferences');
  const [status, setStatus] = useState<ProviderStatus>({ state: 'loading', channels: [], ollama: false });

  useEffect(() => {
    if (!open) return;
    setSection('preferences');
    const ctrl = new AbortController();
    setStatus({ state: 'loading', channels: [], ollama: false });
    fetch('/api/ai/providers', { signal: ctrl.signal })
      .then(async (r) => {
        if (r.status === 401 || r.status === 403) return setStatus({ state: 'unauthorized', channels: [], ollama: false });
        if (!r.ok) return setStatus({ state: 'unavailable', channels: [], ollama: false });
        const d = (await r.json()) as { channels?: ProviderStatus['channels']; ollama?: unknown };
        setStatus({ state: 'ok', channels: d.channels ?? [], ollama: !!d.ollama });
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setStatus({ state: 'unavailable', channels: [], ollama: false });
      });
    return () => ctrl.abort();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, close]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="w-full max-w-3xl bg-bg-1 border border-line rounded-xl shadow-2xl overflow-hidden flex max-h-[80vh] animate-[fadeIn_120ms_ease-out]">
        <nav className="w-44 shrink-0 border-r border-line bg-bg-2/50 py-3">
          <div className="px-3 pb-2 text-2xs uppercase tracking-[0.14em] text-ink-3 flex items-center gap-1.5">
            <Settings className="w-3 h-3" /> Settings
          </div>
          <SidebarItem
            label="General · Preferences"
            active={section === 'preferences'}
            onClick={() => setSection('preferences')}
          />
          <SidebarItem label="Models" active={section === 'models'} onClick={() => setSection('models')} />
        </nav>

        <div className="flex-1 flex flex-col min-w-0">
          <header className="flex items-center px-5 py-3 border-b border-line">
            <div className="flex-1">
              <div className="text-[14px] font-semibold text-ink-0">
                {section === 'preferences' ? 'Preferences' : 'Models'}
              </div>
              <div className="text-[12px] text-ink-2 mt-0.5">
                {section === 'preferences'
                  ? 'Appearance and workspace preferences.'
                  : 'Active model selection and server provider status.'}
              </div>
            </div>
            <button className="text-ink-3 hover:text-ink-0 transition-colors" onClick={close} aria-label="Close">
              <X className="w-4 h-4" />
            </button>
          </header>

          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-6">
            {section === 'preferences' && (
              <Field
                label="Appearance"
                hint="Light theme is a community preview — some accent colors are tuned for dark mode."
              >
                <div className="grid grid-cols-2 gap-2 max-w-md">
                  <ThemeChoice icon={<Moon className="w-4 h-4" />} label="Dark" value="dark" current={theme} onSelect={setTheme} />
                  <ThemeChoice icon={<Sun className="w-4 h-4" />} label="Light" value="light" current={theme} onSelect={setTheme} />
                </div>
              </Field>
            )}

            {section === 'models' && (
              <>
                <Field
                  label="Active model"
                  hint="Used by the compose bar. If the selected provider is not configured on the server, plans fall back to the offline Demo Planner and are labelled as such."
                >
                  <ModelPicker value={activeModel} onChange={setActiveModel} />
                </Field>

                <Field
                  label="Server providers"
                  hint="Configured by the operator via environment variables on the API server (see server/.env.example). Keys and URLs never reach the browser."
                >
                  <div className="text-[12px] text-ink-1 space-y-1">
                    {status.state === 'loading' && <div className="text-ink-3">Checking server…</div>}
                    {status.state === 'unavailable' && (
                      <div className="text-ink-3">API server not reachable — the offline Demo Planner is available.</div>
                    )}
                    {status.state === 'unauthorized' && (
                      <div className="text-ink-3">Not signed in or not permitted to invoke AI providers.</div>
                    )}
                    {status.state === 'ok' && (
                      <>
                        {status.channels.length === 0 && !status.ollama && (
                          <div className="text-ink-3">No providers configured — the offline Demo Planner is used.</div>
                        )}
                        {status.channels.map((c) => (
                          <div key={c.channel}>
                            <span className="font-medium text-ink-0">{c.channel}</span>
                            <span className="text-ink-3"> · {c.models ? c.models.join(', ') : 'any model'}</span>
                          </div>
                        ))}
                        {status.ollama && (
                          <div>
                            <span className="font-medium text-ink-0">ollama</span>
                            <span className="text-ink-3"> · local</span>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </Field>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function SidebarItem({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={clsx(
        'w-full text-left px-3 py-1.5 text-[12.5px] transition-colors',
        active
          ? 'bg-accent-violet/10 text-accent-violet border-l-2 border-accent-violet'
          : 'text-ink-1 hover:text-ink-0 hover:bg-bg-3/40 border-l-2 border-transparent',
      )}
    >
      {label}
    </button>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <div className="text-[12px] font-medium text-ink-0">{label}</div>
      {hint && <div className="text-[11px] text-ink-3 leading-snug">{hint}</div>}
      <div className="space-y-1.5 max-w-lg">{children}</div>
    </div>
  );
}

function ModelPicker({
  value,
  onChange,
}: {
  value: AIModel;
  onChange: (v: AIModel) => void;
}) {
  return (
    <ul className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-w-lg">
      {MODEL_OPTIONS.map((o) => {
        const active = o.value === value;
        return (
          <li key={o.value}>
            <button
              type="button"
              onClick={() => onChange(o.value)}
              aria-pressed={active}
              className={clsx(
                'w-full text-left px-2.5 py-2 rounded-md border transition-colors',
                active
                  ? 'border-accent-violet/50 bg-accent-violet/10'
                  : 'border-line-soft bg-bg-2 hover:border-line hover:bg-bg-3/60',
              )}
            >
              <div className="flex items-center gap-1.5">
                <span
                  className={clsx(
                    'text-[12.5px] font-medium',
                    active ? 'text-accent-violet' : 'text-ink-0',
                  )}
                >
                  {o.label}
                </span>
                {active && (
                  <Check className="w-3 h-3 text-accent-violet ml-auto" />
                )}
              </div>
              <div className="text-[11px] text-ink-3 leading-snug mt-0.5">
                {o.description}
              </div>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function ThemeChoice({
  icon,
  label,
  value,
  current,
  onSelect,
}: {
  icon: React.ReactNode;
  label: string;
  value: Theme;
  current: Theme;
  onSelect: (t: Theme) => void;
}) {
  const active = value === current;
  return (
    <button
      onClick={() => onSelect(value)}
      className={clsx(
        'flex items-center gap-2 px-3 py-2 rounded-md border text-[12px] transition-colors',
        active
          ? 'border-accent-violet/50 bg-accent-violet/10 text-accent-violet'
          : 'border-line-soft bg-bg-2 text-ink-1 hover:text-ink-0 hover:border-accent-violet/30',
      )}
    >
      {icon}
      <span>{label}</span>
      {active && (
        <span className="ml-auto text-2xs uppercase tracking-[0.14em] text-accent-violet">
          Active
        </span>
      )}
    </button>
  );
}
