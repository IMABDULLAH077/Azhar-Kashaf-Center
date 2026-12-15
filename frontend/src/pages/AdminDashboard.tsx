import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Clock,
  FileText,
  Film,
  Flag,
  HardDrive,
  History,
  Image as ImageIcon,
  Link2,
  LogOut,
  Moon,
  Pause,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Sun,
  UserCog,
  X,
} from 'lucide-react';
import { AdminAccountSection } from '../components/AdminAccountSection';
import { AdminAnalyticsSection } from '../components/AdminAnalyticsSection';
import { AdminCleanupSettingsSection } from '../components/AdminCleanupSettingsSection';
import { AdminCommandPalette, type AdminTabId } from '../components/AdminCommandPalette';
import { AdminFilesSection } from '../components/AdminFilesSection';
import { AdminGeminiSettings } from '../components/AdminGeminiSettings';
import { AdminLogsSection } from '../components/AdminLogsSection';
import { AdminReportsSection } from '../components/AdminReportsSection';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { useAdminShell } from '../lib/adminShellContext';
import {
  adminApi,
  isAdminUnauthorizedError,
  type AdminAnalyticsResponse,
  type AdminFileItem,
  type AdminStatsResponse,
  type AnalyticsRange,
} from '../lib/api';
import { formatBytes } from '../lib/fileCheck';
import { useTheme } from '../lib/theme';

interface AdminDashboardProps {
  ownerEmail: string;
  onLoggedOut: () => void;
}

const AUTO_REFRESH_MS = 60_000;
const GAUGE_CIRCUMFERENCE = 2 * Math.PI * 40; // ~251.327

function HeroStorageSkeleton() {
  return (
    <div className="rc-hero-band p-6 min-h-[220px] flex flex-col justify-between animate-pulse" aria-busy="true">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-6">
        <div className="flex items-center gap-5">
          <div className="w-28 h-28 rounded-full bg-white/10 shrink-0" />
          <div className="space-y-3">
            <div className="h-3 w-32 bg-white/15 rounded" />
            <div className="h-7 w-48 bg-white/15 rounded" />
            <div className="h-5 w-64 bg-white/10 rounded" />
          </div>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 w-full lg:w-auto">
          {[1, 2, 3, 4, 5].map((n) => (
            <div key={n} className="h-24 w-full sm:w-28 rounded-xl bg-white/10" />
          ))}
        </div>
      </div>
      <div className="h-10 w-full bg-white/10 rounded-xl mt-5" />
    </div>
  );
}

