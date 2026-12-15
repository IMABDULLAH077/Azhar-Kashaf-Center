import { Link, useLocation } from 'react-router-dom';
import { useAdminShell } from '../lib/adminShellContext';

export function Footer() {
  const { adminConsoleActive } = useAdminShell();
  const { pathname } = useLocation();
  const isAdminRoute = pathname === '/admin' || pathname.startsWith('/admin/');

  if (isAdminRoute && adminConsoleActive) {
    return null;
  }

  return (
    <footer className="border-t ck-border-hairline bg-[var(--ck-surface)] mt-14 transition-colors duration-200">
      <div className="max-w-[1360px] mx-auto px-4 sm:px-6 lg:px-8 py-6 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs ck-text-muted">
        <div className="flex items-center gap-3">
          <div className="rounded-lg px-1.5 py-0.5 dark:bg-[#F8FAFC] dark:ring-1 dark:ring-[#E8B94F]/35 shrink-0">
            <img src="./logo-ak.png" alt="Azhar Kashaf Center" className="h-5 w-auto" />
          </div>
          <span className="font-display font-bold ck-text-main text-sm">
            Azhar Kashaf Center
          </span>
          <span className="hidden sm:inline ck-text-muted opacity-50">|</span>
          <span className="hidden sm:inline font-mono text-[11px]">
            &copy; {new Date().getFullYear()} All rights reserved.
          </span>
        </div>

        <div className="flex flex-col sm:flex-row items-center justify-center gap-2 sm:gap-5">
          <div className="flex items-center gap-4 sm:gap-5">
            <Link
              to="/terms"
              className="font-medium hover:text-[var(--ck-text)] transition-colors"
            >
              Terms &amp; Privacy
            </Link>
            <span className="opacity-30" aria-hidden="true">|</span>
            <Link
              to="/report"
              className="font-medium hover:text-[var(--ck-text)] transition-colors"
            >
              Report Abuse
            </Link>
          </div>
          <span className="sm:hidden font-mono text-[11px] opacity-80">
            &copy; {new Date().getFullYear()} Azhar Kashaf Center
          </span>
        </div>
      </div>
    </footer>
  );
}
