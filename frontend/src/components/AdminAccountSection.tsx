import { useCallback, useEffect, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  KeyRound,
  Laptop,
  LogOut,
  Mail,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import {
  adminApi,
  isAdminUnauthorizedError,
  MIN_ADMIN_PASSWORD_LENGTH,
  type AdminSessionSummary,
  type EmailChangeStatusResponse,
  type SecurityCodeStatusResponse,
} from '../lib/api';
import { ConfirmDialog } from './ConfirmDialog';
import { PasswordInput } from './PasswordInput';

interface AdminAccountSectionProps {
  ownerEmail: string;
  refreshNonce: number;
  onNotice: (msg: string | null) => void;
  onError: (msg: string | null) => void;
  onSessionExpired: () => void;
}

/** Owner Account & Sessions tab: password change and active session management. */
function maskEmailDisplay(email: string): string {
  const trimmed = email.trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0) return '*****';
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  const prefix = local.slice(0, local.length > 2 ? 2 : 1);
  return `${prefix}*****@${domain}`;
}

export function AdminAccountSection({
  ownerEmail,
  refreshNonce,
  onNotice,
  onError,
  onSessionExpired,
}: AdminAccountSectionProps) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [pwSecurityCode, setPwSecurityCode] = useState('');
  const [revokeOthers, setRevokeOthers] = useState(true);
  const [changingPassword, setChangingPassword] = useState(false);

  const [sessions, setSessions] = useState<AdminSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [confirmRevokeAll, setConfirmRevokeAll] = useState<'everywhere' | 'others' | null>(null);
  const [revoking, setRevoking] = useState(false);

  // Security Code state
  const [secStatus, setSecStatus] = useState<SecurityCodeStatusResponse | null>(null);
  const [secPassword, setSecPassword] = useState('');
  const [secOldCode, setSecOldCode] = useState('');
  const [generatingCode, setGeneratingCode] = useState(false);
  const [generatedCodeModal, setGeneratedCodeModal] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [savedCodeConfirmed, setSavedCodeConfirmed] = useState(false);

  // Change Owner Email state
  const [emailStatus, setEmailStatus] = useState<EmailChangeStatusResponse | null>(null);
  const [newEmail, setNewEmail] = useState('');
  const [emailPassword, setEmailPassword] = useState('');
  const [emailSecurityCode, setEmailSecurityCode] = useState('');
  const [changingEmail, setChangingEmail] = useState(false);
  const [emailChangeDone, setEmailChangeDone] = useState<string | null>(null);

  const loadAccountSecurityStatus = useCallback(async () => {
    try {
      const [emailRes, secRes] = await Promise.all([
        adminApi.emailChangeStatus(),
        adminApi.securityCodeStatus(),
      ]);
      setEmailStatus(emailRes);
      setSecStatus(secRes);
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onSessionExpired();
      }
    }
  }, [onSessionExpired]);

  const loadSessions = useCallback(async () => {
    setLoadingSessions(true);
    try {
      const res = await adminApi.sessions();
      setSessions(res.sessions);
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onSessionExpired();
        return;
      }
      onError(err instanceof Error ? err.message : 'Failed to load active sessions.');
    } finally {
      setLoadingSessions(false);
    }
  }, [onError, onSessionExpired]);

  useEffect(() => {
    void loadSessions();
    void loadAccountSecurityStatus();
  }, [loadSessions, loadAccountSecurityStatus, refreshNonce]);

  const handleGenerateSecurityCode = async (e: React.FormEvent) => {
    e.preventDefault();
    onError(null);
    onNotice(null);
    setGeneratingCode(true);
    try {
      const res = await adminApi.generateSecurityCode(
        secPassword,
        secStatus?.hasSecurityCode ? secOldCode : undefined
      );
      setSecPassword('');
      setSecOldCode('');
      setCopiedCode(false);
      setSavedCodeConfirmed(false);
      setGeneratedCodeModal(res.securityCode);
      await loadAccountSecurityStatus();
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onSessionExpired();
        return;
      }
      onError(err instanceof Error ? err.message : 'Failed to generate security code.');
    } finally {
      setGeneratingCode(false);
    }
  };

  const handleCopySecurityCode = async () => {
    if (!generatedCodeModal) return;
    try {
      await navigator.clipboard.writeText(generatedCodeModal);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      onError('Could not copy to clipboard — please use Download .txt or copy manually.');
    }
  };

  const handleDownloadSecurityCode = () => {
    if (!generatedCodeModal) return;
    const content = [
      'Azhar Kashaf Center — Owner Security Code',
      '===========================================',
      `Security Code: ${generatedCodeModal}`,
      `Generated At:  ${new Date().toISOString()}`,
      '',
      'Keep this code in a safe offline place. It is required to:',
      '- Change Owner Email or Password',
      '- Reset Owner Password if forgotten',
      '- Regenerate a new Security Code',
    ].join('\n');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'azhar-kashaf-security-code.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleChangeOwnerEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    onError(null);
    onNotice(null);
    setEmailChangeDone(null);
    setChangingEmail(true);
    try {
      const res = await adminApi.changeOwnerEmail(
        newEmail.trim(),
        emailPassword,
        emailSecurityCode
      );
      setNewEmail('');
      setEmailPassword('');
      setEmailSecurityCode('');
      setEmailChangeDone(res.maskedEmail);
      onNotice(res.message);
      await Promise.all([loadAccountSecurityStatus(), loadSessions()]);
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onSessionExpired();
        return;
      }
      onError(err instanceof Error ? err.message : 'Failed to change owner email.');
      await loadAccountSecurityStatus();
    } finally {
      setChangingEmail(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    onError(null);
    onNotice(null);

    if (newPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
      onError(`New password must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (newPassword !== confirmPassword) {
      onError('New passwords do not match.');
      return;
    }

    setChangingPassword(true);
    try {
      const res = await adminApi.changePassword(
        currentPassword,
        newPassword,
        pwSecurityCode,
        revokeOthers
      );
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPwSecurityCode('');
      onNotice(res.message);
      await loadSessions();
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onSessionExpired();
        return;
      }
      onError(err instanceof Error ? err.message : 'Failed to update password.');
    } finally {
      setChangingPassword(false);
    }
  };

  const handleRevokeSingle = async (session: AdminSessionSummary) => {
    onError(null);
    onNotice(null);
    try {
      const res = await adminApi.revokeSession(session.sessionId);
      if (res.revokedCurrent) {
        onSessionExpired();
        return;
      }
      onNotice(`Session "${session.label}" signed out.`);
      await loadSessions();
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onSessionExpired();
        return;
      }
      onError(err instanceof Error ? err.message : 'Could not revoke session.');
    }
  };

  const handleConfirmRevokeAll = async () => {
    if (!confirmRevokeAll) return;
    setRevoking(true);
    onError(null);
    onNotice(null);
    try {
      const keepCurrent = confirmRevokeAll === 'others';
      const res = await adminApi.revokeAllSessions(keepCurrent);
      setConfirmRevokeAll(null);
      if (res.signedOutCurrent) {
        onSessionExpired();
        return;
      }
      onNotice(`Signed out ${res.revokedCount} other session(s).`);
      await loadSessions();
    } catch (err) {
      if (isAdminUnauthorizedError(err)) {
        onSessionExpired();
        return;
      }
      onError(err instanceof Error ? err.message : 'Failed to revoke sessions.');
    } finally {
      setRevoking(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
      {/* Left column: Change Password + Change Owner Email */}
      <div className="lg:col-span-5 space-y-5">
      {/* Change Password */}
      <form
        onSubmit={handleChangePassword}
        className="rc-card p-6 space-y-4"
      >
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-[var(--rc-gold-soft)] border border-[var(--rc-gold-border)] text-[var(--rc-gold)] flex items-center justify-center shrink-0">
            <KeyRound className="w-4 h-4" />
          </div>
          <div>
            <h3 className="font-editorial text-xl font-medium text-[var(--rc-text)]">
              Change Owner Password
            </h3>
            <p className="text-xs text-[var(--rc-text-muted)] font-mono">{ownerEmail}</p>
          </div>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="acc-current-pw" className="block text-xs font-semibold text-[var(--rc-text-muted)]">
            Current Password
          </label>
          <PasswordInput
            id="acc-current-pw"
            required
            autoComplete="current-password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            className="rc-input"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="acc-new-pw" className="block text-xs font-semibold text-[var(--rc-text-muted)]">
            New Password (min {MIN_ADMIN_PASSWORD_LENGTH} characters)
          </label>
          <PasswordInput
            id="acc-new-pw"
            required
            minLength={MIN_ADMIN_PASSWORD_LENGTH}
            autoComplete="new-password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            className="rc-input"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="acc-confirm-pw" className="block text-xs font-semibold text-[var(--rc-text-muted)]">
            Confirm New Password
          </label>
          <PasswordInput
            id="acc-confirm-pw"
            required
            minLength={MIN_ADMIN_PASSWORD_LENGTH}
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            className="rc-input"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="acc-pw-sec-code" className="block text-xs font-semibold text-[var(--rc-text-muted)]">
            12-Character Security Code
          </label>
          <PasswordInput
            id="acc-pw-sec-code"
            required
            autoComplete="off"
            placeholder="XXXX-XXXX-XXXX"
            value={pwSecurityCode}
            onChange={(e) => setPwSecurityCode(e.target.value)}
            className="rc-input font-mono uppercase tracking-wider"
          />
        </div>

        <label className="flex items-center gap-2 text-xs text-[var(--rc-text-muted)] cursor-pointer pt-1">
          <input
            type="checkbox"
            checked={revokeOthers}
            onChange={(e) => setRevokeOthers(e.target.checked)}
            className="w-4 h-4 rounded accent-[#D9A441] cursor-pointer"
          />
          <span>Sign out all other devices after changing password</span>
        </label>

        <button
          type="submit"
          disabled={changingPassword}
          className="rc-btn-gold w-full py-3 px-4 rounded-xl text-sm cursor-pointer"
        >
          {changingPassword ? 'Updating Password...' : 'Update Owner Password'}
        </button>
      </form>

      {/* Change Owner Email */}
      <div className="rc-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-[var(--rc-gold-soft)] border border-[var(--rc-gold-border)] text-[var(--rc-gold)] flex items-center justify-center shrink-0">
            <Mail className="w-4 h-4" />
          </div>
          <div>
            <h3 className="font-editorial text-xl font-medium text-[var(--rc-text)]">
              Change Owner Email
            </h3>
            <p className="text-xs text-[var(--rc-text-muted)] font-mono">
              Current: {emailStatus?.maskedEmail ?? maskEmailDisplay(ownerEmail)}
            </p>
          </div>
        </div>

        {emailStatus && !emailStatus.canChange && emailStatus.nextAllowedAt && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200 flex items-start gap-2">
            <Clock className="w-4 h-4 text-[var(--rc-gold)] shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold text-[var(--rc-text)]">7-day change limit active</p>
              <p className="text-[var(--rc-text-muted)] mt-0.5">
                Next allowed change:{' '}
                <span className="font-mono text-[var(--rc-text)]">
                  {new Date(emailStatus.nextAllowedAt).toLocaleString()}
                </span>
              </p>
            </div>
          </div>
        )}

        {emailStatus && !emailStatus.hasSecurityCode && (
          <div className="rounded-xl border border-[var(--rc-gold-border)] bg-[var(--rc-gold-soft)] p-3 text-xs text-[var(--rc-text-muted)]">
            Generate your 12-character Security Code below before changing the owner email.
          </div>
        )}

        {emailChangeDone && (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs flex items-center gap-2 text-emerald-300 font-semibold">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>Owner email updated to {emailChangeDone}</span>
          </div>
        )}

        <form onSubmit={handleChangeOwnerEmail} className="space-y-3.5">
          <div className="space-y-1.5">
            <label htmlFor="acc-new-email" className="block text-xs font-semibold text-[var(--rc-text-muted)]">
              New Owner Email
            </label>
            <input
              id="acc-new-email"
              type="email"
              required
              autoComplete="off"
              disabled={emailStatus ? !emailStatus.canChange || !emailStatus.hasSecurityCode : false}
              placeholder="new-owner@example.com"
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              className="ck-input rc-input w-full px-3.5 py-2.5 text-sm disabled:opacity-50"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="acc-email-pw" className="block text-xs font-semibold text-[var(--rc-text-muted)]">
              Current Password
            </label>
            <PasswordInput
              id="acc-email-pw"
              required
              disabled={emailStatus ? !emailStatus.canChange || !emailStatus.hasSecurityCode : false}
              autoComplete="off"
              value={emailPassword}
              onChange={(e) => setEmailPassword(e.target.value)}
              className="rc-input disabled:opacity-50"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="acc-email-sec-code" className="block text-xs font-semibold text-[var(--rc-text-muted)]">
              12-Character Security Code
            </label>
            <PasswordInput
              id="acc-email-sec-code"
              required
              disabled={emailStatus ? !emailStatus.canChange || !emailStatus.hasSecurityCode : false}
              autoComplete="off"
              placeholder="XXXX-XXXX-XXXX"
              value={emailSecurityCode}
              onChange={(e) => setEmailSecurityCode(e.target.value)}
              className="rc-input font-mono uppercase tracking-wider disabled:opacity-50"
            />
          </div>

          <button
            type="submit"
            disabled={
              changingEmail ||
              (emailStatus ? !emailStatus.canChange || !emailStatus.hasSecurityCode : false)
            }
            className="rc-btn-gold w-full py-3 px-4 rounded-xl text-sm cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
          >
            {changingEmail ? 'Changing Email...' : 'Change Email'}
          </button>
        </form>
      </div>

      {/* Security Code */}
      <div className="rc-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-[var(--rc-gold-soft)] border border-[var(--rc-gold-border)] text-[var(--rc-gold)] flex items-center justify-center shrink-0">
            <ShieldAlert className="w-4 h-4" />
          </div>
          <div>
            <h3 className="font-editorial text-xl font-medium text-[var(--rc-text)]">
              Security Code
            </h3>
            <p className="text-xs text-[var(--rc-text-muted)]">
              {secStatus?.hasSecurityCode
                ? `Active · Generated ${secStatus.createdAt ? new Date(secStatus.createdAt).toLocaleDateString() : ''}`
                : 'Not generated yet — required for email, password & recovery'}
            </p>
          </div>
        </div>

        <form onSubmit={handleGenerateSecurityCode} className="space-y-3.5">
          <div className="space-y-1.5">
            <label htmlFor="acc-sec-pw" className="block text-xs font-semibold text-[var(--rc-text-muted)]">
              Current Password
            </label>
            <PasswordInput
              id="acc-sec-pw"
              required
              autoComplete="off"
              value={secPassword}
              onChange={(e) => setSecPassword(e.target.value)}
              className="rc-input"
            />
          </div>

          {secStatus?.hasSecurityCode && (
            <div className="space-y-1.5">
              <label htmlFor="acc-sec-old" className="block text-xs font-semibold text-[var(--rc-text-muted)]">
                Current Security Code (required to regenerate)
              </label>
              <PasswordInput
                id="acc-sec-old"
                required
                autoComplete="off"
                placeholder="XXXX-XXXX-XXXX"
                value={secOldCode}
                onChange={(e) => setSecOldCode(e.target.value)}
                className="rc-input font-mono uppercase tracking-wider"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={generatingCode}
            className="rc-btn-gold w-full py-3 px-4 rounded-xl text-sm cursor-pointer disabled:opacity-45"
          >
            {generatingCode
              ? 'Generating...'
              : secStatus?.hasSecurityCode
              ? 'Regenerate Security Code'
              : 'Generate Security Code'}
          </button>

          {secStatus?.hasSecurityCode && (
            <p className="text-[11px] text-[var(--rc-text-muted)] leading-relaxed">
              Lost your Security Code? Recovery requires direct Cloudflare Wrangler CLI access to reset the stored hash in D1.
            </p>
          )}
        </form>
      </div>
      </div>

      {/* Active Sessions */}
      <div className="lg:col-span-7 rc-card p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-[var(--rc-surface-high)] border border-[var(--rc-border)] text-[var(--rc-gold)] flex items-center justify-center shrink-0">
              <ShieldCheck className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-editorial text-xl font-medium text-[var(--rc-text)]">
                Active Admin Sessions
              </h3>
              <p className="text-xs text-[var(--rc-text-muted)]">
                Review active sessions and revoke access immediately if needed.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={loadingSessions}
              onClick={() => void loadSessions()}
              title="Refresh sessions"
              aria-label="Refresh active sessions"
              className="rc-btn-ghost p-2 rounded-xl cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingSessions ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              disabled={sessions.length <= 1}
              onClick={() => setConfirmRevokeAll('others')}
              className="rc-btn-ghost px-3 py-1.5 rounded-xl text-xs font-bold cursor-pointer"
            >
              Sign Out Other Devices
            </button>
            <button
              type="button"
              disabled={sessions.length === 0}
              onClick={() => setConfirmRevokeAll('everywhere')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer disabled:opacity-45"
            >
              <LogOut className="w-3.5 h-3.5" />
              Log Out Everywhere
            </button>
          </div>
        </div>

        <div className="space-y-2.5 text-xs">
          {loadingSessions && sessions.length === 0 ? (
            <div className="space-y-2 animate-pulse">
              {[1, 2].map((n) => (
                <div key={n} className="h-16 bg-[var(--rc-surface-high)] rounded-xl" />
              ))}
            </div>
          ) : sessions.length === 0 ? (
            <p className="text-[var(--rc-text-muted)] py-8 text-center">No active sessions found.</p>
          ) : (
            sessions.map((s) => (
              <div
                key={s.sessionId}
                className="border border-[var(--rc-border)] rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 bg-[var(--rc-surface-low)] hover:border-[var(--rc-border-strong)] transition-colors"
              >
                <div className="flex items-start gap-3 min-w-0">
                  <div className="w-9 h-9 rounded-lg bg-[var(--rc-surface-high)] flex items-center justify-center text-[var(--rc-gold)] shrink-0">
                    <Laptop className="w-4 h-4" />
                  </div>
                  <div className="space-y-0.5 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-[var(--rc-text)] text-sm">{s.label}</span>
                      {s.isCurrent && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/25 text-emerald-700 dark:text-[#34D399] font-mono text-[10px] font-bold">
                          <span className="w-1.5 h-1.5 rounded-full bg-current" />
                          Current Session
                        </span>
                      )}
                    </div>
                    <div className="font-mono text-[11px] text-[var(--rc-text-muted)]">
                      Last active: {new Date(s.lastSeenAt).toLocaleString()} &middot; Expires:{' '}
                      {new Date(s.expiresAt).toLocaleDateString()}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => void handleRevokeSingle(s)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-[#FFB4AB] hover:bg-rose-500/20 text-xs font-semibold cursor-pointer transition"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Revoke
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      <ConfirmDialog
        open={Boolean(confirmRevokeAll)}
        title={
          confirmRevokeAll === 'everywhere'
            ? 'Log Out of Every Session?'
            : 'Sign Out All Other Sessions?'
        }
        description={
          confirmRevokeAll === 'everywhere'
            ? 'This revokes all active admin sessions including this browser. You will need to sign in again immediately.'
            : 'All other active browser sessions will be signed out immediately while keeping this session active.'
        }
        confirmLabel={confirmRevokeAll === 'everywhere' ? 'Log Out Everywhere' : 'Sign Out Others'}
        loading={revoking}
        onConfirm={() => void handleConfirmRevokeAll()}
        onCancel={() => setConfirmRevokeAll(null)}
      />

      {/* One-time VIP Security Code Modal */}
      {generatedCodeModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="vip-sec-code-title"
        >
          <div className="rc-card max-w-md w-full p-6 border border-[var(--rc-gold-border)] shadow-2xl space-y-5 bg-[#0A1832]">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-[var(--rc-gold-soft)] border border-[var(--rc-gold-border)] text-[var(--rc-gold)] flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div>
                <span className="rc-label-caps text-[10px] text-[var(--rc-gold)] block">
                  Shown Once Only
                </span>
                <h3 id="vip-sec-code-title" className="font-editorial text-xl font-semibold text-white">
                  Save Your Security Code
                </h3>
              </div>
            </div>

            <p className="text-xs text-slate-300 leading-relaxed">
              This 12-character Security Code is shown <strong className="text-white">only once</strong> and can never be viewed again. Store it offline safely.
            </p>

            <div className="rounded-xl border border-[var(--rc-gold-border)] bg-[#060F20] p-4 text-center">
              <div className="font-mono text-2xl font-bold tracking-[0.2em] text-[#FFD682] select-all break-all">
                {generatedCodeModal}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => void handleCopySecurityCode()}
                className="rc-btn-ghost py-2.5 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
              >
                {copiedCode ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedCode ? 'Copied' : 'Copy Code'}
              </button>
              <button
                type="button"
                onClick={handleDownloadSecurityCode}
                className="rc-btn-ghost py-2.5 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                Download .txt
              </button>
            </div>

            <label className="flex items-center gap-2.5 text-xs text-slate-200 cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={savedCodeConfirmed}
                onChange={(e) => setSavedCodeConfirmed(e.target.checked)}
                className="w-4 h-4 rounded accent-[#D9A441] cursor-pointer"
              />
              <span>I saved this code</span>
            </label>

            <button
              type="button"
              disabled={!savedCodeConfirmed}
              onClick={() => setGeneratedCodeModal(null)}
              className="rc-btn-gold w-full py-3 px-4 rounded-xl text-sm cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Done & Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
