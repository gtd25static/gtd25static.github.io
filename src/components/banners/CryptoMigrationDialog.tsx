import { useSyncExternalStore } from 'react';
import { getCryptoMigrationProgress, subscribeCryptoMigration } from '../../crypto/migration-progress';
import { RotationProgressDialog } from '../settings/RotationProgressDialog';

/**
 * While the app moves this device's data, or the sync repository, to the
 * current encryption format: a modal that asks to keep the window open, with a
 * progress bar. Mounted once at the app root; shows only while a move runs.
 */
export function CryptoMigrationDialog() {
  const progress = useSyncExternalStore(subscribeCryptoMigration, getCryptoMigrationProgress, getCryptoMigrationProgress);
  if (!progress) return null;
  if (progress.kind === 'repository') {
    return (
      <RotationProgressDialog
        progress={progress.rotation}
        labels={{ snapshot: 'Rewriting your data in the current format' }}
        title="Updating the encryption"
        intro="Keep this window open until this finishes — usually under a minute. Everything in your sync repository is being re-encrypted in the current, stronger format. Your password does not change."
      />
    );
  }
  return (
    <RotationProgressDialog
      progress={null}
      device={{ done: progress.done, total: progress.total }}
      title="Updating the encryption"
      intro="Keep this window open until this finishes — usually a few seconds. The data on this device is being re-encrypted in the current format."
    />
  );
}
