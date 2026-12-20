import { FileImage, FilePenLine, Moon, QrCode, ScanText, ShieldCheck, Sun } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { useTheme } from '../lib/theme';
import { useHomeSection } from '../lib/homeSectionContext';
import { useAdminShell } from '../lib/adminShellContext';
import type { HomeSection } from '../lib/homePrefs';

const NAV_SECTIONS: Array<{ id: HomeSection; label: string; icon: typeof QrCode }> = [
  { id: 'generate', label: 'Generate QR', icon: QrCode },
  { id: 'edit-document', label: 'Edit Document', icon: FileImage },
  { id: 'edit-file', label: 'Edit QR in File', icon: FilePenLine },
  { id: 'extract-data', label: 'Extract Data', icon: ScanText },
];

export function Header() {
  const { isDark, toggleTheme } = useTheme();
  const { homeSection, setHomeSection } = useHomeSection();
  const { adminConsoleActive } = useAdminShell();
  const { pathname } = useLocation();
  const isAdminRoute = pathname === '/admin' || pathname.startsWith('/admin/');
  const isHomeRoute = pathname === '/';

  if (isAdminRoute && adminConsoleActive) {
    return null;
  }

  return (
    <header className="ck-header sticky top-0 z-40 border-b ck-border-hairline bg-[color-mix(in_srgb,var(--ck-surface)_88%,transparent)] backdrop-blur-xl transition-colors duration-200">
      <div className="max-w-[1360px] mx-auto px-4 sm:px-6 lg:px-8 h-[72px] flex items-center justify-between gap-3">
        {/* Brand Monogram + Title */}
        <Link
          to="/"
          onClick={() => {
            if (!isHomeRoute) setHomeSection('generate');
          }}
          className="flex items-center gap-3 group shrink-0"
        >
          <div className="rounded-xl px-1.5 py-1 dark:bg-[#F8FAFC] dark:ring-1 dark:ring-[#E8B94F]/35 transition-colors shrink-0">
            <img
              src="./logo-ak.png"
              alt="Azhar Kashaf Center Logo"
              className="h-8 w-auto object-contain transition-transform duration-150 group-hover:scale-105"
            />
          </div>
          <div className="leading-tight">
            <div className="font-display text-base sm:text-lg font-extrabold tracking-tight ck-text-main">
              Azhar Kashaf Center
            </div>
            <div className="font-mono text-[10px] sm:text-[11px] font-semibold tracking-[0.12em] uppercase ck-gold-text">
              QR Code Service
            </div>
          </div>
        </Link>

        {/* Centered Desktop Segmented Navigation Pill Strip */}
        {!isAdminRoute && (
          <nav
            aria-label="Service sections"
            role="tablist"
            className="hidden lg:flex items-center p-1 rounded-full ck-surface-recessed gap-1 shrink-0"
          >
            {NAV_SECTIONS.map(({ id, label, icon: Icon }) => {
              const active = isHomeRoute && homeSection === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setHomeSection(id)}
                  className={`inline-flex items-center gap-1.5 px-3 xl:px-4 py-1.5 rounded-full text-xs xl:text-[13px] font-semibold whitespace-nowrap shrink-0 transition-all duration-150 cursor-pointer ${
                    active
                      ? 'bg-[#0A1832] text-white dark:bg-[#E8B94F] dark:text-[#0B0B0F] shadow-sm'
                      : 'ck-text-muted hover:text-[var(--ck-text)] hover:bg-[var(--ck-surface)]'
                  }`}
                >
                  <Icon
                    className={`w-3.5 h-3.5 shrink-0 ${
                      active ? 'text-[#D9A441] dark:text-[#0B0B0F]' : ''
                    }`}
                  />
                  <span>{label}</span>
                </button>
              );
            })}
          </nav>
        )}

        {/* Right Controls: Security Pill + Theme Toggle */}
        <div className="flex items-center gap-2 sm:gap-3 shrink-0">
          <div className="hidden sm:inline-flex items-center gap-2 px-3 py-1.5 rounded-full ck-surface-recessed text-xs font-semibold ck-text-main">
            <span className="relative flex h-2 w-2" aria-hidden="true">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-500 opacity-75" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
            </span>
            <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>{isAdminRoute ? 'Admin Console' : 'Secure & Private'}</span>
          </div>

          <button
            type="button"
            onClick={toggleTheme}
            aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
            title={isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            className="w-10 h-10 rounded-full ck-surface-recessed hover:border-[var(--brand-gold-border)] flex items-center justify-center ck-text-main transition-colors cursor-pointer"
          >
            {isDark ? (
              <Sun className="w-[18px] h-[18px] text-[#E8B94F]" />
            ) : (
              <Moon className="w-[18px] h-[18px] text-[#0A1832]" />
            )}
          </button>
        </div>
      </div>

      {/* Mobile & Tablet Segmented Pill Bar */}
      {!isAdminRoute && (
        <div className="lg:hidden border-t ck-border-hairline px-3 py-2 bg-[var(--ck-surface)]">
          <nav
            aria-label="Mobile service sections"
            role="tablist"
            className="grid grid-cols-2 sm:grid-cols-4 gap-1 p-1 rounded-2xl sm:rounded-full ck-surface-recessed max-w-2xl mx-auto"
          >
            {NAV_SECTIONS.map(({ id, label, icon: Icon }) => {
              const active = isHomeRoute && homeSection === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setHomeSection(id)}
                  className={`flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-full text-[11px] font-bold whitespace-nowrap transition-all cursor-pointer ${
                    active
                      ? 'bg-[#0A1832] text-white dark:bg-[#E8B94F] dark:text-[#0B0B0F] shadow-xs'
                      : 'ck-text-muted hover:text-[var(--ck-text)]'
                  }`}
                >
                  <Icon
                    className={`w-3.5 h-3.5 shrink-0 ${
                      active ? 'text-[#D9A441] dark:text-[#0B0B0F]' : ''
                    }`}
                  />
                  <span className="truncate">{label}</span>
                </button>
              );
            })}
          </nav>
        </div>
      )}
    </header>
  );
}
