// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { CryptoMigrationDialog } from '../../components/banners/CryptoMigrationDialog';
import { publishCryptoMigration } from '../../crypto/migration-progress';
import '../setup-component';


afterEach(() => act(() => publishCryptoMigration(null)));

describe('CryptoMigrationDialog', () => {
  it('shows nothing while no move runs', () => {
    render(<CryptoMigrationDialog />);
    expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
  });

  it('asks to keep the window open, with a progress bar, while the repository moves', () => {
    render(<CryptoMigrationDialog />);
    act(() => publishCryptoMigration({ kind: 'repository', rotation: { phase: 'files', done: 1, total: 4 } }));
    expect(screen.getByRole('dialog', { name: 'Updating the encryption', hidden: true })).toBeTruthy();
    expect(screen.getByText(/Keep this window open/)).toBeTruthy();
    const bar = screen.getByRole('progressbar', { hidden: true });
    expect(Number(bar.getAttribute('aria-valuenow'))).toBeGreaterThan(16); // past the first step
    expect(screen.getByText(/Re-encrypting shared files 2\/4/)).toBeTruthy();
  });

  it('counts items while this device is re-sealed, and goes when it ends', () => {
    render(<CryptoMigrationDialog />);
    act(() => publishCryptoMigration({ kind: 'device', done: 30, total: 60 }));
    expect(screen.getByText(/Keep this window open/)).toBeTruthy();
    expect(screen.getByRole('progressbar', { hidden: true }).getAttribute('aria-valuenow')).toBe('50');
    expect(screen.getByText('30 of 60 items')).toBeTruthy();
    act(() => publishCryptoMigration(null));
    expect(screen.queryByText(/Keep this window open/)).toBeNull();
  });
});