export function AdminDashboard({ ownerEmail, onLoggedOut }: AdminDashboardProps) {
  const navigate = useNavigate();
  const { isDark, toggleTheme } = useTheme();
  const { setAdminConsoleActive } = useAdminShell();

  const [tab, setTab] = useState<AdminTabId>('overview');
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [stats, setStats] = useState<AdminStatsResponse | null>(null);
  const [analyticsRange, setAnalyticsRange] = useState<AnalyticsRange>('30d');
  const [analyticsData, setAnalyticsData] = useState<AdminAnalyticsResponse | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(true);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);

  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [autoRefreshEnabled, setAutoRefreshEnabled] = useState(true);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const [confirmCleanupOpen, setConfirmCleanupOpen] = useState(false);
  const [runningCleanup, setRunningCleanup] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [pendingInspectFile, setPendingInspectFile] = useState<AdminFileItem | null>(null);

  const analyticsReqRef = useRef(0);
  const profileMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setAdminConsoleActive(true);
    return () => setAdminConsoleActive(false);
  }, [setAdminConsoleActive]);

  // Global Cmd/Ctrl + K command palette shortcut
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Close profile menu on outside click or Escape
  useEffect(() => {
    if (!profileMenuOpen) return;
    const onPointer = (e: MouseEvent) => {
      if (profileMenuRef.current && !profileMenuRef.current.contains(e.target as Node)) {
        setProfileMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setProfileMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [profileMenuOpen]);

  const loadStats = useCallback(async () => {
    try {
      const s = await adminApi.stats();
      setStats(s);
      setLastUpdated(Date.now());
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onLoggedOut();
        return;
      }
      throw err;
    }
  }, [onLoggedOut]);

  const loadAnalytics = useCallback(
    async (range: AnalyticsRange) => {
      const seq = ++analyticsReqRef.current;
      setAnalyticsLoading(true);
      setAnalyticsError(null);
      try {
        const res = await adminApi.analytics(range);
        if (seq !== analyticsReqRef.current) return;
        setAnalyticsData(res);
      } catch (err) {
        if (seq !== analyticsReqRef.current) return;
        if (isAdminUnauthorizedError(err)) {
          onLoggedOut();
          return;
        }
        setAnalyticsError(err instanceof Error ? err.message : 'Failed to load analytics.');
      } finally {
        if (seq === analyticsReqRef.current) {
          setAnalyticsLoading(false);
        }
      }
    },
    [onLoggedOut]
  );

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      await Promise.all([loadStats(), loadAnalytics(analyticsRange)]);
      setRefreshNonce((n) => n + 1);
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onLoggedOut();
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to load dashboard data.');
    } finally {
      setLoading(false);
    }
  }, [loadStats, loadAnalytics, analyticsRange, onLoggedOut]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // 60-second pausable auto-refresh
  useEffect(() => {
    if (!autoRefreshEnabled) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void refreshAll();
    }, AUTO_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [autoRefreshEnabled, refreshAll]);

  const handleRangeChange = (nextRange: AnalyticsRange) => {
    setAnalyticsRange(nextRange);
    void loadAnalytics(nextRange);
  };

  const handleLogout = async () => {
    await adminApi.logout().catch(() => {});
    onLoggedOut();
  };

  const handleManualCleanup = async () => {
    setRunningCleanup(true);
    setNotice(null);
    setError(null);
    try {
      const res = await adminApi.runCleanup();
      setConfirmCleanupOpen(false);
      setNotice(
        `Cleanup finished: ${res.filesDeleted} file(s) removed, ${formatBytes(res.bytesFreed)} freed.`
      );
      await refreshAll();
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onLoggedOut();
        return;
      }
      setError(err instanceof Error ? err.message : 'Cleanup failed.');
    } finally {
      setRunningCleanup(false);
    }
  };

  const pct = stats?.percentUsed ?? 0;
  const clampedPct = Math.min(100, Math.max(0, pct));
  const arcOffset = GAUGE_CIRCUMFERENCE * (1 - clampedPct / 100);
  const triggerTickOffset = stats
    ? GAUGE_CIRCUMFERENCE * (1 - Math.min(100, stats.triggerPct) / 100)
    : GAUGE_CIRCUMFERENCE * 0.2;
  const targetTickOffset = stats
    ? GAUGE_CIRCUMFERENCE * (1 - Math.min(100, stats.targetPct) / 100)
    : GAUGE_CIRCUMFERENCE * 0.3;

  const gaugeStroke =
    stats && pct >= stats.triggerPct
      ? '#FB7185'
      : pct >= 70
      ? '#F59E0B'
      : '#FFD682';

  const ownerInitials = ownerEmail.slice(0, 2).toUpperCase();
  const triggerCeilingBytes = stats ? (stats.limitBytes * stats.triggerPct) / 100 : 0;

  const navTabs: Array<{ id: AdminTabId; label: string; badge?: number }> = [
    { id: 'overview', label: 'Overview' },
    { id: 'files', label: 'Files and Links' },
    {
      id: 'reports',
      label: 'Abuse Reports',
      badge: stats?.unresolvedReportsCount ?? 0,
    },
    { id: 'logs', label: 'Cleanup and Login Logs' },
    { id: 'gemini', label: 'Gemini AI Keys' },
    { id: 'settings', label: 'Cleanup Settings' },
    { id: 'account', label: 'Account and Sessions' },
  ];

  return (
    <div className="rc-shell min-h-screen flex flex-col">
      {/* Sticky Frosted Two-Tier Royal Command Header */}
      <header className="rc-glass-header sticky top-0 z-40 shadow-[0_4px_24px_-6px_rgba(5,11,26,0.25)]">
        {/* Tier 1: Brand, Global Search, System Controls, Owner Menu */}
        <div className="h-16 max-w-[1360px] mx-auto px-4 sm:px-6 flex items-center justify-between gap-3">
          <Link to="/" className="flex items-center gap-3 shrink-0 group">
            <div className="rounded-xl px-1.5 py-1 bg-white/95 ring-1 ring-[#E8B94F]/35 shadow-xs shrink-0">
              <img
                src="./logo-ak.png"
                alt="Azhar Kashaf Center Logo"
                className="h-7 w-auto object-contain transition-transform duration-150 group-hover:scale-105"
              />
            </div>
            <div className="leading-tight">
              <div className="text-sm sm:text-base font-semibold tracking-tight text-[var(--rc-text)]">
                Azhar Kashaf Center
              </div>
              <div className="rc-label-caps text-[10px] text-[var(--rc-gold)]">
                QR Code Service
              </div>
            </div>
          </Link>

          {/* Global Command Search Trigger */}
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="hidden md:flex flex-1 max-w-md items-center justify-between px-3.5 py-2 rounded-xl bg-[var(--rc-surface-high)]/75 border border-[var(--rc-border)] text-[var(--rc-text-muted)] hover:border-[var(--rc-gold-border)] transition-colors cursor-pointer group"
          >
            <span className="inline-flex items-center gap-2 text-xs">
              <Search className="w-4 h-4 group-hover:text-[var(--rc-gold)] transition-colors" />
              <span>Search anything...</span>
            </span>
            <kbd className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-[var(--rc-surface)] border border-[var(--rc-border)] text-[var(--rc-text-muted)]">
              ⌘K
            </kbd>
          </button>

          {/* Right Controls */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label="Open command search"
              title="Search (Cmd/Ctrl + K)"
              className="md:hidden w-9 h-9 rounded-xl rc-btn-ghost flex items-center justify-center cursor-pointer"
            >
              <Search className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => setAutoRefreshEnabled((v) => !v)}
              aria-pressed={autoRefreshEnabled}
              title={autoRefreshEnabled ? 'Pause 60s auto-refresh' : 'Resume 60s auto-refresh'}
              className={`hidden lg:inline-flex items-center gap-2 px-3 py-1.5 rounded-full border font-mono text-[11px] cursor-pointer transition ${
                autoRefreshEnabled
                  ? 'bg-[var(--rc-surface-low)] border-[var(--rc-border)] text-[var(--rc-text-muted)] hover:border-[var(--rc-gold-border)]'
                  : 'bg-[var(--rc-surface-high)] border-[var(--rc-border)] text-[var(--rc-text-muted)] opacity-75'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  autoRefreshEnabled
                    ? 'bg-[var(--rc-gold-bright)] animate-pulse'
                    : 'bg-[var(--rc-text-muted)]'
                }`}
              />
              <span>
                Auto-Refresh (60s):{' '}
                <strong className={autoRefreshEnabled ? 'text-[var(--rc-gold)]' : ''}>
                  {autoRefreshEnabled ? 'On' : 'Paused'}
                </strong>
              </span>
              {autoRefreshEnabled ? (
                <Pause className="w-3 h-3 opacity-70" />
              ) : (
                <Play className="w-3 h-3 opacity-70" />
              )}
            </button>

            <button
              type="button"
              onClick={() => void refreshAll()}
              disabled={loading}
              title="Refresh metrics"
              aria-label="Refresh dashboard"
              className="w-9 h-9 rounded-xl rc-btn-ghost flex items-center justify-center cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin text-[var(--rc-gold)]' : ''}`} />
            </button>

            <button
              type="button"
              onClick={toggleTheme}
              aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
              title={isDark ? 'Switch to Royal Light' : 'Switch to Midnight Navy'}
              className="w-9 h-9 rounded-xl rc-btn-ghost flex items-center justify-center cursor-pointer"
            >
              {isDark ? (
                <Sun className="w-4 h-4 text-[#FFD682]" />
              ) : (
                <Moon className="w-4 h-4 text-[#0A1832]" />
              )}
            </button>

            {/* Owner Profile Menu */}
            <div ref={profileMenuRef} className="relative pl-1 border-l border-[var(--rc-border)]">
              <button
                type="button"
                onClick={() => setProfileMenuOpen((v) => !v)}
                aria-expanded={profileMenuOpen}
                aria-haspopup="menu"
                className="flex items-center gap-1.5 p-1 rounded-full hover:bg-[var(--rc-surface-high)] transition cursor-pointer"
              >
                <span className="w-8 h-8 rounded-full bg-gradient-to-br from-[#FFD682] to-[#C9902B] text-[#1C1300] font-mono text-xs font-extrabold flex items-center justify-center ring-1 ring-[#FFD682]/40">
                  {ownerInitials}
                </span>
                <ChevronDown className="w-3.5 h-3.5 text-[var(--rc-text-muted)]" />
              </button>

              {profileMenuOpen && (
                <div
                  role="menu"
                  className="absolute right-0 top-full mt-2 w-64 p-2 rounded-2xl bg-[var(--rc-surface-highest)] border border-[var(--rc-border-strong)] shadow-2xl z-50"
                >
                  <div className="px-3 py-2 border-b border-[var(--rc-border)] mb-1">
                    <p className="font-mono text-[11px] text-[var(--rc-text-muted)]">Signed in as</p>
                    <p className="text-xs font-semibold text-[var(--rc-text)] truncate">{ownerEmail}</p>
                  </div>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAutoRefreshEnabled((v) => !v);
                      setProfileMenuOpen(false);
                    }}
                    className="lg:hidden w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs text-[var(--rc-text)] hover:bg-[var(--rc-surface)] cursor-pointer"
                  >
                    <span>Auto-Refresh (60s)</span>
                    <span className="font-mono text-[var(--rc-gold)]">
                      {autoRefreshEnabled ? 'On' : 'Paused'}
                    </span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setTab('account');
                      setProfileMenuOpen(false);
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-medium text-[var(--rc-text)] hover:bg-[var(--rc-surface)] transition cursor-pointer"
                  >
                    <UserCog className="w-4 h-4 text-[var(--rc-gold)]" />
                    Account &amp; Sessions
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setProfileMenuOpen(false);
                      void handleLogout();
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-semibold text-rose-600 dark:text-[#FFB4AB] hover:bg-rose-500/15 transition cursor-pointer mt-0.5"
                  >
                    <LogOut className="w-4 h-4" />
                    Logout
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Tier 2: Navigation Tabs + Last Updated Timestamp */}
        <div className="border-t border-[var(--rc-border)] bg-[var(--rc-surface-lowest)]/65">
          <div className="max-w-[1360px] mx-auto px-4 sm:px-6 flex items-center justify-between gap-4">
            <nav aria-label="Admin sections" className="flex items-center gap-5 sm:gap-6 overflow-x-auto -mb-px">
              {navTabs.map(({ id, label, badge }) => {
                const active = tab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setTab(id)}
                    aria-current={active ? 'page' : undefined}
                    className={`py-3 text-xs sm:text-[13px] whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 border-b-2 transition cursor-pointer ${
                      active
                        ? 'text-[var(--rc-gold)] font-bold border-[var(--rc-gold-bright)]'
                        : 'text-[var(--rc-text-muted)] hover:text-[var(--rc-text)] font-medium border-transparent'
                    }`}
                  >
                    <span>{label}</span>
                    {badge !== undefined && (
                      <span
                        className={`px-1.5 py-0.5 rounded-full font-mono text-[10px] font-bold leading-none ${
                          badge > 0
                            ? 'bg-rose-600 text-white dark:bg-[#93000A] dark:text-[#FFDAD6]'
                            : 'bg-[var(--rc-surface-high)] text-[var(--rc-text-muted)]'
                        }`}
                      >
                        {badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>

            {lastUpdated && (
              <div className="hidden lg:flex items-center gap-1.5 shrink-0 font-mono text-[11px] text-[var(--rc-text-muted)]">
                <Clock className="w-3 h-3 opacity-70" />
                <span>Last updated {new Date(lastUpdated).toLocaleTimeString()}</span>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Main Content Workspace */}
      <main className="flex-1 w-full max-w-[1360px] mx-auto px-4 sm:px-6 py-6 space-y-6">
        {notice && (
          <div
            role="status"
            className="rounded-xl px-4 py-3 border border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-[#34D399] text-xs sm:text-sm flex items-center justify-between gap-3"
          >
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{notice}</span>
            </div>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="Dismiss notice"
              className="p-1 rounded-lg hover:bg-emerald-500/15 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-xl px-4 py-3 border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-[#FFB4AB] text-xs sm:text-sm flex items-center justify-between gap-3"
          >
            <div className="flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={() => setError(null)}
              aria-label="Dismiss error"
              className="p-1 rounded-lg hover:bg-rose-500/15 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Overview Tab: Royal Navy Hero Band + Analytics */}
        {tab === 'overview' && (
          <>
            {!stats && loading ? (
              <HeroStorageSkeleton />
            ) : (
              stats && (
                <section className="rc-hero-band p-6 relative overflow-hidden text-white flex flex-col justify-between">
                  {/* Ambient Specular Glows */}
                  <div className="absolute -right-20 -top-20 w-72 h-72 rounded-full bg-[#FFD682]/10 blur-3xl pointer-events-none" />
                  <div className="absolute left-1/3 -bottom-24 w-80 h-44 rounded-full bg-[#9FC0FF]/10 blur-3xl pointer-events-none" />

                  <div className="relative z-10 flex flex-col lg:flex-row lg:items-center justify-between gap-6">
                    {/* Left: Radial Gauge + Storage Telemetry */}
                    <div className="flex flex-col sm:flex-row sm:items-center gap-5">
                      <div className="relative w-28 h-28 shrink-0 flex items-center justify-center">
                        <svg className="w-full h-full -rotate-90 transform" viewBox="0 0 100 100">
                          <circle
                            cx="50"
                            cy="50"
                            r="40"
                            fill="none"
                            stroke="rgba(255,255,255,0.12)"
                            strokeWidth="8"
                          />
                          <circle
                            cx="50"
                            cy="50"
                            r="40"
                            fill="none"
                            stroke={gaugeStroke}
                            strokeWidth="8"
                            strokeLinecap="round"
                            strokeDasharray={GAUGE_CIRCUMFERENCE}
                            strokeDashoffset={arcOffset}
                            className="transition-all duration-700"
                          />
                          {/* Target % marker */}
                          <circle
                            cx="50"
                            cy="50"
                            r="40"
                            fill="none"
                            stroke="#EFC055"
                            strokeOpacity="0.85"
                            strokeWidth="9"
                            strokeDasharray={`2 ${GAUGE_CIRCUMFERENCE - 2}`}
                            strokeDashoffset={targetTickOffset}
                          />
                          {/* Trigger % marker */}
                          <circle
                            cx="50"
                            cy="50"
                            r="40"
                            fill="none"
                            stroke="#FFB4AB"
                            strokeOpacity="0.95"
                            strokeWidth="9"
                            strokeDasharray={`2 ${GAUGE_CIRCUMFERENCE - 2}`}
                            strokeDashoffset={triggerTickOffset}
                          />
                        </svg>
                        <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
                          <span className="font-editorial text-xl font-bold text-[#FFD682] tracking-tight">
                            {pct}%
                          </span>
                          <span className="font-mono text-[9px] tracking-widest uppercase text-[#B9C6E8]">
                            Capacity
                          </span>
                        </div>
                      </div>

                      <div className="space-y-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rc-label-caps text-[#FFD682]">R2 Storage Usage</span>
                          <span className="px-2 py-0.5 rounded-full bg-white/10 text-[#B9C6E8] font-mono text-[11px]">
                            Cloudflare R2 + D1
                          </span>
                        </div>
                        <div className="font-editorial text-2xl sm:text-[28px] font-medium tracking-tight text-white">
                          {formatBytes(stats.totalBytes)}{' '}
                          <span className="text-[#93A0BC] font-normal text-base">
                            / {formatBytes(stats.limitBytes)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#070E1D]/60 text-[#DCE2F8] font-mono text-[11px]">
                            <span className="w-1.5 h-1.5 rounded-full bg-[#FFD682]" />
                            Auto-cleanup: <strong>{stats.triggerPct}% &rarr; {stats.targetPct}%</strong>
                          </span>
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#070E1D]/60 text-[#DCE2F8] font-mono text-[11px]">
                            <History className="w-3.5 h-3.5 text-[#B9C6E8]" />
                            Oldest file:{' '}
                            <strong>
                              {stats.oldestActiveFileDate
                                ? new Date(stats.oldestActiveFileDate).toLocaleDateString()
                                : 'None'}
                            </strong>
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Right: 5 Frosted Counter Chips */}
                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 w-full lg:w-auto">
                      {[
                        {
                          label: 'Images',
                          count: stats.countsByType.image ?? 0,
                          Icon: ImageIcon,
                          highlight: false,
                          onClick: () => setTab('files'),
                        },
                        {
                          label: 'Documents',
                          count: stats.countsByType.document ?? 0,
                          Icon: FileText,
                          highlight: true,
                          onClick: () => setTab('files'),
                        },
                        {
                          label: 'Videos',
                          count: stats.countsByType.video ?? 0,
                          Icon: Film,
                          highlight: false,
                          onClick: () => setTab('files'),
                        },
                        {
                          label: 'Links',
                          count: stats.countsByType.link ?? 0,
                          Icon: Link2,
                          highlight: false,
                          onClick: () => setTab('files'),
                        },
                      ].map(({ label, count, Icon, highlight, onClick }) => (
                        <button
                          key={label}
                          type="button"
                          onClick={onClick}
                          className="text-left flex flex-col justify-between p-3 rounded-xl bg-[#070E1D]/55 hover:bg-[#070E1D]/80 border border-white/10 backdrop-blur-md min-w-[96px] transition cursor-pointer"
                        >
                          <div
                            className={`flex items-center justify-between gap-2 font-mono text-[11px] ${
                              highlight ? 'text-[#FFD682]' : 'text-[#B9C6E8]'
                            }`}
                          >
                            <span>{label}</span>
                            <Icon className="w-4 h-4 shrink-0" />
                          </div>
                          <span
                            className={`font-editorial text-2xl font-bold mt-2 ${
                              highlight ? 'text-[#FFD682]' : 'text-white'
                            }`}
                          >
                            {count}
                          </span>
                        </button>
                      ))}

                      <button
                        type="button"
                        onClick={() => setTab('reports')}
                        className="col-span-2 sm:col-span-1 text-left flex flex-col justify-between p-3 rounded-xl bg-[#070E1D]/55 hover:bg-[#070E1D]/80 border border-white/10 backdrop-blur-md min-w-[108px] transition cursor-pointer"
                      >
                        <div className="flex items-center justify-between gap-2 font-mono text-[11px] text-[#B9C6E8]">
                          <span className="truncate">Open Reports</span>
                          <Flag className="w-4 h-4 shrink-0" />
                        </div>
                        <div className="flex items-center justify-between mt-2">
                          <span className="font-editorial text-2xl font-bold text-white">
                            {stats.unresolvedReportsCount}
                          </span>
                          <span
                            className={`w-2 h-2 rounded-full ${
                              stats.unresolvedReportsCount > 0
                                ? 'bg-rose-400 animate-ping'
                                : 'bg-emerald-400'
                            }`}
                          />
                        </div>
                      </button>
                    </div>
                  </div>

                  {/* Bottom Interactive Bar */}
                  <div className="relative z-10 flex flex-wrap items-center justify-between gap-3 pt-4 mt-5 border-t border-white/15">
                    <div className="flex items-center gap-2 text-[#B9C6E8] font-mono text-xs">
                      <HardDrive className="w-4 h-4 text-[#FFD682] shrink-0" />
                      <span>
                        Storage auto-pruning triggers automatically if utilization surpasses{' '}
                        {formatBytes(triggerCeilingBytes)} ({stats.triggerPct}%).
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={() => setConfirmCleanupOpen(true)}
                      disabled={runningCleanup}
                      className="rc-btn-gold px-5 py-2.5 rounded-xl text-xs sm:text-sm inline-flex items-center gap-2 cursor-pointer"
                    >
                      <Sparkles className="w-4 h-4" />
                      <span>{runningCleanup ? 'Running Cleanup...' : 'Run Storage Cleanup Now'}</span>
                    </button>
                  </div>
                </section>
              )
            )}

            <AdminAnalyticsSection
              range={analyticsRange}
              onRangeChange={handleRangeChange}
              data={analyticsData}
              loading={analyticsLoading}
              error={analyticsError}
              onRetry={() => void loadAnalytics(analyticsRange)}
              storageLimitBytes={stats?.limitBytes}
              triggerPct={stats?.triggerPct}
              onNavigateFiles={() => setTab('files')}
            />
          </>
        )}

        {tab === 'files' && (
          <AdminFilesSection
            refreshNonce={refreshNonce}
            onNotice={setNotice}
            onError={setError}
            onStatsChanged={() => void refreshAll()}
            onSessionExpired={onLoggedOut}
            externalInspectItem={pendingInspectFile}
            onClearExternalInspect={() => setPendingInspectFile(null)}
          />
        )}

        {tab === 'reports' && (
          <AdminReportsSection
            refreshNonce={refreshNonce}
            onNotice={setNotice}
            onError={setError}
            onReportsChanged={() => void refreshAll()}
            onSessionExpired={onLoggedOut}
          />
        )}

        {tab === 'logs' && (
          <AdminLogsSection
            refreshNonce={refreshNonce}
            onError={setError}
            onSessionExpired={onLoggedOut}
            onConfigureThresholds={() => setTab('settings')}
          />
        )}

        {tab === 'gemini' && (
          <AdminGeminiSettings
            onNotice={setNotice}
            onError={setError}
            onSessionExpired={onLoggedOut}
          />
        )}

        {tab === 'settings' && (
          <AdminCleanupSettingsSection
            stats={stats}
            onNotice={setNotice}
            onError={setError}
            onChanged={() => void refreshAll()}
            onSessionExpired={onLoggedOut}
          />
        )}

        {tab === 'account' && (
          <AdminAccountSection
            ownerEmail={ownerEmail}
            refreshNonce={refreshNonce}
            onNotice={setNotice}
            onError={setError}
            onSessionExpired={onLoggedOut}
          />
        )}
      </main>

      {/* Royal Command Footer */}
      <footer className="border-t border-[var(--rc-border)] bg-[var(--rc-surface-lowest)] py-4 mt-8">
        <div className="max-w-[1360px] mx-auto px-4 sm:px-6 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-3 text-[var(--rc-text-muted)]">
            <Link to="/terms" className="hover:text-[var(--rc-gold)] transition-colors">
              Terms and Privacy
            </Link>
            <span className="opacity-40">&bull;</span>
            <Link to="/report" className="hover:text-[var(--rc-gold)] transition-colors">
              Report Abuse
            </Link>
          </div>
          <div className="font-mono text-[11px] text-[var(--rc-text-muted)]">
            &copy; {new Date().getFullYear()} Azhar Kashaf Center. All rights reserved.
          </div>
        </div>
      </footer>

      <AdminCommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        activeTab={tab}
        onSelectTab={setTab}
        onRefresh={() => void refreshAll()}
        onRunCleanup={() => setConfirmCleanupOpen(true)}
        autoRefreshEnabled={autoRefreshEnabled}
        onToggleAutoRefresh={() => setAutoRefreshEnabled((v) => !v)}
        isDark={isDark}
        onToggleTheme={toggleTheme}
        onLogout={() => void handleLogout()}
        onGoHome={() => navigate('/')}
        onInspectFile={(item) => {
          setPendingInspectFile(item);
          setTab('files');
        }}
      />

      <ConfirmDialog
        open={confirmCleanupOpen}
        title="Run Storage Cleanup Now?"
        description="This will immediately delete the oldest active files from R2 until usage drops to your target threshold."
        confirmLabel="Run Cleanup Now"
        requireWord="CONFIRM"
        loading={runningCleanup}
        onConfirm={() => void handleManualCleanup()}
        onCancel={() => setConfirmCleanupOpen(false)}
      />
    </div>
  );
}
