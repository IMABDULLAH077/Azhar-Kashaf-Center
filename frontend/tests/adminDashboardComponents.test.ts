import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { AdminAccountSection } from '../src/components/AdminAccountSection';
import {
  AdminAnalyticsSection,
  formatDeltaText,
  formatShortDate,
} from '../src/components/AdminAnalyticsSection';
import { AdminCleanupSettingsSection } from '../src/components/AdminCleanupSettingsSection';
import { AdminCommandPalette } from '../src/components/AdminCommandPalette';
import { AdminFilesSection } from '../src/components/AdminFilesSection';
import { AdminGeminiSettings } from '../src/components/AdminGeminiSettings';
import { AdminLogsSection } from '../src/components/AdminLogsSection';
import { AdminReportsSection } from '../src/components/AdminReportsSection';
import { ConfirmDialog } from '../src/components/ConfirmDialog';
import { PasswordInput } from '../src/components/PasswordInput';
import { AdminDashboard } from '../src/pages/AdminDashboard';
import type { AdminAnalyticsResponse, AdminStatsResponse } from '../src/lib/api';

function buildSampleAnalytics(empty = false): AdminAnalyticsResponse {
  return {
    range: '30d',
    days: 30,
    summary: empty
      ? {
          uploadsCurrent: 0,
          uploadsPrevious: 0,
          uploadsDeltaPct: null,
          scansCurrent: 0,
          scansPrevious: 0,
          scansDeltaPct: null,
          reportsCurrent: 0,
          reportsPrevious: 0,
          reportsDeltaPct: null,
          storageUsedBytes: 0,
          storageAddedCurrent: 0,
          storageAddedPrevious: 0,
          storageDeltaPct: null,
        }
      : {
          uploadsCurrent: 12,
          uploadsPrevious: 8,
          uploadsDeltaPct: 50,
          scansCurrent: 140,
          scansPrevious: 100,
          scansDeltaPct: 40,
          reportsCurrent: 2,
          reportsPrevious: 4,
          reportsDeltaPct: -50,
          storageUsedBytes: 24 * 1024 * 1024,
          storageAddedCurrent: 12 * 1024 * 1024,
          storageAddedPrevious: 6 * 1024 * 1024,
          storageDeltaPct: 100,
        },
    uploadsSeries: empty
      ? [{ date: '2026-11-26', image: 0, document: 0, video: 0, link: 0, total: 0 }]
      : [
          { date: '2026-11-25', image: 2, document: 1, video: 0, link: 1, total: 4 },
          { date: '2026-11-26', image: 4, document: 2, video: 1, link: 1, total: 8 },
        ],
    storageSeries: empty
      ? [{ date: '2026-11-26', totalBytes: 0, totalMb: 0 }]
      : [
          { date: '2026-11-25', totalBytes: 12 * 1024 * 1024, totalMb: 12 },
          { date: '2026-11-26', totalBytes: 24 * 1024 * 1024, totalMb: 24 },
        ],
    storageByType: empty
      ? []
      : [
          { type: 'image', bytes: 10 * 1024 * 1024, count: 6 },
          { type: 'document', bytes: 14 * 1024 * 1024, count: 3 },
          { type: 'link', bytes: 0, count: 2 },
        ],
    scansSeries: empty
      ? [{ date: '2026-11-26', image: 0, document: 0, video: 0, link: 0, total: 0 }]
      : [
          { date: '2026-11-25', image: 30, document: 10, video: 5, link: 15, total: 60 },
          { date: '2026-11-26', image: 40, document: 15, video: 5, link: 20, total: 80 },
        ],
    reportsSeries: empty
      ? [{ date: '2026-11-26', open: 0, reviewing: 0, resolved: 0, dismissed: 0, total: 0 }]
      : [{ date: '2026-11-26', open: 1, reviewing: 1, resolved: 0, dismissed: 0, total: 2 }],
    reportsByStatus: empty
      ? { open: 0, reviewing: 0, resolved: 0, dismissed: 0 }
      : { open: 1, reviewing: 1, resolved: 3, dismissed: 1 },
    loginsSeries: empty
      ? [{ date: '2026-11-26', success: 0, failed: 0 }]
      : [{ date: '2026-11-26', success: 3, failed: 1 }],
    topLargest: empty
      ? []
      : [
          {
            id: 'doc_large_1',
            type: 'document',
            original_name: 'annual-handbook.pdf',
            size_bytes: 14 * 1024 * 1024,
            access_count: 25,
            created_at: 1_764_000_000_000,
          },
        ],
    topAccessed: empty
      ? []
      : [
          {
            id: 'lnk_pop_1',
            type: 'link',
            original_name: null,
            target_url: 'https://example.com/portal',
            size_bytes: 0,
            access_count: 95,
            last_accessed_at: 1_764_100_000_000,
            created_at: 1_764_000_000_000,
          },
        ],
  };
}

