import { useState, useEffect } from 'react';
import { Input } from '../ui/Input';
import { Button } from '../ui/Button';
import { db } from '../../db';
import { deriveKey, generateSyncSalt, checkVerifier, cacheEncryptionKey } from '../../sync/crypto';
import { getFile } from '../../sync/github-api';
import { onEncryptionPasswordNeeded, offEncryptionPasswordNeeded, syncNow } from '../../sync/sync-engine';
import { getSyncPat, rememberSyncPassword } from '../../sync/sync-credentials';
import { publishOwnRegistryEntry } from '../../sync/remote-unlock';
import { recordError } from '../../lib/diagnostics';
import { panicWipe } from '../../lib/panic-wipe';
import { checkSecretStrength } from '../../lib/password-strength';
import { PasswordStrengthBar } from '../ui/PasswordStrengthBar';

export function EncryptionPasswordModal() {
  // null = closed, '' = new password needed, 'salt...' = existing encryption
  const [salt, setSalt] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [rememberPassword, setRememberPassword] = useState(true);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [showWipeConfirm, setShowWipeConfirm] = useState(false);
  // The saved password stopped opening the repository (see sync-engine).
  const [keyChanged, setKeyChanged] = useState(false);

  const isNewPassword = salt === '';

  useEffect(() => {
    const handler = (s: string, opts?: { keyChanged?: boolean }) => {
      setSalt(s);
      setKeyChanged(!!opts?.keyChanged);
    };
    onEncryptionPasswordNeeded(handler);
    return () => offEncryptionPasswordNeeded(handler);
  }, []);

  if (salt === null) return null;

  async function handleWipeLocalData() {
    // The one wipe: it survives a blocked IndexedDB deletion (a second tab), and
    // also clears Cache Storage, sessionStorage and the service worker, which the
    // ad-hoc deletion this used to do left behind. Reloads when done.
    await panicWipe();
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!password.trim()) return;

    setLoading(true);
    setError('');

    try {
      if (isNewPassword) {
        // Confirm password match
        if (password !== confirmPassword) {
          setError('Passwords do not match');
          setLoading(false);
          return;
        }
        // Block weak sync passwords: this is the single secret protecting ALL synced
        // data at the backend, where PBKDF2 makes offline guessing cheapest (ACR-014).
        const strength = checkSecretStrength(password, 'sync');
        if (!strength.ok) {
          setError(strength.reason!);
          setLoading(false);
          return;
        }
        // Setting up encryption for the first time
        const newSalt = generateSyncSalt();
        const key = await deriveKey(password, newSalt);
        cacheEncryptionKey(key, newSalt);

        // Save password
        await rememberSyncPassword(password); // the vault on a Paranoid device, never plaintext

        // Close modal and retry sync
        setSalt(null);
        setPassword('');
        setConfirmPassword('');
        setError('');
        syncNow();
      } else {
        // Unlocking existing encryption
        const key = await deriveKey(password, salt!);

        // Verify against remote
        const local = await db.localSettings.get('local');
        const pat = await getSyncPat(); // a Paranoid device keeps it in the vault
        if (!pat || !local?.githubRepo) {
          setError('Sync not configured');
          return;
        }

        const file = await getFile(pat, local.githubRepo, 'gtd25-snapshot.json');
        if (!file) {
          setError('Could not fetch remote data');
          return;
        }

        const snapshot = JSON.parse(file.data);
        const verifier = snapshot.encryptionVerifier;

        if (!verifier) {
          setError('Remote data has no verifier');
          return;
        }

        const ok = await checkVerifier(key, verifier);
        if (!ok) {
          setError('Incorrect password');
          return;
        }

        // Success — cache key
        cacheEncryptionKey(key, salt!);

        // Save password if requested
        if (rememberPassword) {
          await rememberSyncPassword(password); // the vault on a Paranoid device, never plaintext
        }
        // Every other device comes through here after a sync-password change, and
        // its registry entry (MAC'd under the old password) reads as forged until
        // it is published again — Paranoid devices never republish on their own.
        void publishOwnRegistryEntry().catch((err) => recordError('remoteUnlock.republish', err));

        // Close modal and retry sync
        setSalt(null);
        setPassword('');
        setConfirmPassword('');
        setError('');
        syncNow();
      }
    } catch {
      setError('Failed to verify password');
    } finally {
      setLoading(false);
    }
  }

  // Plain div, NOT <dialog>: this overlay must stay below top-layer elements
  // and out of the update prompt's "close all open dialogs" sweep.
  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-[100] m-auto flex h-screen w-screen items-center justify-center bg-black/30 p-0"
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-sm rounded-2xl border border-zinc-200 bg-white p-6 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900"
      >
        <h2 className="mb-1 text-lg font-medium text-zinc-800 dark:text-zinc-200">
          {isNewPassword ? 'Set Encryption Password' : 'Encryption Password Required'}
        </h2>
        <p className="mb-4 text-sm text-zinc-500 dark:text-zinc-400">
          {isNewPassword
            ? 'All synced data is encrypted. Set a password to protect your data. All devices must use the same password.'
            : keyChanged
              ? 'The password saved on this device no longer opens the repository. If you changed the sync password on another device, enter the new one. If you did not, someone with access to the repository may have altered it — your data on this device is untouched, so do not wipe it.'
              : 'Your synced data is encrypted. Enter the password to decrypt it.'}
        </p>

        <Input
          label="Password"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder={isNewPassword ? 'Choose a strong password' : 'Enter encryption password'}
          autoFocus
          disabled={loading}
        />

        {isNewPassword && <PasswordStrengthBar secret={password} kind="sync" />}

        {isNewPassword && (
          <div className="mt-2">
            <Input
              label="Confirm Password"
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="Repeat password"
              disabled={loading}
            />
          </div>
        )}

        {error && (
          <p className="mt-2 text-sm text-red-600 dark:text-red-400">{error}</p>
        )}

        {!isNewPassword && (
          <label className="mt-3 flex items-center gap-2 text-sm text-zinc-600 dark:text-zinc-400">
            <input
              type="checkbox"
              checked={rememberPassword}
              onChange={(e) => setRememberPassword(e.target.checked)}
              className="rounded border-zinc-300 dark:border-zinc-600"
              disabled={loading}
            />
            Remember password on this device
          </label>
        )}

        <div className="mt-4 flex gap-2">
          <Button size="sm" type="submit" disabled={loading || !password.trim() || (isNewPassword && !confirmPassword.trim())}>
            {loading ? 'Verifying...' : isNewPassword ? 'Set Password' : 'Unlock'}
          </Button>
        </div>

        <div className="mt-4 border-t border-zinc-200 pt-3 dark:border-zinc-700">
          {showWipeConfirm ? (
            <div className="space-y-2">
              <p className="text-xs text-red-600 dark:text-red-400">
                This will delete all local data and settings on this device. Remote data will not be affected. This cannot be undone.
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleWipeLocalData}
                  className="rounded px-2 py-1 text-xs font-medium text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950"
                >
                  Confirm wipe
                </button>
                <button
                  type="button"
                  onClick={() => setShowWipeConfirm(false)}
                  className="rounded px-2 py-1 text-xs text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setShowWipeConfirm(true)}
              className="text-xs text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300"
            >
              Can't access your data? Wipe this device and start over
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