describe('Admin Dashboard V2 Frontend Components & Helpers', () => {
  it('formats short dates and period delta text accurately', () => {
    expect(formatShortDate('2026-11-26')).toBe('11-26');
    expect(formatShortDate('')).toBe('');
    expect(formatDeltaText(50, 8, 12)).toBe('+50% vs prev period');
    expect(formatDeltaText(-25, 4, 3)).toBe('-25% vs prev period');
    expect(formatDeltaText(null, 0, 5)).toBe('New activity vs prev period');
    expect(formatDeltaText(null, 0, 0)).toBe('No prior period data');
  });

  it('renders AdminAnalyticsSection loading, error, empty, and chart states cleanly', () => {
    const noop = () => {};

    const loadingHtml = renderToStaticMarkup(
      React.createElement(AdminAnalyticsSection, {
        range: '30d',
        onRangeChange: noop,
        data: null,
        loading: true,
        error: null,
        onRetry: noop,
      })
    );
    expect(loadingHtml).toContain('animate-pulse');

    const errorHtml = renderToStaticMarkup(
      React.createElement(AdminAnalyticsSection, {
        range: '30d',
        onRangeChange: noop,
        data: null,
        loading: false,
        error: 'Analytics timeout',
        onRetry: noop,
      })
    );
    expect(errorHtml).toContain('Analytics timeout');
    expect(errorHtml).toContain('Retry');

    const emptyHtml = renderToStaticMarkup(
      React.createElement(AdminAnalyticsSection, {
        range: '7d',
        onRangeChange: noop,
        data: buildSampleAnalytics(true),
        loading: false,
        error: null,
        onRetry: noop,
      })
    );
    expect(emptyHtml).toContain('No uploads or short links recorded in this period.');
    expect(emptyHtml).toContain('No QR scans or short-link visits logged in this period yet.');
    expect(emptyHtml).toContain('Storage usage is currently 0 B.');

    const fullHtml = renderToStaticMarkup(
      React.createElement(AdminAnalyticsSection, {
        range: '30d',
        onRangeChange: noop,
        data: buildSampleAnalytics(false),
        loading: false,
        error: null,
        onRetry: noop,
      })
    );
    expect(fullHtml).toContain('Uploads &amp; Links (30d)');
    expect(fullHtml).toContain('+50% vs prev period');
    expect(fullHtml).toContain('+40% vs prev period');
    expect(fullHtml).toContain('-50% vs prev period');
    expect(fullHtml).toContain('annual-handbook.pdf');
    expect(fullHtml).toContain('https://example.com/portal');
    expect(fullHtml).toContain('<svg');
  });

  it('renders ConfirmDialog and PasswordInput with accessible attributes', () => {
    const noop = () => {};

    const closedHtml = renderToStaticMarkup(
      React.createElement(ConfirmDialog, {
        open: false,
        title: 'Delete file?',
        description: 'Cannot undo.',
        onConfirm: noop,
        onCancel: noop,
      })
    );
    expect(closedHtml).toBe('');

    const openHtml = renderToStaticMarkup(
      React.createElement(ConfirmDialog, {
        open: true,
        title: 'Delete 3 items?',
        description: 'This permanently removes R2 objects.',
        confirmLabel: 'Delete Permanently',
        onConfirm: noop,
        onCancel: noop,
      })
    );
    expect(openHtml).toContain('role="dialog"');
    expect(openHtml).toContain('Delete 3 items?');
    expect(openHtml).toContain('Delete Permanently');

    const pwHtml = renderToStaticMarkup(
      React.createElement(PasswordInput, {
        placeholder: 'Enter password',
        minLength: 8,
      })
    );
    expect(pwHtml).toContain('type="password"');
    expect(pwHtml).toContain('aria-label="Show password"');
    expect(pwHtml).toContain('aria-pressed="false"');
  });

  it('renders upgraded admin tab sections safely in SSR/Node check', () => {
    const noop = () => {};
    const sampleStats: AdminStatsResponse = {
      totalBytes: 1024,
      limitBytes: 9.5 * 1024 * 1024 * 1024,
      percentUsed: 0.01,
      triggerPct: 80,
      targetPct: 70,
      expireLinksMonths: null,
      retentionImageDays: 14,
      retentionDocumentDays: 30,
      retentionVideoDays: null,
      retentionLinkDays: 90,
      countsByType: { image: 2, document: 1, video: 0, link: 1 },
      oldestActiveFileDate: null,
      unresolvedReportsCount: 1,
      cleanupLogs: [],
      loginAttempts: [],
    };

    const filesHtml = renderToStaticMarkup(
      React.createElement(AdminFilesSection, {
        refreshNonce: 0,
        onNotice: noop,
        onError: noop,
        onStatsChanged: noop,
        onSessionExpired: noop,
      })
    );
    expect(filesHtml).toContain('Search by ID, filename, or URL...');
    expect(filesHtml).toContain('Scans');

    const reportsHtml = renderToStaticMarkup(
      React.createElement(AdminReportsSection, {
        refreshNonce: 0,
        onNotice: noop,
        onError: noop,
        onReportsChanged: noop,
        onSessionExpired: noop,
      })
    );
    expect(reportsHtml).toContain('Search ID, reason, notes...');
    expect(reportsHtml).toContain('Reviewing');

    const logsHtml = renderToStaticMarkup(
      React.createElement(AdminLogsSection, {
        refreshNonce: 0,
        onError: noop,
        onSessionExpired: noop,
      })
    );
    expect(logsHtml).toContain('Export CSV');
    expect(logsHtml).toContain('Storage Cleanup Runs');
    expect(logsHtml).toContain('Admin Login');

    const settingsHtml = renderToStaticMarkup(
      React.createElement(AdminCleanupSettingsSection, {
        stats: sampleStats,
        onNotice: noop,
        onError: noop,
        onChanged: noop,
        onSessionExpired: noop,
      })
    );
    expect(settingsHtml).toContain('Fixed Retention Policy (Configured on Server)');
    expect(settingsHtml).toContain('Preview Cleanup');
    expect(settingsHtml).toContain('90–180 days (3–6 months)');

    const accountHtml = renderToStaticMarkup(
      React.createElement(AdminAccountSection, {
        ownerEmail: 'owner@example.com',
        refreshNonce: 0,
        onNotice: noop,
        onError: noop,
        onSessionExpired: noop,
      })
    );
    expect(accountHtml).toContain('owner@example.com');
    expect(accountHtml).toContain('Change Owner Password');
    expect(accountHtml).toContain('Sign Out Other Devices');

    const geminiHtml = renderToStaticMarkup(
      React.createElement(AdminGeminiSettings, {
        onNotice: noop,
        onError: noop,
        onSessionExpired: noop,
      })
    );
    expect(geminiHtml).toContain('Paste Gemini API key (AIza...)');
    expect(geminiHtml).toContain('Keys are encrypted at rest with AES-GCM');

    const confirmWordHtml = renderToStaticMarkup(
      React.createElement(ConfirmDialog, {
        open: true,
        title: 'Immediate Purge',
        description: 'Confirm purge.',
        confirmLabel: 'Run Cleanup',
        requireWord: 'CONFIRM',
        onConfirm: noop,
        onCancel: noop,
      })
    );
    expect(confirmWordHtml).toContain('CONFIRM');
    expect(confirmWordHtml).toContain('disabled=""');

    const paletteHtml = renderToStaticMarkup(
      React.createElement(AdminCommandPalette, {
        open: true,
        onClose: noop,
        activeTab: 'overview',
        onSelectTab: noop,
        onRefresh: noop,
        onRunCleanup: noop,
        autoRefreshEnabled: true,
        onToggleAutoRefresh: noop,
        isDark: true,
        onToggleTheme: noop,
        onLogout: noop,
        onGoHome: noop,
      })
    );
    expect(paletteHtml).toContain('Navigation Sections');
    expect(paletteHtml).toContain('Quick Actions');
    expect(paletteHtml).toContain('Run Storage Cleanup Now');

    const dashboardHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(AdminDashboard, {
          ownerEmail: 'owner@example.com',
          onLoggedOut: noop,
        })
      )
    );
    expect(dashboardHtml).toContain('Azhar Kashaf Center');
    expect(dashboardHtml).toContain('Files and Links');
    expect(dashboardHtml).toContain('Abuse Reports');
    expect(dashboardHtml).toContain('Cleanup and Login Logs');
    expect(dashboardHtml).toContain('Gemini AI Keys');
    expect(dashboardHtml).toContain('Cleanup Settings');
    expect(dashboardHtml).toContain('Account and Sessions');
  });
});
