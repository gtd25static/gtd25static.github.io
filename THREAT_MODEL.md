# GTD25 — Security Review & Threat Model

**Last updated:** 2026-12-13 (**Reliability review of the whole move (bae7227 → step 4): fixes.** (1) **A forced branch move is never sent twice.** The transient-error retry (step 2) re-sent every request, including the forced ref update of a history squash, of the Shared Folder branch's compaction and of a password change's file move: if the first one landed with its reply lost, a repeat moved the branch back over whatever another device pushed meanwhile — its changes, or a file it had just uploaded, gone for every other device. A forced move is now sent once; after an unclear failure the branch is read and the move counts as done only if the branch is on the new commit. The post‑move squash runs under the sync lock, one after‑sync run at a time per tab, and backs off an hour after a race or failure. (2) A retried create that had landed is recognised as its own (a password change's remote mark, a Shared Folder upload) instead of being reported as another device's change or a failure. (3) A large upload that times out is not sent three times. (4) **Remote unlock:** the registry key (MAC, seal, invite psk) comes from the keyring of the key the last sync verified, not from a stored password that may be older — invites sealed under a wrong key opened for nobody and the device's own entry was re‑MAC'd unverifiably; a hand‑out refuses to run when the registry verifies nobody; a key staged by a hand‑out that a dead tab cut short records which hand‑out and for whom, and is finished after a sync — a removal's never by handing the key to the device removed, and a removal never reuses a key staged for anything else; "Turn off" runs under the hand‑out lock, and a re‑hand‑out promotes only if the key it delivered is still the vault's (a re‑key or turn‑off meanwhile wins); a re‑key drops the request psk with the key it derives from; requests no longer refuse because an approver's recorded capabilities are stale. (5) A safety copy started before the secondary passphrase's re‑init cannot survive it (purged again after the swap; a copy whose at‑rest key changed while it ran is not kept). (6) The Argon2 worker's timeout counts the derivations queued ahead, and a timed‑out worker is replaced rather than given up for the page. **Impact on prior conclusions:** none weakened; Scenario 8 (remote unlock) and the integrity of synced data improved. Not changed: a squash's own one‑request window between its last read and its move (a concurrent push landing exactly there is still lost to the other devices; pre‑existing, monthly), and a vault check value or approver seal in a pre‑envelope format (only on a device that skipped the re‑sealing builds) still reads as unreadable / altered.)

**Previously updated:** 2026-12-13 (**Step 4, the last of the move to the "Right Answers": the older formats are no longer read.** Once the encryption audit came back clean on every one of the user's five devices (two without Paranoid Mode, three with it) and the repository's history was down to the current formats, this build stops reading — and so stops trusting — what came before. **Refused now:** ciphertext without an envelope header (records, changelog, backups, verifiers, the at‑rest store, shared files in all three of their older shapes, unlock answers); every "no additional data" fallback; a repository salt of the PBKDF2 kind (sync key and registry keys alike: "uses a key derivation this app no longer supports"); a vault with no recorded KDF (PBKDF2, from before Argon2id); registry entries with their name in the clear (they count as absent); ECIES remote‑unlock invites and requests (only HPKE is read or written; an approver whose build does not say `hpke1` is refused a hand‑out with a message, and a protected device without its request psk asks for remote unlock to be set up again rather than writing ECIES). **Gone with them:** the automatic repository move, the at‑rest re‑seal and its dialog, the "Update repository" button, the tab‑reload announcement, the one‑time registry sealing pass, and the remote‑unlock upgrade — which shrinks to its last useful part: after a sync‑password change the SAME remote‑unlock key is handed out again in HPKE under the new keyring. **Kept on purpose, with the reason in the code:** (a) the readers of the two pre‑envelope DEK wrap formats — a wrap is rewritten only when its key is used, slot 2 (the secondary passphrase) is never inspected or reported, and an unused security key's wrap likewise, so dropping them would turn a long‑standing secondary passphrase into a "wrong passphrase" that counts toward the wipe; (b) importing an export ZIP made before (PBKDF2 key, header‑less) — a file the user keeps, outside anything the app can move; it is read only, nothing writes it; (c) the audit, which still names an older format if one ever turns up. **Safety nets for a device the audit did not see** (one that skips straight from an older build): a vault check value in an older format is reported as "vault data is unreadable", never as a wrong passphrase — the DEK came out of an authenticated unwrap, so it does not count toward the wipe; remote unlock repairs itself after a sync while unlocked — a missing request psk, approvers listed without what their builds speak, or a key the previous builds staged for their move to HPKE are all brought up to date by handing the key out again (the same key, or the staged one, then made current); a hand‑out is recorded as done for a repository key only once it reached every approver under that key; a hand‑out to an approver whose build cannot read HPKE is refused with its name before anything is staged; a key‑change pin left by the PBKDF2 move is forgotten instead of blocking the next password change. The markers those builds wrote in localStorage are removed at every start (and by the secondary‑passphrase re‑init, with the newer housekeeping markers, which also name a device's past). **Why it was safe for the vault KDF**, which the audit does not report: the audit found the slot‑1 wrap in the current format on all three Paranoid devices, and the only path that rewrites slot 1 in that format on a PBKDF2 vault is the upgrade to Argon2id on the same unlock. **Impact on prior conclusions:** improved — a repository writer (PAT) can no longer make a device read a header‑less or unbound ciphertext, steer it back to PBKDF2 with a bare salt, or get an ECIES message processed; the attack surface of every reader shrinks to one format per purpose. Unchanged — what was already in the repository's history before the squash, and GitHub's unreferenced objects (accepted residual, step 2). New residual: an older export ZIP still yields to PBKDF2‑speed guessing of its password, as it always did.)

**Previously updated:** 2026-12-13 (**After the update, on the user's devices: the audit's last findings.** (1) **Registry records that do not authenticate are pruned**, once per repository key on each device, after a sync: records of `gtd25-devices.json` whose MAC does not verify under the current key (left by devices forgotten long ago or from before a key change). They were ignored everywhere already; kept, they were the last older-format ciphertext in the repository. Authentic records stay — entries and tombstones, even one whose sealed name does not open on this build. Deleting on a failed MAC is safe only with the current key, so the prune runs only when nothing about the key is in doubt: no key change pinned on this device or marked on the remote (between a change's commit point and its re-MAC of the registry, or if it was interrupted there, old-key records — tombstones of forgotten devices included — still have to be carried over), the stored password derives exactly the key in use, at least one record verifies, and this device's own entry (if present) verifies; a concurrent write makes it stop, not re-judge. Refused or failed, it retries at a later sync with back-off. A repository writer (PAT) cannot make a correctly-keyed device drop a genuine record; writing garbage only gets garbage removed. A device without Paranoid Mode whose (non-authentic) entry went republishes it at its next start; a Paranoid one at its next heartbeat (if enrolled), password prompt or from Settings. After the prune each device squashes the default branch's history once for this repository key (not at the monthly squash), so what the move and the prune replaced is no longer reachable from the branch; a squash that loses a race with another device's push is retried at the next sync (it used to count as done and wait a month). GitHub may still hold the unreferenced objects for a while (accepted residual, see step 2). Residual: while a key change stays unfinished, nothing is pruned. (2) The audit no longer counts the shared-file cache of a device without Paranoid Mode (plaintext there, as always) and labels counts from the history's first commit as such. **Impact on prior conclusions:** none weakened; Scenario 7 slightly improved (less stale metadata in the repository).)

**Previously updated:** 2026-12-13 (**Step 3 of the move to the "Right Answers": remote unlock speaks HPKE (RFC 9180), and a race that could leave backups under an old key is closed.** (1) **HPKE replaces the hand-made ECIES** for every device whose build speaks it (its registry entry says `hpke1`, inside the sealed, MAC'd body): suite DHKEM(P‑256, HKDF‑SHA256) / HKDF‑SHA256 / AES‑128‑GCM, byte‑exact against the RFC's test vectors, the suite named in every message. Invites (remote-unlock key to an approver) use **psk mode under a sync-keyring subkey**; unlock requests (written by the LOCKED device, which has no sync password) use **psk mode under a key derived from the remote-unlock key itself** (HKDF, bound to the protected device), kept in plaintext beside the device's identity key: it opens a request only together with an approver's ECDH private key, so for someone holding this disk it is no weaker than the ECIES it replaces, and without the disk a recording of the repository stays closed even to someone who later breaks P‑256 (harvest‑now‑decrypt‑later). Answers are v2 envelopes bound to nonce and request digest. Signed bytes name the format (`invite2|…`, `hpke:` keys), so neither can be swapped for the other. (2) **Automatic, non‑destructive move** on the protected (Paranoid) device after a sync, once the repository has its keyring and EVERY approver's build speaks HPKE: a NEW remote‑unlock key staged, handed out in HPKE, promoted; its own ECIES request/answer files deleted; the default branch squashed at its next sync. The old key — which ECIES messages in the repository's history carried — opens nothing from then on. Unlike the re‑issue after a re‑key, a failure turns nothing off (both keys open meanwhile; a retry hands out the same one; failures back off). Every hand‑out of the key (enable, add, remove, re‑issue, upgrade) runs under one cross‑tab lock, and the upgrade never finishes a key another hand‑out staged (an interrupted removal's target is still listed). After a sync‑password change the key is handed out again under the new keyring, so an approver that had not opened its invite yet is not stranded. A request is HPKE only when EVERY approver speaks it (an older approver's reader drops a request with any HPKE part); approvers on an older build keep getting ECIES until they update. (3) **Backups race fixed:** the post-sync tier backup ran with the key captured by that sync; a key change starting meanwhile (the automatic move starts right after a sync) could leave tiers encrypted under the OLD key but labelled with the new salt — unreadable and in the old format. A tier is now written only while the key it was handed is still the one in use and no key change runs in this tab. **Behaviour change:** an approver holding a stale remote‑unlock key can no longer even read an HPKE request (its psk derives from the key) — it says "cannot be answered here" instead of approving with a key that opens nothing. **Impact on prior conclusions:** Scenario 8 IMPROVES (standard construction, binding of encapsulated and recipient keys, application info, and a pre‑shared secret against a future P‑256 break); identity keys stay P‑256 ECDH/ECDSA (WebCrypto has no ML‑KEM/ML‑DSA yet; rotating them to new P‑256 keys would add risk and no security — deferred, user decision 2026‑12‑12); Filippo's KEM (MLKEM768‑X25519) is a new suite string when WebCrypto supports it. Unchanged: wipe commands (signed, not encrypted), QR enrolment (already hybrid with a 256‑bit QR secret).)

**Previously updated:** 2026-12-12 (**Step 2 of the move to the "Right Answers": everything is now WRITTEN in the v2 formats, and the repository and each Paranoid device move themselves. SYNC_VERSION 13.** (1) **Sync KDF: Argon2id.** New sync salts are `$g2a$m=65536,t=3,p=1$…`: one Argon2id derivation (in a worker), then HKDF‑SHA256 subkeys for content, the registry MAC, the registry seal and the shared‑file stream key. The second PBKDF2 for the registry and the hand‑rolled one‑block HKDF are gone for such repositories. (2) **Automatic repository move.** The first device of this build WITHOUT Paranoid Mode that is in the foreground, online, and stores the sync password — checked to be the one in use — re-encrypts the whole repository under a v2 salt with the SAME password — the existing sync‑password rotation (snapshot, changelog, every Shared Folder file as one root commit of the blob branch, the three backup tiers, the registry re‑MACed and re‑sealed, the default branch squashed, legacy copies deleted), resumable: the device that started it finishes it at its next chance (also after its commit point), another device waits while a fresh mark is up (joins only an abandoned one), failures back off (15 min doubling, to a day, across restarts), and while a mark is up no device compacts away changelog entries it cannot open (another device's, still under the old key). A Paranoid device never starts it by itself — it would hold its vault open (no lock) for minutes — only from Settings → Diagnostics → Update repository. A dialog asks to keep the window open. Other devices follow with the password they already store (the salt names its derivation; their password opens the new verifier): no prompt. A device still on an older build meets SYNC_VERSION 13, stops, writes nothing and keeps its pending changes until it updates (tested against the bae7227 build itself). (3) **v2 everywhere it writes:** every ciphertext under the keyring keys, the DEK, the passphrase/PRF/remote‑unlock KEKs, an export key — envelope with purpose + binding as additional data (records type:id, wraps their slot, files their id, backups their id, verifiers their scope: a vault check value no longer opens as a sync one). Shared files: C2SP chunked encryption (Cobblestone‑128, Wycheproof‑tested) — 16 KiB chunks, truncation and reordering detected, and key commitment (no other key opens a file). Padmé padding kept. Exports: Argon2id keyring salt. (4) **Paranoid devices re‑seal at the next unlock** (same DEK, every row, pending change, conflict, backup, cached file and the vault row's own ciphertext; compare‑and‑swap per row, resumable, inside the unlock before the app shows; dialog). NOT a re‑key: slot 2, enrolled security keys and the remote‑unlock key keep opening. Wraps move to v2 when their KEK is used (slot 1 at a passphrase unlock, a security key's at its use, the remote‑unlock wrap at a remote unlock). Before that first v2 write, the device tells every other tab to lock and reload (a message older builds already obey): a tab still on the old build would read a rewritten check value or wrap as a wrong passphrase and count it toward the wipe. **Impact on prior conclusions:** Scenario 7/backend brute force IMPROVES ~10× for a moved repository (the brute‑force table now has both columns); new ciphertext gains purpose binding (cross‑use and cross‑record swaps fail), files gain key commitment and truncation resistance. Weakened/residual: (a) the password does not change, so ciphertext anyone harvested before the move still falls to that password at PBKDF2 cost — forward secrecy here means only that no ciphertext in an older format remains in what the app controls; GitHub may keep unreachable objects of the squashed history for a while (accepted, user decision), as may browser storage on disk; (b) **slot 2 keeps the format it had**: a normal unlock never rewrites it, and the duress re‑init writes its fresh garbage in the same format (and shape) as the slot 2 it replaces, so the format says nothing about whether the secondary passphrase was used; only setting or clearing it in Settings writes the current format. The first unlock after the update shows the same "Updating the encryption" dialog, for the same count, whichever passphrase is used. The audit never reports slot 2, and its legacy reader stays even when the other legacy readers are removed; (c) a tab of an older build that ignores the reload message (sent right after the check value opens, before any write) could still miscount a correct passphrase (very unlikely: it would have had to miss the service‑worker switch too); (d) a device still on an older build may upload a shared file whose item cannot sync until it updates (as with any version bump), and a device that never stored the sync password is asked for it once after the move, as after any password change. Unchanged: what is encrypted vs plaintext, the remote‑unlock ECIES/ECDSA (next step).)

**Previously updated:** 2026-12-12 (**Crypto agility, step 1 of the move to Filippo Valsorda's "Cryptographic Right Answers" (Oct 2026): readers first, nothing written differently yet.** (1) A versioned ciphertext envelope (`src/crypto/envelope.ts`): `"GTD" ‖ suite ‖ nonce ‖ AES-256-GCM` (text form `g.` + base64, unambiguous against legacy base64), additional data = header ‖ purpose ‖ binding from a closed list (record type:id, slot, blob id, verifier scope…), with no unbound variant. This build READS it everywhere and still WRITES the legacy formats (`WRITE_V2` off), so a device on this build can follow a repository that a later build moves to v2. (2) Self-describing sync salts (`src/crypto/keys.ts`): `$g2a$m=…,t=…,p=…$<salt>` names an Argon2id master (64 MiB, t=3, p=1) from which HKDF-SHA256 derives the content, registry-MAC and registry-seal keys; a bare base64 salt keeps meaning PBKDF2-600k. Parameters outside the build's bounds are refused (floor 64 MiB/t=2; ceiling 128 MiB/t=4/p=1): a repository writer cannot make a device derive a cheap key, and can at most about double the cost of one derivation (a stuck worker is terminated after 60 s, never left running beside the fallback). Not yet minted. (3) Argon2id (the vault's today) runs in a dedicated worker, same hash-wasm code, main-thread fallback: no change to what is derived. (4) Settings → Diagnostics → Encryption audit: read-only counts, per kind, of ciphertext in the v2 vs legacy formats on this device (raw IndexedDB, nothing decrypted) and in the repository (tip of every branch plus each branch's first commit). Slot 2 is never reported, so the audit says nothing about a secondary passphrase. **Impact on prior conclusions:** none yet — what is encrypted, with which keys, and what is written are unchanged; the attack surface grows only by a parser for the new envelope, which authenticates before use. Later steps of this migration will update the crypto inventory below.)

**Previously updated:** 2026-11-27 (**Reliability review: enrolment, backups and restore, device changes, stuck states.** Security-relevant parts: (1) **A remote wipe command is dated against its approver's enrolment.** Each entry of a protected device's approver list now carries `addedAt` (inside the list, so under its existing DEK seal: a disk writer cannot move it without remote unlock being turned off at the next unlock), and a wipe command signed more than 10 minutes before that approver was (re)added is ignored. Before, turning remote unlock off and on again (or removing and re-adding an approver) kept the device id, and a wipe sent in between — the Settings advice for an "inactive" device is to wipe, then forget it — fired on the device in use the moment it was enrolled again; a PAT holder who kept an old signed command could replay it after any re-enrolment. Lists enrolled before this build have no `addedAt` and behave as before until the next enrolment. (2) **`syncMeta.encryptedSalt`** (plaintext, next to the already-plaintext `encryptedRepo`): the salt the repository last opened with. The salt is public (it sits in the remote snapshot), but it now also survives on the device, linking a seized device to that repository's ciphertext slightly more directly than the repo name already did; the secondary-passphrase re-init clears `syncMeta` as before, so it leaves nothing behind there. Reason: a remote that lost its snapshot made Force Push / import / restore mint a fresh salt, leaving every Shared Folder file and remote backup under a key nothing derived any more. (3) **An abandoned password-change mark is settled by any device** (older than 1 h): removed when its change committed (the device's verified key opens the mark's verifier under the current salt), else pinned on that device so Settings offers to finish or forget it. A PAT-only writer can plant a mark (it already could; that blocks Shared Folder uploads and remote backups, as before) but cannot make a device delete a real one early: removal needs the mark's verifier to open under the device's verified key. (4) **Approver hand-outs:** a staged remote-unlock key is no longer discarded when a hand-out seemed to fail (a write whose reply was lost had already reached the approver); a staged key nobody holds opens the vault only for whoever holds it — nobody — so nothing is weakened. (5) Whole-snapshot uploads (first upload, Force Push) never carry a Paranoid device's unreadable-row placeholders; Force Push keeps the remote copy of those rows. (6) Pointing a syncing device at another repository now resets its per-repository sync state and asks before replacing local content, like a first link. (7) The daily and weekly remote backup tiers are not rewritten for 7 days after a reset (wipe, import, restore), so they keep the state before it; the wipe dialog now says so instead of promising a "pre-wipe safety backup" no screen could restore. **Impact on prior conclusions:** Scenario 8 improves (stale/replayed wipe commands no longer wipe a re-enrolled device); Scenario 7's recovery story improves (a lost snapshot no longer orphans files and backups); Scenario 2 is very slightly weakened by (2) as described. Unchanged: crypto, the wire format, SYNC_VERSION, what is encrypted.)

**Previously updated:** 2026-11-27 (**The device registry no longer shows device names or which devices are in Paranoid Mode.** `gtd25-devices.json` carried each device's chosen name and its `paranoid` flag in the clear, so anyone who could read the backend (Scenario 7) learned what the user calls each device and which ones hold a Paranoid vault — the ones worth seizing or coercing. Both now travel **sealed**: AES-256-GCM under a key derived from the registry MAC key (HKDF-Expand style, `HMAC(K_reg, "gtd25-registry-seal-v1" ‖ 0x01)`; K_reg is the existing PBKDF2-600k derivation of the sync password, so the protection is exactly the sync password's, like the rest of the content), bound to the entry's `deviceId` (AAD) and padded to 128-byte blocks so the length gives nothing away. On the wire `name` holds the sealed blob and `paranoid` is always `false`; the MAC still covers the wire values with the same formula, so builds from before this change keep verifying every entry (until they update they show the sealed blob as the name and may offer a Paranoid device as an approver; that device ignores the invite). Approver invitations no longer carry `fromName` (nothing read it; the name always came from the registry). A sync-password change re-seals every entry under the new key. **Migration:** after its first successful sync with this build, each device seals the entries still in the clear and squashes the default branch once, so the history holding the old names stops being reachable; physical deletion is GitHub's garbage collection, whenever it runs. **Impact on prior conclusions:** Scenario 7 improves: a backend reader (PAT, or a public repo) no longer reads device names or the Paranoid flag. **Not hidden (residuals):** the number of devices, their ids, identity public keys and each entry's `updatedAt`; the mailbox file names (`gtd25-approver-<id>`, `gtd25-unlock-req-<id>`, `gtd25-cmd-<id>`, `gtd25-wipe-status-<id>`) and the daily heartbeat of a protected device still show which devices take part in remote unlock and in which role (approvers are never Paranoid, protected devices always are), so for those devices the role can still be inferred; only the explicit label is gone. Copies already taken (a clone, a proxy log) and unreachable git objects that GitHub has not collected yet still hold the old names. An older build that renames or enrols a device before updating writes its entry in the clear again; its own squash once it updates removes it from reachable history, and the monthly squash catches anything else. Unchanged: the MAC (a PAT-only writer still cannot forge an entry or read a sealed one, and can still roll back a whole entry, as before), the remote-unlock protocol, what is stored on the device, and SYNC_VERSION.)

**Previously updated:** 2026-11-24 (**Focus Mode: choose which lists it picks from — one new plaintext field.** The Focus view's "Lists" panel ticks or unticks each task list; an unticked list carries `taskList.excludedFromFocus: true` (absent = included), synced with a field timestamp like `archivedAt` and, like it, **plaintext metadata, NOT in `SENSITIVE_FIELDS.taskList`**: a boolean on an opaque list id, with the list's name still encrypted. It is read as `=== true` only, so a malformed remote value just leaves the list included. No SYNC_VERSION bump: nothing encrypted could be written back in the clear by an older build, which would merely keep picking from the list until updated. **Impact on prior conclusions:** the plaintext set grows by one boolean per list; anyone who can read the repository learns which (unnamed) lists the user keeps out of Focus — usage metadata of the same class as `archivedAt`. Nothing else changes.)

**Previously updated:** 2026-11-24 (**Focus Mode: Refill once the day's set is cleared.** The "Focus complete" screen gains a Refill button that picks a fresh set the same day. The tasks already finished keep their `task.focusedAt` but with the value 0 (`FOCUS_RELEASED`): still counted as cleared today, no longer holding a slot. No new field, nothing moves between encrypted and plaintext, no change to crypto, sync format, SYNC_VERSION or what runs while locked (the button exists only in the unlocked UI). **Impact on prior conclusions:** `focusedAt` is the plaintext metadata described on 2026-06-10, and it now says a little more: anyone who can read the repository can tell which completed tasks were released by a Refill, i.e. that the user cleared a set and asked for more that day. That is usage-pattern metadata of the same class as `workedAt`/`completedAt`, not content. Nothing else changes.)

**Previously updated:** 2026-11-16 (**QR enrolment: the scanner reads the code reliably, through the platform's barcode detector where there is one.** The in-app scanner asks for the back camera at 1080p (Chrome opened 640×480, too coarse to read the code once filmed off a screen) and decodes with the browser's own `BarcodeDetector` where it exists (Chrome on Android — Google Play services' on-device barcode scanner —, macOS, ChromeOS), else jsQR in the page; the QR uses error-correction level L (fewer, larger modules). The QR stays plain text, read only by the app's scanner — not a URL — so it never reaches browser or camera-app history (the user's choice, over a URL the phone's camera app could open). **Impact on prior conclusions:** Scenario 9's "camera frames are decoded in the page" now holds only where there is no platform detector; elsewhere the frames — which show the PAT and the one-time secret — pass through that browser/OS component (TCB, §4), designed to run on the device; the app stores and sends none of it. Nothing else changes.)

**Previously updated:** 2026-11-16 (**Enrol a new device with a QR code — non-Paranoid devices only, on both sides.** A device that syncs shows a QR (Settings → GitHub Sync → Add a device) carrying the repository, the **PAT**, a one-time P-256 public key and a one-time 256-bit secret — **never the sync password**. The new device (Join with a QR code) reads it with the camera inside the page, opens a temporary branch `gtd25-enroll-<id>` — one orphan commit holding only its own one-time public key — and both screens show a 6-digit code derived from HKDF(ECDH ‖ QR secret); only when the user confirms the codes match does the old device write the sync password there, AES-GCM-encrypted under that key. The new device opens it, deletes the branch and joins **all or nothing**: it first checks that the repository holds data this version reads and that the password opens it, then stores the credentials (plaintext localSettings, as on any non-Paranoid device) with a fresh sync state and force-pulls under the sync lock; a pull that does not complete puts the previous settings back. Its own data is replaced (a safety copy is kept), never uploaded — a repository without data is refused, because the next sync would otherwise have uploaded this device's data into it. The old device refuses to show a code for a token that reaches beyond the sync repository, and sweeps exchange branches earlier attempts left behind. **Impact on prior conclusions:** nothing changes in what is encrypted, in the synced data's wire format or in SYNC_VERSION. New exposure, see **Scenario 9**: the QR is a **bearer credential for the PAT** (on screen ≤ 5 min, hidden as soon as the new device answers; the token itself stays valid until replaced) — whoever photographs it gets Scenario 7 (ciphertext read/write), not the content; the password still needs a code that matches on the user's own new device. Nothing of the exchange lands on the default branch; the deleted branch's commits stay on GitHub until its own garbage collection (no API forces it, and a token holder can find them through the events API meanwhile), but opening them needs both the QR secret, which is never written anywhere, and an ephemeral private key that never left page memory — a later break of P-256 alone does not open them. A QR from someone else's device makes this device join *their* repository (Scenario 9e).)

**Previously updated:** 2026-10-28 (**Shared Folder: everything is deleted 30 days after it was added; a Paranoid Mode device's items after 12 h instead of 24 h.** (1) Every item (file, snippet or link) is now deleted by the first unlocked device that holds it past `createdAt` + 30 days — the same ordinary Delete the Paranoid expiry already used (tombstone, change entry, cached bytes dropped, compaction so the bytes leave the `gtd25-blobs` tip at that device's next sync). Over its last 10 days the card fades into the page. The items already in the folder when the rule arrived are not deleted before 2026-11-07 (a fixed date in the code, so every device agrees). The rule is derived from the plaintext `createdAt`: **no new field, nothing new in the clear, no SYNC_VERSION bump** — an older build simply never deletes on its own and receives the tombstone. (2) `PARANOID_SHARED_ITEM_TTL_MS` goes 24 h → 12 h for items created from now on; items already created keep the 24 h `expiresAt` they carry. (3) The folder lists items newest first and each card shows when it was added (from the same plaintext `createdAt` — nothing a backend reader didn't already see). **Impact on prior conclusions:** improves Scenarios 2 (device disk image) and 7 (backend reader): nothing in the Shared Folder stays on the devices or at the blob-branch tip much past 30 days (12 h for Paranoid-device uploads), where before non-Paranoid items stayed until deleted by hand. The same residuals as the Paranoid expiry apply (no backend timer, device clocks decide, backups/history/tombstones keep encrypted metadata a while — see the Shared Folder section). One new honest residual: the 30 days key off `createdAt`, plaintext metadata a backend writer can tamper with inside the existing timestamp window — it could make an item go early (it could already tombstone or delete it) or postpone its deletion; it gains no read access either way.)

**Previously updated:** 2026-10-18 (**Shared Folder text snippets readable without a download.** A snippet opens in a preview (text shown inline as a text node — never markup — with Copy and Download) and copies straight from its card; both copies go through the clipboard-hygiene wrapper, so Paranoid's auto-clear applies. Reading a snippet used to require downloading it into a file on disk; now it is held in the preview's memory while open and dropped on close (the view unmounts on lock). No `blob:` URL is made for the preview. **Impact on prior conclusions:** Scenario 3 (memory dump while unlocked) gains one more short-lived retainer of plaintext, an open snippet's text, dropped on close and on lock. Scenario 2 (disk image) slightly improves: a snippet no longer has to land in the Downloads folder to be read. Nothing at rest, on the wire, or in the encrypted/plaintext split changes.)

**Previously updated:** 2026-10-18 (**Mindmap search.** The browser's search spans every folder by folder/map name and, with its "Node text" toggle on, the label of every node in every map; inside a map a find bar highlights the matching nodes and opens the collapsed branches hiding them for as long as the search lasts. What is searched for is content, so both queries live **in the app's memory only** (`mindmap-ui` store, never in `gtd25-mindmap-ui`) and are **forgotten on every lock** with the other searches (`forget-on-lock`); the only new thing on disk is the toggle itself, one boolean. Node search reads the same decrypted rows the browser's node counts already read; a result's matching-node excerpts and folder path render inside `data-redact`. A per-row cache of each label's plain text (a `WeakMap` keyed by the decrypted row) holds nothing the row doesn't and goes with it. The search's temporary branch opening never touches the stored collapse state. **Impact on prior conclusions:** Scenario 3 (memory dump while unlocked) gains one more short-lived retainer of plaintext, the search text, inside what an unlocked session already holds and dropped on lock. Nothing at rest, on the wire, or in the encrypted/plaintext split changes.)

**Previously updated:** 2026-10-16 (**Sync robustness review: an interrupted first sync, a reset that lands during a sync, and a changelog the app cannot read.** (1) **A changelog without its snapshot is refused in a repository that was encrypted** — known so on this device (`encryptedRepo`), or any entry carrying ciphertext: `corrupt-remote`, nothing written; Force Push recreates the snapshot from the device's data. It used to be taken for a first encryption: a new salt was minted, the entries' ciphertext was re-encrypted as empty records and compacted into a new snapshot, and those empty records replaced the real ones on every device. Reachable without an attacker: an older build's first sync from a device with no data left only an empty changelog, the first edits were then pushed as entries under a salt that lived only in that page, and if the compaction meant to upload the snapshot never ran (app closed, network cut), the next start destroyed them. Now that empty changelog counts as "nothing on the remote" (the device's data goes up as a snapshot), first-time encryption never re-encrypts an entry that carries ciphertext, the salt a page already used is reused rather than re-minted, compaction never builds a snapshot from nothing out of encrypted entries, and rows or entries missing a required field (a title-less task) are skipped when a snapshot is reconciled or a changelog folded. (2) **Wipe / import / restore are adopted by identity.** Every successful sync and pull records the `wipedAt` of the snapshot it read (0 for none); any other value is adopted. Comparing it with this device's last pull time missed, for good, a reset that landed while a sync was under way on another device or within a clock skew — that device kept its pre-reset data and its later writes brought wiped items back everywhere. (3) **A reset's changelog is bytes no changelog held before** (`[]` plus the reset's time written as whitespace): GitHub's sha is the content's, so a reset to `[]` got back the sha every compaction leaves, and a device holding it could append pre-reset entries over the reset. (4) **New plaintext snapshot field `compactedEntryIds`**: the ids (≤ 1000, newest) of the change entries compaction folded in, so a device whose push landed without its knowing (keepalive flush, lost reply) recognises it as delivered instead of pushing the old change again (false conflict cards, deleted discussion notes brought back). (5) An unreadable changelog (not JSON, or not a list) is never written over; a force push clears only what it read before replacing the snapshot (entries pushed meanwhile are kept); a first upload whose reply was lost is finished, not pulled over. **Impact on prior conclusions:** Scenario 7's "a writer cannot strip the salt to have content re-encrypted as empty" did not hold — deleting the whole snapshot reached the same result; it holds now. Adoption by identity gives a writer nothing new (it could already force an adoption by setting `wipedAt` to the current time; replaying an old snapshot is the rollback Scenario 7 lists). `compactedEntryIds` leaks entry ids (already plaintext in the changelog and its history) and how many entries each compaction folded (activity volume, already visible in the history); a writer listing ids can make a device drop pending entries whose ids it knows — only ids already pushed, i.e. no more than deleting pushed entries, which it can already do. Unchanged: keys, the encrypted/plaintext split of records, the lock flows.)

**Previously updated:** 2026-10-15 (**Paranoid Mode: every capture asks before it goes into the Inbox.** A capture — bookmarklet (app or tab), captured link, or the launch that opened the window — is held in memory and shown in an "Add to Inbox?" dialog (title and link, inside `data-redact`, with "keep it only if you just captured it"); only *Add to Inbox* files it. *Discard*, Esc, ✕ and the backdrop drop it. Nothing in the dialog takes focus, so a stray Enter while the window jumps forward files nothing. Several wait in order ("1 of N"); unanswered ones stay held across a lock: the secondary-passphrase re-init replaces them with placeholder pages and still asks, and the locked auto-update waits for them. A capture confirmed whose write then met a lock is filed by the next unlock without asking again. Paranoid Mode off: unchanged (filed at once). **Impact on prior conclusions:** restores the check the previous entry gave up — with an unlocked window open, a page can no longer file an Inbox task on its own; it takes the user's *Add*. Residual: a user who confirms a lure (the dialog shows its title and URL). Unchanged: nothing is persisted before *Add*; the wire, the encrypted/plaintext split and the lock flow.)

**Previously updated:** 2026-10-15 (**The capture bookmarklet reaches the app window already open; existing installs re-register `web+gtd:` without reinstalling.** (1) The manifest now declares `launch_handler: { client_mode: 'focus-existing' }` (desktop only; Chrome ignores it for share_target launches, so the Android share POST is untouched). A launch of the installed app — a `web+gtd:` capture, a captured in-scope link, the app icon — brings forward the window already open instead of opening a new one, and the launch URL reaches it through `window.launchQueue` (`listenForLaunches`, `src/hooks/use-url-capture.ts`): same origin check, same sanitiser, same http(s)-only link rule as every other capture; nothing touches the address bar. If that window is unlocked the capture is filed at once — after `lockIfIdleExpired()`, so a window whose idle time ran out locks first — otherwise it is kept in memory and filed at the unlock, as a capture that opened a new locked window always was. The launch that opened a window is queued too and is skipped once (already taken from the address bar). (2) The protocol handler URL became `/?protocol=%s&v=2`: Chrome re-registers a scheme with the OS only when the manifest's handlers differ from its record, so an install whose OS registration was missing (Win11) gets it back the next time the app loads. Old registrations' URLs keep working. **Impact on prior conclusions (Share target / capture, "Surfacing"):** weakens for Paranoid Mode — before, a `web+gtd:` launch opened a NEW window at the lock screen and the capture waited for an unlock; now, with an unlocked window open, a link clicked on any page brings that **unlocked** window to the front and files an attacker-chosen Inbox task **without an unlock**. That is not limited to `web+gtd:` links behind the browser's protocol prompt: Chrome (139+, desktop) captures a plain https link to the app into the app window with no prompt at all, and `launch_handler` routes that into the open window the same way — so any page whose link you click can do it (a launch carries no initiating site the app could check). Nothing is read back by the launching page (a launch carries data in, never out), the task is inert text plus an http(s) link — the residual is an unsolicited, possibly phishing-flavoured Inbox entry — and the unlocked window was already open behind. **Held captures:** a locked window keeps up to 20 in memory (each takes a click on a link); the locked auto-update waits while any are held (a reload would lose them); a write that meets a lock is held again rather than lost; filing is one at a time. **Scenario 3b:** the secondary-passphrase re-init replaces held captures with as many placeholder pages (they used to be one at most, and would now have filed real titles and URLs into the placeholder Inbox — found in review before release). "What runs while locked" gains the launch-queue consumer (parse + in-memory hold, no key, no write). History: a launch into an open window does not navigate it, so it leaves no `/?protocol=` history entry. Residual: Chromium before M146 re-delivered a window's opening launch on every reload (WICG web-app-launch #92), which would re-file that capture after a reload — wipes included; current Chrome does not. Unchanged: the encrypted/plaintext split, the wire format, the lock/unlock flow.)

**Previously updated:** 2026-10-09 (**A locked Paranoid device installs a waiting update on its own.** (1) With the vault locked, a new build that is waiting is applied without a click — found while locked, or queued with "Update when locked" — at a safe moment only: no unlock under way (`isUnlocking()`, new: the vault reads "locked" until an unlock has finished all its work), no trusted-device request that can still be approved, nobody using the lock screen (text in the passphrase field, the wipe confirmation open, or a touch/key in the last 10 s), the ambient sound not playing, and **no other tab with its vault open** — the reload hits every tab, so each open tab now holds a shared Web Lock (`gtd25-unlocked`, presence only: it carries nothing and opens nothing) and a browser without Web Locks never updates unasked. Only a build that is really waiting: required by sync with none published yet, it no longer reloads into the same build. After an update that did not take, none unasked for an hour. Otherwise the amber banner and its *Update now* remain, as the fallback. (2) The green "updated; vault locked" notice now counts down only once the app is in view and in focus (or touched): an update applied while you were away waits for you. **Impact on prior conclusions:** Scenario 4 weakens — "don't update the app on a network that inspects TLS" is no longer in your hands while the vault is locked (the check installs the build and it now runs in that same session, lock screen included); the trusted-code-base note that the prompt was never a control against a malicious build stands, and is why this is a small step; "What runs while locked" gains an autonomous activation + reload; knowing which build you run now rests on the notice and the version indicator. Residual: a passphrase being typed in the instant between the start of the update and its reload is lost (retyped; nothing leaks). Unchanged: the failed-attempt counter lives in the vault row and survives a reload; there is no timed lockout a reload could skip; an interrupted trusted-device request runs out harmlessly.)

**Previously updated:** 2026-10-09 (**Follow-ups: "Stalest first" and topic health.** (1) A follow-up list's header gains a "Stalest first" chip — the topics left longest without a Discussed or a note come first — remembered on this device for every follow-up list as one localStorage boolean (`gtd25-follow-up-stalest`: no list ids, no content, never synced, swept by the panic wipe). (2) **Unsnooze now keeps `pingedAt`** and clears only the snooze, so the time of the last Discussed survives an early wake (it counts as handled); `pingedAt` was already plaintext metadata, so a backend reader keeps one more timestamp it used to lose — no content. (3) Insights lists the topics going stale (awake, idle for over twice their cadence), the oldest open, and the median time to resolve; the open log says how long a topic has been open and how often it gets a note — all computed from rows already decrypted, titles inside `data-redact`. **Impact on prior conclusions:** none of the encrypted/plaintext split, the wire or the lock flow changes; the plaintext follow-up metadata note gains the Unsnooze detail.)

**Previously updated:** 2026-10-08 (**Remote unlock reliability review: requests that failed without a word now say why.** (1) The approval prompt is a top-layer modal `<dialog>`: as a plain overlay it was hidden under an open Settings dialog. (2) A request a trusted device cannot answer (wrong signature for the sender's key, dated ahead, no key for this device, made for an older key of it) shows a line saying why, no Approve; a malformed request file no longer stops the look for requests; one failing housekeeping step or unreadable device no longer skips the rest. (3) A network failure while approving keeps the prompt; request/approval/invitation writes retry on a stale sha; Cancel request deletes the request; an approval with a key that no longer opens the vault is said on the locked device. (4) A non-Paranoid approver keeps the derived registry MAC key in memory instead of re-deriving PBKDF2 every 12 s; Paranoid devices never keep it. **Impact on prior conclusions (Scenario 8):** none weakened. Forged or replayed requests are still never approvable; the new lines are information only (and make a forged or far-future request — a stolen device key — visible instead of silently ignored). The in-memory MAC key on a non-Paranoid approver adds nothing an attacker on that device lacks (the sync password is on its disk in the clear). Nothing changes in what is stored, the wire format, or what runs while locked.)

**Previously updated:** 2026-10-08 (**Remote unlock: a declined device's requests are held back, not dropped; expiry on the wall clock; updates wait for unlock requests.** A Deny on a request that had already run out (its prompt still on screen: the auto-close is a timer, which stands still while the device sleeps) paused that device's requests for 10 minutes, and the next, real request was dropped with nothing said on either side. Now: a Deny or Approve on an expired request only closes it (no denial, no pause; nothing sent); a request from a paused device shows as a line with *Show request* / *Ignore* instead of being dropped (Show lifts that pause, in memory only); and on a trusted device the update prompt waits while the app looks for requests and while one is on screen (at most 20 s for the look). The request prompt also sits above the update prompt. **Impact on prior conclusions (Scenario 8):** the wear-down defence holds — a paused device still cannot raise the overlay by itself, it takes a tap on the trusted device; the Settings warning after a denial is unchanged. Availability improves (a legitimate request is no longer lost silently). No change to keys, wire format, what is stored or what runs while locked. See Scenario 8, forged-request resistance.)

**Previously updated:** 2026-10-08 (**Shared Folder: what a Paranoid Mode device adds is deleted after 24 h — one new encrypted field, and SYNC_VERSION 12.** Every item (file, snippet or link) created on a device with Paranoid Mode on carries `sharedItem.expiresAt` = creation + 24 h, with no override, and its card shows a countdown. The first unlocked device — any device, Paranoid or not — that holds it past that time deletes it like a manual Delete (tombstone, cached bytes dropped, compaction so the bytes leave the blob branch at its next sync). `expiresAt` joins `SENSITIVE_FIELDS.sharedItem`: `createdAt` is plaintext, so in the clear it would mark which device runs Paranoid Mode. **Why the version bump:** an older build would keep the unknown field and write it back in the clear, and would never delete the item; SYNC_VERSION goes 11 → 12 and a device on an older build says "update required" until it updates (the migration rewrites nothing). **Impact on prior conclusions:** improves Scenarios 2 and 7 for Paranoid-device uploads — their content stops being on the devices and at the blob branch's tip a day after upload — **but only once some device is unlocked after the 24 h** (nothing runs on the backend), judged by device clocks, and with the same leftovers as any Delete (encrypted tombstone and backup/history copies, unreferenced git objects until GitHub's GC). Nothing weakened: the encrypted set grows by one field, the plaintext set is unchanged; the secondary-passphrase re-init keeps the expiry. See Shared Folder.)

**Previously updated:** 2026-10-08 (**Follow-ups: unsent notes kept in memory, and search inside the discussion log.** (1) A note typed in a follow-up's "What was discussed?" box and not logged yet is kept as a draft in the app's memory (`noteDrafts`, by task id) so closing the card or leaving the list no longer loses it. It is decrypted content held outside the cards: **memory only, never written to disk, and forgotten on every lock** with the search text and the list filter (`forget-on-lock`). The closed card shows an "Unsent note" chip, never the text. (2) Global search and the list filter also match the notes of the discussion log, and a result shows an excerpt of the matching note — inside the result's `data-redact`, so redact mode hides it — read from the same decrypted rows the list already shows; nothing new is stored. (3) A follow-up list's view (Show snoozed, Resolved open, its order) is kept per list for the session, in memory only on purpose: on disk, the ids of lists that no longer exist would outlive them. **Impact on prior conclusions:** Scenario 3 (memory dump while unlocked) gains one more retainer of plaintext, the drafts, already inside what an unlocked session holds and dropped on lock like the search box; nothing at rest, on the wire or in the encrypted/plaintext split changes.)

**Previously updated:** 2026-10-08 (**"Not duplicates" on merge suggestions — one new encrypted field, and SYNC_VERSION 11.** The duplicate banner's × only hid a suggestion until the list was reopened, so the same pairs came back again and again; it is replaced by "Not duplicates", which keeps the group's tasks apart for good, on every device: `taskList.notDuplicates`, pairs of task ids (`idA|idB`), at most 1000 per list. The ids are opaque, but the pairs say which tasks look alike — an inference about titles — so the field joins `SENSITIVE_FIELDS.taskList` like `savedSearches`: encrypted on the wire, inside changelog entries and at rest under Paranoid Mode. It merges as a whole (field-level LWW): two devices marking different pairs between syncs keep only the later one, so a pair may be suggested once more — availability, not confidentiality. **Why the version bump:** as in v8, an older build would keep the unknown field and write it back in the clear, so SYNC_VERSION goes 10 → 11 and a device on an older build says "update required" until it updates (the migration rewrites nothing). The field is untrusted on read (anything but two different `[\w-]{1,64}` ids is dropped, pairs normalized and deduplicated, the newest 1000 kept) and is never rendered. The secondary-passphrase re-init drops it (`PLACEHOLDER_DROP`): kept, it would say which real tasks looked alike. **Impact on prior conclusions:** none weakened — the encrypted set grows by one field, the plaintext set is unchanged; as with v8, a device left on an older build stops syncing until it is updated.) Previous: 2026-10-06 (**Reliability review 2, batch 6.** (1) **Remote wipe with a rejected token is no longer silent.** The lock-screen watcher swallowed every error: with an expired or revoked token the device was out of reach of a remote wipe while Settings said "Enabled". A refused poll now sets `localSettings.remoteWipeTokenRejectedAt` (plaintext, like the mailbox token whose presence already shows enrolment), and the owner is told once unlocked (toast + Settings → Security) — **deliberately never on the lock screen**, which would tell whoever holds the device that it cannot be wiped. Cleared by the next poll that works. (2) A tab applying an update refuses new critical sections (no "Leave site?" that could cancel the reload and keep the update's lock for good); the lock is let go after a minute if the page is somehow still there. (3) The running Pomodoro's end time is kept in localStorage (`gtd25-pomodoro-end`; a time, not content). No change to what is encrypted.) Previous: 2026-10-06 (**Reliability review 2, batch 5 — cost that grows with the data.** (1) **Decrypted rows are remembered while unlocked**: a ciphertext opens to the same text every time, so each is decrypted once per key (keyed by the key object, type, id and the ciphertext; bounded) and the rows are rebuilt from storage on every read. The cache goes with the keys on every lock (`clearEncryptionKey`) — no more plaintext in memory than an unlocked session already shows, for no longer. (2) Devices without Paranoid Mode keep a SHA-256 of what they last wrote to each remote backup tier (`gtd25-backup-<tier>-fp`, localStorage) to skip rewriting unchanged data — never on a Paranoid device (removed at enable, and by the secondary-passphrase re-init). (3) Every device now asks the remote "changed?" with conditional GETs before an idle sync (only Paranoid ones did): fewer full downloads, same requests otherwise. No change to what is encrypted.) Previous: 2026-10-06 (**Reliability review 2, batch 4 — start-up and recovery.** (1) **Safety copies moved from `localStorage` to IndexedDB** (table `localBackups`, same database: deleted by the panic wipe with everything else, cleared by the re-init and the re-key; on a Paranoid device encrypted under the at-rest key as before). Older copies move over at startup. They never carry the vault's placeholders for unreadable rows, nor `_base`/`_pushed`. (2) **Exports and imports leave out rows this device cannot read** — a restored placeholder replaced the intact copies everywhere; automatic writers (Focus, recurring resets, startup repairs) no longer write a placeholder back over its ciphertext. (3) **Panic wipe:** a deletion first blocked by another window, then completed, now clears its retry marker — left armed, the next start wiped again, taking everything created since. The marker still goes only once every wipe step has run. (4) **Paranoid enable** stops (vault row undone, nothing encrypted yet) when its flag cannot be stored, instead of failing half-way. (5) Force update unregisters the worker and drops its cached build (refused offline). No change to what is encrypted.) Previous: 2026-10-06 (**Reliability review 2, batch 3 — sync fixes.** (1) A sync-password change that fails before its commit point removes its remote mark and pin (see *Changing the sync password*); a skipped remote backup is now logged. (2) A wipe that never reached the remote no longer leaves the purge of every Shared Folder file armed (it would have dropped another device's fresh uploads). (3) Import and backup restore stop — nothing changed — when the remote's Shared Folder cannot be read, instead of dropping it everywhere. (4) A device back after longer than the 30-day tombstone window moves the rows the remote no longer lists (nothing pending, unchanged since its last pull) to its own Trash, sending nothing — the remote is the source of truth; restoring one from the Trash brings it back everywhere. No change to what is encrypted or where it is stored.) Previous: 2026-10-05 (**Reliability review — final pass over batches A–D.** Four reviewers re-read everything; what they found, fixed here: (1) **The secondary passphrase's re-init wrote a sentence into `_base` on every decoy row** — a map of numbers in a never-synced vault; decoy rows now carry no sync bookkeeping, and a test holds every sensitive field to an explicit replace/keep/drop. (2) **Counting unreadable rows before a disable opened the module-wide migration bypass** in a live session: a sync merging in this tab meanwhile read ciphertext rows and wrote them back holding only their base (content lost), and any write in the window was stored in plaintext. It now reads through the middleware (no bypass). Base-only writes also skip quarantined rows. (3) **A wipe left the diagnostics history behind**: the in-memory log was written back by the next error; a wipe now halts its persistence, and a boot-time attempt-limit wipe stops the boot. (4) **Sync-password change:** a retry after the commit point no longer has only the new key — the previous password and salt are kept with the pending change (same protection as the current password: vault in Paranoid Mode, `localSettings` otherwise) and dropped when it completes or is forgotten; a stale remote mark of a committed change no longer blocks every later change; another device's unfinished change is pinned here (banner + Forget); Forget removes only its own mark and fails (keeping the pin) when it cannot; the vault does not lock in the middle of a change (deferred, as during a re-key — the progress dialog covers the screen); what another device compacted into the snapshot meanwhile is merged, a reset meanwhile stops it; a device that has not noticed a change yet no longer uploads files or writes backups under the old key, nor pushes old entries onto a reset/re-keyed changelog. (5) Remote unlock: a retried approver removal re-uses the staged key; a legacy rebind no longer replaces the main wrap with a staged key; a corrupt registry entry no longer throws. (6) Conflicts: the snapshot path counts this device's own pushes as known to the remote (`_pushed`) and only an unpushed change of that field (false conflicts came from pending edits of other fields and from our own values coming back); a second stale edit updates a card instead of closing it; a discussion-note conflict is closed only by that note; "Restore" restores parents and children like the Trash; stale cards are hidden; resolution respects field rules and runs under the sync lock. (7) Whole-state operations: force push counts the remote after its changelog and does not block a key rotation; a reset whose reply was lost counts as done; a wipe's blob purge drops every file without the unknown-file grace; adopting a reset drops cached bytes of files no longer listed; the two locks are taken in one order (critical, then sync); the first-upload mark is tied to its repository; the rate-limit pause is corrected for clock skew.)

**Previously updated:** 2026-10-05 (**Reliability review — batch D: a user-supervised conflict manager (SYNC_VERSION 10).** The same free-text field of the same item (task/subtask title, description, links; list, map and folder names; node labels; discussion notes) changed on two devices that had not seen each other's change, or an item deleted on one and edited on the other, is now recorded on both devices and shown under "N conflicts" next to the sync indicator. Nothing blocks: the newer version is applied as before; the user keeps either version or writes a merged one, and the choice syncs as an ordinary edit that closes the conflict on the other device too. **Security-relevant:** (1) every row and change entry gains `_base` (what this device last saw from the remote) — encrypted like `fieldTimestamps` (§1), never in a snapshot; (2) a new device-local table `syncConflicts` keeps **old versions of content** (the version that lost) until the user decides, the item is edited again, or 30 days pass — encrypted at rest in Paranoid Mode, carried under the new key by a re-key, **emptied by the secondary passphrase's re-init** (a decoy vault must not hold real edits), deleted with the database by a panic wipe; (3) SYNC_VERSION 10: a v9 build would have merged `_base` into its rows and pushed it back outside the encrypted part, so it must update first ("update required"). Residual: after compaction folds an edit into the snapshot, only the device whose edit was still waiting sees the conflict; rows older than this version get their base from the time it started (edits made before then count as synced).)

**Previously updated:** 2026-10-05 (**Reliability review — batch C: a Paranoid device's own storage.** (1) **One unreadable row no longer locks the device out.** Turning Paranoid Mode off decrypted every row strictly: one corrupt row failed the disable after it had marked itself in progress, and the resume that runs at every unlock failed the same way — the lock screen said the passphrase was right but the unlock "could not finish", for good; the panic wipe was the only exit. The disable now counts such rows first and asks before dropping them (nothing can ever read them; a Force Pull brings back what the synced copy holds — their unsynced changes are lost); a resume drops them too. (2) **A resume that fails no longer refuses the unlock** (enable or disable — a full disk did the same). The device opens as the migration left it, says what did not finish, and retries at the next unlock. Honest residual: after a failed *enable* resume, what the interrupted enable left stays on disk while the device opens and is used as Paranoid — some rows still plaintext and, if it was cut before the credential strip, the sync PAT and password, approver keys (`remoteApproverFor`) and the plaintext safety copies — with only an error at each unlock (a full disk can keep it so for long). A refused unlock did not improve that state; each later unlock retries. (3) **An enable now marks itself done only after the plaintext credentials are stripped and the plaintext safety backups purged** — marked first, a kill in between left the PAT, the sync password and the approver keys in plaintext `localSettings` for good (the resume runs only while the enable is pending). (4) **Strict IndexedDB durability.** Chrome's default lets a power cut or OS crash drop the last seconds of commits, in any order: a changed passphrase's new wrap could be lost while rows re-encrypted under it survived. Every commit is now flushed before it resolves (a few ms per transaction). (5) **A failed-attempt count at its limit whose wipe never ran** (a kill between the two) is enforced at the next start; nothing re-derived it, so the next correct passphrase simply reset it. (6) A re-key swaps the content holding the sync lock (a sync landing between its read and its swap was lost); enable, disable and re-key are critical sections (batch B). (7) **Safety copies on a full localStorage:** room is made oldest first and an app-start copy never evicts a copy taken before a change (all other copies used to go, and with them the pre-import copy); a destructive operation that could not take its copy now says so; turning Paranoid off keeps why each copy was taken.)

**Previously updated:** 2026-10-05 (**Reliability review — batch B: operations that replace a whole state.** (1) **Wipe / import / backup restore write the remote first, then this device.** They replaced the local data first; a failure at the remote write then reported "failed" over a device already wiped or replaced, the others untouched. Now a remote failure changes nothing here. Consequence worth stating: **Wipe All Data is a synced reset, not an erasure tool** — when GitHub cannot be reached it now wipes nothing (it did refuse already when the key check could not reach GitHub); the panic wipe (§3) is the local erasure and needs no network. (2) **A reset's snapshot names the changelog entries it supersedes** (`supersededEntryIds`, plaintext random ids — they reveal how many changes the reset replaced, nothing else). A changelog reset that failed after the snapshot landed used to have those entries replayed over the reset on every device — a wipe partly undone, deleted content back. They are now ignored everywhere and dropped by the next push. (3) **Every whole-state replace is one local transaction** with the pending changes it discards, the sync bookkeeping and the snapshot-only data; force pull fetches and merges everything before touching anything (it used to replace the tables, then fetch the changelog — a failure there left the old pending changes to be pushed over every device). Eight separate clears in the wipe could leave lists gone and tasks kept. (4) **Restore and import carry the Shared Folder (and old backups' missing mind maps) in the remote snapshot**; leaving them out let compaction drop the items and, after the 7-day grace, their files. (5) An interrupted **first upload** is finished by the next sync, and a **bootstrap** creates the changelog before replacing anything (both used to leave "Remote is incomplete" for good); force pull recreates a missing changelog. (6) Whole-state operations take the **cross-tab sync lock** (a sync in another tab used to run alongside them), Force Push and Force Pull ask for confirmation, and force push refuses to shrink the remote to less than half. (7) **An app update no longer reloads a tab mid-operation:** imports, restores, force push/pull, wipes and the sync-password change are critical sections; applying an update waits for all of them in every tab and holds new ones off until the reload, and closing the tab during one asks first. (8) **Removing a remote-unlock approver stages the new key first** (Scenario 8): an interrupted removal no longer leaves the approvers that got the key unable to unlock.)

**Previously updated:** 2026-10-05 (**Reliability review — batch A: sync core, password change, transport.** A review of how the app behaves under transient GitHub errors and sudden interruptions found, fixed here: (1) **Edits made while a push was in flight never reached another device** — the push cleared the whole pending queue; it now clears exactly what it pushed (normal sync, force push, first upload). (2) **A form save re-stamped every field it showed**, so it silently beat a concurrent edit of an unchanged field on another device; only changed fields are stamped now. (3) **A remote merge could revert a local edit committed under it** (read, compute, pre-encrypt, write); a write that finds new local edits since its read is recomputed. (4) **Force push wrote under whatever key the device held** — a device on an old or mistyped sync password re-keyed the repository, stranding the Shared Folder and the backups; it now refuses unless its key opens the remote verifier (the password change is the one exception). It also keeps the remote `wipedAt`. (5) **Sync-password change:** a failure after the shared files moved said "Nothing was changed" while every file was unreadable until a retry, and only that device could retry — a change started elsewhere counted every file unreadable for good. The pending change is now also pinned on the remote (§4, new salt + verifier only); a push that "failed" after its snapshot landed is recognised; the changelog is carried over re-encrypted; tier backups keep their own content; every registry entry and tombstone is re-MACed; a leftover old-key copy that could not be deleted keeps the change pending. (6) **Transport:** contents downloads get time for their size (a few-MB snapshot never finished in 15 s on a slow link, so such a device could not sync); 429s, Retry-After and secondary limits are rate limits, not "token rejected"; a rate limit now actually pauses every automatic request until its reset; a create that finds its file is retried as a conflict; the idle poll can no longer run in duplicate chains or keep polling while hidden (Scenario 4's quiet-while-hidden claim now holds after a network flap); a lasting failure toasts once, not every poll. (7) **Clock skew detection was blind in the browser** — api.github.com does not expose its `Date` header to scripts; the server time now comes from the committer date of each write. (8) Smaller: a share whose upload failed was deleted anyway (now only saved parts leave the stash); a failed blob-branch creation passed for success; the local blob cache failing no longer fails a finished transfer; a lock-screen poll in flight is not doubled; a failing history squash retries daily, not after every sync; tombstone writes retry on a concurrent write; the legacy file is deleted only after its replacement is written.)

**Previously updated:** 2026-10-05 (**Network footprint — reliability review of batches 1–7, before release.** Four reviewers went over the seven batches; what they found, fixed here: (1) **A compaction could drop every shared file (pre-existing, high).** It read the items without checking they were readable; a compaction starting after the vault locked (it runs fire-and-forget at the end of a sync, so a lock can land first) saw only ciphertext — no `blobId` — and force-pushed a branch holding nothing but the placeholder; a quarantined row lost its file the same way. It now runs only when every item is readable, never locked, never during a sync-password change. (2) **Files of other devices.** Compaction and the sync-password change kept only blobs this device knew; another device's fresh upload, metadata not yet pulled, was dropped. Unknown blobs are now kept a week by compaction and carried over (re-encrypted) by the password change; a password change refuses while an item is unreadable. (3) **Fewer forced rewrites, one lock.** Batch 2 made routine runs rewrite whenever the branch had history (after every upload), widening the window in which a concurrent upload is lost; they now rewrite only when dropping something, plus a one-time sweep of history older versions left. Uploads, compactions, the password change's rewrite and a wipe's purge share a lock on this device. A failed compaction waits an hour before retrying. (4) **The idle probe could stop pulling (pre-existing, made more reachable by batch 5).** It kept the ETag of a change it had seen but not applied; if the sync that followed failed, every later probe got a 304 and the device stopped pulling until something else woke it. It now keeps ETags only for content already applied. (5) **Sync-password change:** stops before moving the files if a newer app version moved the repository on meanwhile (its devices would never get the key); pads, on resume, a file an older version re-encrypted without padding (so "files gain the padding at the next password change" holds); budgets each download by its own size. (6) **Update checks:** none while hidden — a sync finishing behind a minimised window used to trigger one; the changelog fetch gives up after 10 s. (7) An Android share of files with sync switched off now says to turn sync on (it waited 30 s and promised "next time you open the app online"). Wording corrected: hidden-app wipe latency is ~2.5 min typical, up to ~4; production's `version.json` carried one commit subject, not 25. **Impact:** Shared Folder §1 gains "what a compaction will not drop"; Scenario 4's probe claim now holds after failed syncs; no change to what is encrypted or to the wire format.)

**Previously updated:** 2026-10-04 (**Network footprint — batch 7 of 7: update checks say less and run less.** (1) **`version.json` no longer carries commit subjects.** The background update check fetches it every ~30 minutes, after syncs and on focus — locked or not — and it carried commit subjects ("…remote unlock and wipe", "…what a PAT holder could make devices do") to anyone reading the traffic. It now holds the build id and date only; the subjects are in a separate, non-precached `changes.json`, fetched once when an update is offered (with a 10 s limit). In practice production carried one subject, not 25: the deploy checks out a single commit. (2) **Fewer checks.** The 30-minute timer is jittered in Paranoid Mode; no check runs while the app is hidden — neither the timer nor a sync finishing behind a minimised window (becoming visible checks anyway); in Paranoid Mode checks triggered by focus or a sync are at least 20 minutes apart (10 otherwise). Each check is a request to the app's host and, on a network that rewrites TLS, a chance to be served a modified worker — fewer is better, but it is still **not a control** (TCB). (3) Scenario 4 now states the request rates per state, corrects its understatement of the approver poll (every Paranoid-OFF device with sync set up polls every 12 s while visible, enrolled or not), and replaces "renaming the paths is a deferred migration" with why it is not worth doing: every request carries `Origin: https://gtd25static.github.io`. **Impact:** Scenario 4's fingerprint bullet is rewritten; nothing about encryption or the sync wire format changes. An update from an older build shows no changelog that one time (it reads the old file).)

**Previously updated:** 2026-10-04 (**Network footprint — batch 6 of 7: the remote-wipe watcher slows down while the app is hidden.** An enrolled Paranoid device polled its wipe mailbox every ~12 s forever — hidden and locked included — about 300 requests an hour (a steady 404) from a window nobody was looking at. Hidden, it now checks every ~2 minutes (±30%); becoming visible checks at once and returns to ~12 s. **Impact:** Scenario 8's remote wipe reaches a hidden app typically within ~2.5 min, up to ~4 min (before: ~16 s, ~1 min once hidden over 5 minutes); visible apps are unchanged; delivery still needs the app open and online.)

**Previously updated:** 2026-10-04 (**Network footprint — batch 5 of 7: the Paranoid idle probe stops re-downloading after each sync.** Scenario 4's "steady state is two bodyless 304s" held only between changes: the probe never learned the ETags a sync had read, so the first probe after every sync downloaded the changelog and the snapshot whole and then triggered a full sync that downloaded them again, and the push of an edit was followed by an unconditional second full pull. A successful sync now hands its ETags to the probe (a failed one does not, so nothing it read passes for applied); a 200 whose sha is the one the last sync applied — this device's own push — counts as unchanged; and the pull after a push goes through the same probe. About 3 full-body GETs per own edit instead of ~7, then 304s. **Impact:** Scenario 4's fingerprint description now holds; no change to what is sent or encrypted.)

**Previously updated:** 2026-10-04 (**Network footprint — batch 4 of 7: large shared files get time to transfer.** Every GitHub request had a 15 s budget, so a shared file of tens of MB was aborted on slower links and each retry sent the whole file again — repeated large aborted uploads are both a failure and a pattern on the wire. Requests now get 15 s plus a second per 256 KiB of body (downloads: of the item's padded size, or of the folder cap when unknown); requests under 256 KiB keep exactly 15 s. **Impact:** the sync-password change (2026-09-25 entry, item 10) defers the idle auto-lock while it runs and called that "bounded, since every GitHub request times out after 15 s": its file transfers can now take up to about 3 minutes each before failing, so on a stalled network an unattended Paranoid device can stay unlocked behind the rotation dialog that much longer. A manual lock, the lock hotkey and lock-when-hidden still lock at once.)

**Previously updated:** 2026-10-04 (**Network footprint — batch 3 of 7: Shared Folder file sizes padded on the wire, SYNC_VERSION 9.** A file's upload gave its size to the byte (decoded body − 28) — to a TLS-inspecting proxy and to anyone reading the repository — which is enough to recognise a known document. Files are now framed with their real length and padded to a Padmé length with a 4 KiB floor before encryption: everything up to 4 KiB looks alike, larger sizes are rounded (O(log log n) bits revealed, ≤ 6.25% overhead). Padded files use their own AAD; **SYNC_VERSION 9** stops older builds from syncing until they update, because an older build cannot open them and its sync-password change would strand them under the old key. Files uploaded before keep their exact size until the next sync-password change (which re-encrypts every file); what a proxy already logged keeps it for good. **Impact:** Shared Folder §1 "Residual leak" narrows from "approximate ciphertext size" to a size bucket; nothing about what is encrypted changes. §6 unchanged: the wire format stays identical with Paranoid on or off, since padding applies in both.)

**Previously updated:** 2026-10-04 (**Network footprint — batch 2 of 7: deleted shared files leave the blob branch's history.** (1) **Deleted files stayed downloadable.** A delete removed the file from the tip of `gtd25-blobs` with its own GET + DELETE; the compaction then found nothing at the tip to drop and returned without squashing, so every deleted file's ciphertext stayed reachable in the branch history for anyone holding the token — which a TLS-inspecting proxy sees on every request. A delete is now local (cached bytes dropped, compaction flagged), and the compaction after the next successful sync squashes whenever the tip holds a dead blob **or the branch has any history**; a skipped run (truncated listing, branch moved) keeps the deletion pending instead of forgetting it, as does a failed purge during "Wipe All Data". (2) **No request per file.** "Delete all" used to fire a GET (which for files up to 1 MB returns the whole ciphertext) and a DELETE per file at once, several failing with conflicts; it is now one branch rewrite. The 30-day purge no longer re-requests old paths. (3) The placeholder blob's content no longer names the app. **Impact:** Shared Folder §1 "History reclamation" and Scenario 7's "blob branch after deletes" now hold as written. New wording, not new risk: the bytes stay at the tip until the deleting device's next successful sync; the pre-existing residual of a just-uploaded file whose metadata has not arrived being dropped by another device's compaction is now stated.)

**Previously updated:** 2026-10-04 (**Network footprint — batch 1 of 7: no Shared Folder traffic while sync is off.** The Shared Folder read the token without asking whether sync was on, so with sync switched off it still uploaded, downloaded and deleted files on the backend. It now honours the same switch as the sync engine; cached files still open. The remote-wipe watcher (Scenario 8) is the one thing that still polls with sync off, by design. **Impact:** "sync off = no traffic" now holds, apart from that wipe watcher and the app-update checks.)

**Previously updated:** 2026-10-03 (**Threat-model review — batch 5 of 5: re-key, the gate, secrets, retention, and claims the document could not keep.** (1) **A re-key protected nothing while remote unlock was on:** it kept the remote-unlock key, which every approver holds and which whoever had the old DEK could read (`rukWrappedByDek`) from any old image — so it unwrapped the new DEK from a later one. A re-key now drops that key and hands the approvers a **new** one (delivered first, wrapped last); without sync at hand remote unlock is left off and the result says so. **Impact:** §4's and Scenario 3's "a DEK lifted from memory opens nothing written afterwards" now holds with remote unlock enrolled. (2) **The same compromise had the sync password and the PAT** (both in `vault.secrets`), which a re-key carries over: Settings now says, next to *Re-key*, to also change the sync password and revoke the token when the reason is a copy of storage or memory (Recommendation 10 says so too). (3) **The gate accepts a security key:** gated changes made a security-key user type the passphrase on whatever machine they were on — exactly what the key is for avoiding (Scenario 5). Changes that need only proof now offer *Use security key* (an assertion that unwraps an enrolled key's DEK wrap; nothing written, counted or logged); those that need the passphrase itself (removing a key, whose follow-up re-key derives from it; changing or re-keying with it) still ask for it. (4) **The strength gate priced patterns as random:** `passwordpasswordpassword`, the alphabet, a keyboard row, `correcthorsebatterystaple`, `12345678901234` and 43 × `a` all passed. Repeated text, sequences, keyboard rows and a known password inside a longer one are now priced at what they cost to guess. (5) **At rest:** the first unlock after this update rewrites, once, every stored row that is not plain ciphertext — `fieldTimestamps` beside the ciphertext (rows untouched since SYNC_VERSION 7, so "now true" in §1 was true only for rewritten rows) or none at all (a row left in plaintext by the forged-`_enc` hole before batch 1); timestamps found both outside and inside a ciphertext are merged instead of the outside ones being dropped. With sync off the changelog no longer keeps past versions (up to 10,000, "deleted forever" records included): one entry per existing record. (6) **Claims corrected:** the update prompt is not a control against a malicious origin or an active TLS interceptor (the commit check reads the same channel); Scenario 4 now covers an interceptor that *modifies* traffic (full client compromise); the CSP does not close exfiltration to `api.github.com` (an attacker's own gist) or by navigation; a security key adds a way in and removes no passphrase wrap from the disk, so offline strength is the passphrase's; a removed security key still opens images taken before (re-key); exports also carry mindmaps, shared links and sound presets.)

**Previously updated:** 2026-10-03 (**Threat-model review — batch 4 of 5: what the secondary passphrase leaves on screen.** Scenario 3b claimed an unlock that "looks and logs like a completely ordinary passphrase unlock"; on screen it did not. (1) **The placeholder content was visibly fake** — every title, name, note and label was Latin filler, every link `example.com` — and Settings described the swap ("opens this vault into a separate workspace… this device keeps only that workspace — your other devices are not affected"), telling a coercer both that it happened and where the real data is. The placeholder is now ordinary to-do content in the browser's language (English or Spanish: tasks, steps, notes, list and map names, links to common sites, `.txt` notes for files), and Settings says only "An additional passphrase for this vault". (2) **Only 24 values per field**, so repeated titles everywhere put a "Possible duplicates" banner over most lists, list names repeated, and equal saved searches collapsed (the batch-1 note "keeping their number" was false). Values are now distinct within each list, task, map and folder, and saved searches keep their number. (3) **The Inbox lost its identity** (it is found by its name): it vanished from the sidebar, Focus started picking from it, and the next capture created a new "Inbox". Its name is kept. (4) **A share held at the lock screen** — which promised "you will be asked where to file it" — was deleted, so the promised prompt never came (the main passphrase shows it). It is now replaced with placeholder content, so the same prompt comes. (5) **The unlock log kept only passphrase entries**, which moved "the previous unlock" back and could raise the failed-attempts alert with weeks-old dates at the moment of coercion; every entry is now kept, relabelled. (6) The commit subject that pointed at the bundle's own telltale filter is filtered from `version.json` too. **Residuals, stated plainly:** the phrase lists ship in the bundle and the public source, so someone who has studied this app can recognise them; content that does not match what the coercer knows of you (a list they know exists, a language you never use) still gives it away; this is cover for a first look at the screen, not for an informed examination — which the pre-coercion-image and consistency-tell residuals below already conceded.)

**Previously updated:** 2026-10-03 (**Threat-model review — batch 3 of 5: remote unlock & wipe.** (1) **The fingerprint "backstop" could not be used:** the protected device showed each candidate's fingerprint and asked to compare it with the one "on that device" — which no screen showed. An attacker with the PAT and the sync password (or one cracked offline) could register an approver named like your phone and receive the RUK (+ a disk image = the DEK). The approver now shows **its own fingerprint** under its device name, and the enrolment text says to select a candidate only when the two match. (2) **Decommissioning was unauthenticated:** a device was dropped by every approver when its registry entry was merely *absent* — which a PAT holder could arrange (disarming remote unlock and wipe everywhere), as could a corrupt registry file (dropping everyone). It now takes an **authenticated tombstone** (MAC'd like an entry) written by *forget* / *purge*; absence, a corrupt file or a forged tombstone drop nobody. Approvers also apply tombstones from their background tick (once a minute), not only when the Security settings are open, so a forgotten device's prompts stop promptly. Residual: a writer can still *remove* a tombstone before an approver has seen it (an unauthenticated store can always lose data). (3) **Enrolment no longer leaves half a state:** invites are delivered first and the DEK wrapped last (a failed delivery used to leave "Enabled" with no approver listed, no PAT for the wipe watcher, and RUK holders that could not be removed one by one); adding approvers keeps the PAT readable while locked; a half-finished removal now says that the removed device can still unlock until it is run again. (4) **"Approvers must be Paranoid-OFF" is enforced on both ends:** turning Paranoid on now also drops the device's identity keys (still in plaintext on its disk, and invites in its mailbox were encrypted to them), re-publishes it as Paranoid and empties its mailbox; a protected device rotating its key no longer delivers to an approver whose registry entry says Paranoid or whose keys changed. (5) **The cached approver list is sealed:** it must stay readable while locked (the lock screen encrypts requests to those keys), so a disk writer could swap a key and receive the RUK through the next remote unlock. A copy encrypted under the DEK is now checked at every unlock; a mismatch turns remote unlock off and Settings says to re-key. This detects after the fact — while locked, nothing a disk writer cannot also forge is at hand. (6) **Requests:** one dated more than 2 minutes ahead is ignored (it used to wait on the approver for as long as its date said); a denial is remembered — that device's requests pause for 10 minutes and Settings says what an unexpected request means (its key is likely out). Not changed: the signed request/invite bytes still omit the ECIES IV and `epk.y` (not exploitable — AES-GCM authenticates the IV and `y` does not change the shared secret); canonicalising them would break signatures between app versions for no security gain. **Impact on prior conclusions:** Scenario 8's "fingerprint-confirmed", "decommission via the MAC-authenticated registry" and "approvers are Paranoid-OFF" are now true as written; "short-TTL, user-initiated" holds for requests dated ahead; the disk-writer residual is new and stated.)

**Previously updated:** 2026-10-03 (**Threat-model review — batch 2 of 5: what someone holding the PAT could make the devices do.** Scenario 7 treated a backend writer (a PAT, no sync password) as able to destroy or tamper with *metadata*; the review found it could do much more. (1) **Plant readable content.** Every entry pushed to an encrypted repository is encrypted, but a plaintext one was applied anyway — a task or a Shared Folder link of the attacker's choosing, shown as the user's own, clickable; and plaintext content set *beside* a genuine ciphertext was merged into the record. Now an encrypted repository speaks only ciphertext: a changelog upsert or snapshot row without `_enc` is dropped (plaintext is accepted only for the first encryption of a never-encrypted repository), and content fields beside `_enc` are ignored. (2) **Make a change permanent.** Field timestamps stamped 9e15 won every later comparison — an edit could never be edited back, a delete never restored. Remote timestamps more than 24 h in the future are now capped (on apply, reconcile and compaction); merges are still never corrected inside that window (lib/clock-skew.ts). (3) **Make devices destroy their copies.** A delete back-dated to 1970 was purged at the next start with no Trash window, and compaction then dropped it from the snapshot; now each device counts the 30 days from when the delete **arrived** (`localSettings.trashArrivals`, ids and times, device-local). A burst of forged resets (`wipedAt`) could rotate the pre-reset copy out of the local backup ring; the oldest pre-change copy of the last day is now always kept. A snapshot stripped of its salt was taken for a first encryption, re-encrypting the ciphertext shells as empty records — content gone on every device; a repository this device has opened encrypted (`syncMeta.encryptedRepo`) that turns up without a salt now stops sync with a tampering warning. (4) **Unauthenticated envelope fields:** a lowered `syncVersion` (to let an older build in) is now detected (`syncMeta.maxSyncVersionSeen`) and not kept as a migration backup — the older build that syncs first still writes newer encrypted fields in the clear, which no device can prevent; a forged verifier no longer makes devices delete their saved sync password (the prompt now says the key changed and not to wipe the device); an unknown `entityType` no longer throws (it stopped every sync on every device); the snapshot/changelog fetch is capped at 80 MB. (5) **Shared files' bytes are bound to their id** (AES-GCM AAD `sharedBlob:<id>`): two files' bytes swapped by a writer no longer open as each other. Files uploaded before stay readable unbound until the next sync-password change re-encrypts them. (6) **A token that reaches too far is called out:** Settings warns about a classic `repo`-scope token and about any token that can push to the repository hosting this app — a leak of such a token (Scenarios 4, 5, 8) would let someone change the app on every device. (7) **Untrusted input:** a share already waiting is never replaced by the next share-target POST (any website can send one; it used to overwrite a held share) and the prompt says to keep only what you shared; shared files download as opaque bytes and SVG is not previewed (a `blob:` URL typed `text/html`/`image/svg+xml` opened in a tab renders in the app's origin); ZIP imports stop inflating at their caps (a zip bomb ran the tab out of memory before any size check); a mindmap's canvas colour is validated on render and import. **Impact on prior conclusions:** Scenario 7's "content is ciphertext" now also means content cannot be *forged* without the key; the "recovery is the 30-day Trash window" claim now holds against back-dating. **Residuals:** rollback/replay of a record's own older ciphertext, metadata tampering inside the 24 h window, and lowering `syncVersion` for a still-older build all remain; only a MAC'd envelope with the sync key (not implemented) would close them.)

**Previously updated:** 2026-10-03 (**Threat-model review against the code — batch 1 of 5: the holes that needed no help.** A full review of this document against the implementation found claims the code did not keep. This batch closes the ones on the device itself. (1) **A PAT alone could make a Paranoid device store its real content in plaintext — silently, for good.** A changelog upsert (or snapshot row) for an existing record whose `_enc` was not a string skipped decryption; the field merge copied `_enc` onto the decrypted local row on the strength of a far-future `fieldTimestamps._enc`; the at-rest layer took any truthy `_enc` for "already encrypted" and wrote the row verbatim. The UI looked normal, every later edit of the record stayed plaintext (on disk and in the changelog), and **re-key and the secondary-passphrase re-init then failed** on that row — the latter as a plain "incorrect passphrase", at the moment of coercion. A crafted backup ZIP did the same. Closed at every layer: a non-string `_enc` is malformed (the changelog entry is dropped, the snapshot row is dropped); the merge never adopts `_enc` or `_decryptError`; a row counts as at-rest ciphertext only when its `_enc` is a string **and no content field sits beside it in the clear** — anything else is (re-)encrypted, or refused while locked; a stored row with a non-string `_enc` is read as the plaintext it is and encrypted on its next write; imports drop both keys. **Impact:** Scenarios 1–2 and 3b held only against an honest backend; for this path they now hold against a backend writer (Scenario 7). The wider problem — a writer forging *plaintext* rows, back-dating deletes, lowering `syncVersion` — is batch 2. (2) **The passphrase gate guarded changing where this device syncs, not reading it.** Settings → GitHub Sync prefilled the PAT and the sync password from the vault, each with a reveal toggle: an unattended unlocked session could photograph them — lasting read/write access to the repository, surviving lock, re-key and passphrase change. On a Paranoid device the fields now start empty ("Saved — type a new one to replace it"); left empty they keep what is saved, so no secret reaches the form. **Impact:** header entry 2026-09-25 (11) now holds for reading too. Residual: an unlocked session can still read the *content* on screen, and devtools can export the DEK (it is extractable so it can be wrapped). (3) **Two traces of the secondary-passphrase swap.** The shared-file cache was rewritten with **plaintext** placeholder bytes, which every read then tried to decrypt (files failed to open; plaintext in a Paranoid cache could only come from this swap); they are now encrypted under the new key, and an entry that fails to decrypt is treated as a cache miss. And the unlocking tab kept stamping new changes with the device id the swap had replaced (a module-level cache); it is reset after the swap. **Impact:** Scenario 3b's "rotates the device id" and "shared files describe their dummy bytes" are now true. (4) **Work in flight when the vault locks no longer refills what the lock cleared.** A sync-key derivation still running at the lock (PBKDF2-600k, ~1 s) put the key back into a locked tab; the cache now refuses a key while a Paranoid vault is locked. A nudge computed before the lock was shown after it — an OS notification quoting a real title, and a dialog waiting for the next unlock (a real title over placeholder content after a secondary unlock); it is now dropped. Nudges shown without a service worker (`new Notification()`) are tracked so the lock and the panic wipe close them too. (5) **Lock-when-hidden and the privacy veil armed only on the next visibility change**, so an unlock that finished with the tab already in the background (a remote unlock, Argon2id finishing after you switched away) stayed unlocked for the whole idle window; both now arm at once. With lock-when-hidden on, a page that is **frozen** (Android) or enters the **back/forward cache** — where no timer can run — locks immediately. The veil now also hides open **modal dialogs** (`showModal()` puts them in the top layer, above any z-index — an open form or the Focus nudge stayed legible above it, the same class as the toast hole of 2026-09-20). (6) **The failed-attempt counter is atomic across tabs:** unlocks were serialized per tab only, so wrong guesses submitted in two tabs at once could count once; the read-increment-write is now one IndexedDB transaction. (7) **A new main passphrase equal to the secondary one is refused** when changing it without a re-key (same salt and KDF: both slots would open, slot 1 first, and the secondary would silently stop working). (8) **A capture link is scrubbed from the address bar before the first render.** On a locked Paranoid device the scrub ran only after unlocking, so the captured page's title and URL sat above "Vault locked"; the capture is filed after the unlock. (9) Reliability: the local migration chain stopped at 5 → 6, so every start since SYNC_VERSION 7 threw (unawaited, only logged); it now reaches 8.)

**Previously updated:** 2026-10-03 (**Saved list searches — one new encrypted field, and SYNC_VERSION 8.** Every list gains a quick filter whose searches can be kept as chips: `taskList.savedSearches`, an array of at most 12 strings of at most 100 characters. What someone searches for is content, so the field joins `SENSITIVE_FIELDS.taskList`: encrypted on the wire, inside changelog entries and at rest under Paranoid Mode, in the same `entityType:id`-bound blob as the list's name, with its field timestamp inside the blob as well (v7). It merges as a whole (field-level LWW): two devices saving different chips between syncs keep only the later save — an availability nit, not a confidentiality one. **Why the version bump:** a build from before this change decrypts the blob, keeps the field it does not know on the row and, not knowing it is sensitive, would write it back **in the clear** — to the backend, and under Paranoid Mode to its own disk. The mindmap formatting fields took that transitional exposure without a bump because they are cosmetic; these are the user's own words, so SYNC_VERSION goes 7 → 8 and a device still on an older build says "update required" until it updates — it does not push, migrate or delete anything (the 7 → 8 migration rewrites no record). The field is untrusted on read (non-strings, blanks, over-long entries, duplicates and the excess are dropped) and is only ever rendered as React text. The secondary-passphrase re-init replaces each chip with lorem, keeping their number. The filter text itself lives in memory only: cleared on lock (like the sidebar search) and when another list is opened; the filter field and the chips carry `data-redact`. Also removed: the "Ready to discuss" strip under the header (a UI change; the follow-up timing fields stay plaintext for the nudge engine, as before). **Impact on prior conclusions:** none weakened — the encrypted set grows by one field and the plaintext set is unchanged; as with v7, a device left on an older build stops syncing until it is updated.)

**Previously updated:** 2026-10-01 (**The idle auto-lock now counts time the device spent asleep.** (1) **A Mac woken after hours came back with the Paranoid vault unlocked.** The idle re-lock was a plain `setTimeout`, and browser timers run on a clock that stands still while the machine sleeps (Chrome on macOS; Android likewise): hours of sleep counted as nothing, the timer still had most of its window left, and the first click on waking — here the update prompt's button — re-armed it for a full window. Every claim in Scenario 3 that the vault "locks after N idle minutes" was therefore only true of minutes the device was awake; a laptop closed while unlocked could stay unlocked across the night unless an opt-in path caught it (system idle / screen lock, or lock when hidden at 0 s). Now idle time is also judged on the **wall clock**: an interaction checks it *before* it re-arms anything (one that arrives past the window locks instead), and the unlocked app checks it every 2 s and on `visibilitychange` / `focus` / `pageshow`, so a machine woken with the app in front locks within ~2 s with nobody touching it. A wall clock set forward locks early (the safe direction); one set back leaves the monotonic timer as the backstop. (2) **Lock when hidden had the same hole**: its pending timer was cancelled on coming back before it had ever fired (device asleep, or the tab frozen). Coming back after longer than the delay now locks. (3) **The update prompt no longer covers the lock screen.** It sat above the lock screen as a modal and looked the same whether the vault had locked under it or not, so a lock could not be told from no lock. Over a locked vault it is now the top banner (still with *Update now*, so a broken build can still be replaced from the lock screen — since 2026-10-09 the fallback for when the update cannot apply on its own). **Residual:** the sync password rotation's keep-awake no longer holds off the idle lock after a sleep past the window — the rotation is interrupted, which it already documents as recoverable by saving the same password again. Before any check runs, the screen shows whatever was on it when the machine slept, for up to ~2 s after waking, to whoever wakes it; the OS lock screen normally covers that moment. Nothing changes for what is encrypted, stored or synced. **Follow-up audit of every timer behind a security control (same day)** found three more of the same kind, now fixed: (4) **The screen-lock grace** (opt-in, with the system idle lock): closing the lid locks the screen *and* sleeps, the grace timer did not count the sleep, and unlocking the screen on waking cancelled the pending lock — so a lid closed for longer than the grace (but shorter than the idle window) reopened unlocked. Unlocking the screen past the grace on the wall clock now locks. While the screen stays locked after waking, the lock still lands when the grace timer catches up — no one can see the app meanwhile, but the DEK stays in memory until then. (5) **The privacy screen made focus and visibility count as activity**: lifting the veil on `focus` / tab-visible re-armed the idle timer, though neither is a gesture — the window on top closing, a screen saver ending, would extend the unlocked window with nobody there, contradicting ACR-002 and this document. They still lift the veil; only pointer/key gestures defer the lock. (6) **Clipboard auto-clear** (low): woken past its delay, the copied text stayed on the clipboard for the rest of it. Coming back (focus / visibility / pageshow) past the delay on the wall clock now clears at once, and the stale timer no longer clears a second time (which could wipe something the user had copied since). Checked and sound: remote-unlock request/approval expiry (judged on `Date.now()` at the moment of approving), the share-stash TTL, relaxed-unlock history, the failed-attempt counter (persisted, no cooldown to bypass), the sync key cache and session `blob:` URLs (both dropped on lock), the approval cooldown (sleep only lengthens it).)

**Previously updated:** 2026-09-25 (**Turning Paranoid Mode off with the app open in another tab no longer leaves rows nothing can decrypt.** (1) **The disable destroyed the key while other tabs still held it.** It told the app's other tabs nothing: an unlocked second tab kept its DEK and went on encrypting what it wrote — the Focus refill alone does so within a minute, with nobody touching that tab — under a key whose vault row the disable had just deleted. Those rows could never be decrypted again (**data loss**), and on the next load a list holding one crashed the whole app. The disabling tab could do the same to itself: a background write landing in a table the decrypt pass had already done was encrypted under the key about to be destroyed. Now the disable tells the other tabs to **lock before the first row is decrypted** and to **reload once Paranoid Mode is off**; the at-rest key is only *active* while the Paranoid flag is up (`getActiveAtRestKey`), so once it is down no path — the middleware, the callers that encrypt rows themselves before storing them, the shared-blob cache, the safety backups — encrypts anything, even in a tab that missed the signal; the disable lowers the flag **before** deleting the vault and runs a second decrypt pass in between, which picks up whatever was encrypted while the first pass ran; and a tab still holding a key while the flag is down refuses to store at-rest ciphertext at all (which catches a row encrypted in memory just before the flag went down). A crash between lowering the flag and deleting the vault leaves vault-without-flag, which the boot reconcile already turns into a lock screen whose unlock resumes the disable. The decrypt pass now rewrites only rows that were still encrypted. **Residual:** a write whose rows were encrypted in memory before the flag went down and reach IndexedDB after the second pass read that table is refused — lost, not left undecryptable; a tab that locked for the disable and is unlocked again before it finishes resumes the same disable concurrently (both passes are idempotent); delivery of the tab signals is still not guaranteed (a frozen tab), which is what the flag check and the second pass are for. **Impact on prior conclusions:** Scenario 1's "turning it on or off" guarantees now also hold with several tabs open, not only for a tab dying mid-way; nothing changes about what is encrypted, the wire format, or the lock/wipe flows. Rows already lost this way before the fix cannot be recovered from this device — a synced copy on another device, if any, is the way back. (2) **Rows an older disable left encrypted no longer crash the app.** They keep their plaintext metadata but have no title or name, and code comparing titles threw — at every start when two of them shared a due date (the attention list, so the app could not be opened at all), on opening their list (merge suggestions), in search, in sort-by-name and in the mindmap browser. Those places now tolerate a missing title/name; the rows stay as they are on disk (their key no longer exists) and can still be deleted. No security property changes. (3) **Enabling Paranoid Mode reloads the app's other tabs.** An open second tab (holding no key) went on reading the rows as the enable rewrote them, got ciphertext back and crashed. The enable now tells the other tabs to reload once the flag is up and before any row is rewritten, so they come back at the lock screen; its writes were already refused meanwhile (locked writes fail closed). Unlocking such a tab while the enable is still running resumes the same enable concurrently (idempotent). (4) **A trailing space no longer walks a correct passphrase toward the attempt wipe.** Enable and every change of passphrase have stored it trimmed since the first version (the first vault commit already trimmed; the secondary passphrase has been trimmed since it existed), but the lock screen, the passphrase confirmation prompt, the Check and the re-key compared it exactly as typed — so a trailing space, which phone keyboards add, read "Incorrect passphrase" and **counted as a failed attempt toward the wipe**. Every verification path now tries the passphrase exactly as typed and, if that fails and trimming changes it, trimmed — one attempt either way (one count, one unlock-log entry), slot 1 before slot 2 for each, so the secondary passphrase behaves the same and a vault with or without one does the same work. A re-key or KDF upgrade re-wraps under the passphrase that matched, never the stray whitespace. **Impact:** no weakening of the brute-force economics — the accepted set grows only by whitespace around the real passphrase, and an attempt with surrounding whitespace costs up to two derivations instead of one (slower for a guesser, not faster); the tripwire still counts every wrong attempt exactly once. The timing of an attempt now depends on whether the typed text has surrounding whitespace — a property of the input, not of the vault. (5) **After a panic wipe whose deletion had to be finished at the next boot, the app could not save anything.** The wiping page's own open transactions (or a second tab) block the IndexedDB deletion, so the wipe-pending marker survives the reload and the boot-time retry runs; it closed the database the way that also disables auto-open, and the app then rendered on that closed instance — every read and write failed until a second manual reload. The retry now closes it leaving auto-open on, so the database comes back empty on first use (behind the deletion, if another tab still blocks it). The in-page wipe still closes it for good, so nothing in the page being wiped can recreate the database before its reload. Availability only: the wipe itself was never less complete. **Residual:** with a second tab open the tabs can reload each other once more before settling (each boot-time retry signals the others), as before. (6) **Sync: wipe, import and backup restore now reach every device, or nothing.** They used to *delete* the remote changelog; a later guard refuses to sync from "a snapshot but no changelog" whenever a device holds data, so after any of them every device reported "Remote data corrupted" and **the other devices kept everything the wipe or restore was meant to replace** (and could push it back). Separately, once the sync-key cache had expired (30 min idle / 5 min hidden), Wipe and Import changed only this device while reporting success. Now the changelog is reset to `[]`, never deleted (repos left without one are repaired when their snapshot carries `wipedAt`); `wipedAt` stays in the snapshot for good so a device offline through the reset still adopts it; each device adopts a given reset **once**, recorded as `syncMeta.lastWipeSeenAt` (a device-local timestamp, no content), so a device whose clock runs behind no longer re-adopts it on every sync; the adopting device keeps only its own pending edits made after the reset and takes a local safety backup first; and the three operations resolve the sync key first — re-derived from the stored password (in Paranoid Mode from the vault secrets, i.e. only while unlocked) and checked against the remote verifier — **changing nothing anywhere** when no usable key is at hand. **Impact:** strengthens the expectation that "Wipe All Data" / a restore propagate to every synced device (they did not, in the cases above); nothing changes about what is encrypted, the wire format, or who holds keys. **Residual:** a device that never syncs again keeps what it had — as before, only syncing propagates a wipe. (7) **Sync data-loss paths closed, no crypto change:** a changelog 409 whose retry then failed (5xx, network) re-sent the stale content with the fresh sha and deleted other devices' entries; a snapshot or changelog over 1 MB was read as empty (GitHub's Contents API does not inline it) — it is now fetched from `/repos/{repo}/git/blobs/{sha}` with the same token on the same host (the CSP is unchanged); a delete now loses only to a newer restore, the same rule on every device; wipe/import/restore/force push/pull wait for a sync in flight instead of silently doing nothing. (8) **Linking a device that already holds content asks before replacing it — and is deliberately not a merge.** After a secondary-passphrase unlock the device looks like one that never synced (Scenario 3b), so a merge on linking would upload what was created in that session into the real repository; a merge was briefly implemented and the e2e suite (secondary-passphrase F) caught exactly that before release. The question ("This device already has N lists, M tasks …") is generic and appears on any never-synced device with content whose repository already holds data, so it is no tell; re-linking the decoy device still replaces its content with the real one, as Scenario 3b describes. (9) **Warnings (`hasWarning`) are stored as `1` instead of `true`** so IndexedDB can index them (Attention never showed a warning since March); the field was and remains plaintext metadata at rest and on the wire — value type only, no exposure change. (10) **Changing the sync password now takes over the screen until it finishes.** A modal dialog above everything (Settings included) that Escape can't dismiss, a browser prompt before the page is closed or reloaded, and — on a Paranoid device — the idle auto-lock deferred for the rotation's duration (re-armed every 15 s), because a lock mid-way drops the credentials the rotation needs and leaves it half done (recoverable, but alarming). **Impact:** an unattended Paranoid device can stay unlocked for as long as a rotation runs — its content covered by that dialog; bounded, since every GitHub request times out after 15 s and a failed rotation closes the dialog and restores the idle lock. A manual lock, the lock hotkey and lock-when-hidden still lock at once (they interrupt the rotation, which the next save of the same password completes). (11) **An unlocked, unattended Paranoid session can no longer loosen the device's protection without the passphrase.** Every change to how the vault *opens* already asked for it; now so does every change that *loosens* protection — switching off the system idle lock, lock-when-hidden, privacy screen, redact mode, lock hotkey, unlock audit or clipboard clearing; lengthening the auto-lock, hidden-lock, screen-lock grace or clipboard delay; turning on the screen-lock grace or relaxed unlock; clearing the unlock log (the evidence of what happened while you were away) — and changing the sync PAT, repository or sync password (an attacker could otherwise point the device at their own repository and receive every later change). Tightening never asks. The rule is one pure function (`lib/security-weakening`). **Residual:** someone at an unlocked device can still read what is on screen and use the app; this closes the quiet persistence routes, not physical access to an open session. (12) **A lock asked for during a re-key or the secondary-passphrase re-init is no longer lost** — it runs as soon as the key swap ends (it used to be dropped, leaving the vault unlocked). (13) **Turning Paranoid Mode on or off holds the sync lock while rewriting rows**, so a sync can't apply remote rows that the migration then overwrites with stale copies. (14) A database read that times out behind such a long migration no longer replaces the app with an error screen; it is retried a few times first. No change to what is encrypted or to the wire format in (11)–(14). (15) **Captured titles keep their angle brackets.** The capture entry points (the `?capture` URL/bookmarklet, the `web+gtd:` protocol handler, the share target) used to delete everything between `<` and `>` — which mangled ordinary text ("a<b and c>d") and was never the XSS defence: every title, note and snippet is rendered by React as text, the app has no HTML sink (no `dangerouslySetInnerHTML`/`innerHTML`), and the CSP forbids inline script. A hostile page can therefore still put any text it likes into a captured task — as it always could with plain words — but not markup that runs; a component test pins that a captured `<img onerror>` title renders as text. **If a future feature ever renders user text as HTML or Markdown, it must sanitize there.** Only http(s) URLs still become links, and titles are still capped at 500 characters. No change to encryption or the wire format. (16) **Less kept at rest: finished work expires.** Tasks completed and follow-ups resolved more than 12 months ago (user decision: gtd25 keeps work, not an archive) now go to the Trash at startup, with their subtasks and discussion history, and the 30-day purge deletes them — on this device, and through the synced deletes and the 30-day tombstone cleanup, from the other devices and the repository snapshot. This shrinks what a seized device, a backup or the backend holds (Scenarios 2 and 7). Remote backups and the git history keep older copies until they are pruned, as before. The expiry reads plaintext metadata (`completedAt`, `status`, `archived`): see the note under `taskList.archivedAt` — no new capability for a backend writer. Open items are never expired. (17) **The trust ring shows "last seen" — and that is all a duress wipe leaves.** An enrolled protected device, while unlocked, refreshes its registry entry at most daily; its trusted devices show when it was last seen and, after 14 days, "no activity since …". A device wiped by its secondary passphrase sends no signal (user decision): it just goes silent, indistinguishable from one left unused, so the duress cover (Scenario 3b) holds. New residual: the registry's plaintext `updatedAt` and its git history give a backend reader a day-level record of when each protected device was unlocked (see Scenario 8, "Last seen").)

**Previously updated:** 2026-09-22 (**Every wrap of the DEK is now bound to its slot, and key management needs the passphrase.** (1) **The vault row was unauthenticated, and the two passphrase slots were interchangeable.** Each wrap of the DEK was AES-GCM under its KEK with nothing saying which slot it belonged to, so anyone able to rewrite the `vault` row of a locked device (a seized disk that is later returned, or anything running in the page) could swap `dekWrappedByPass` and `wrappedDek2`: from then on the **real passphrase ran the secondary-passphrase re-init over the real content**, and the **secondary passphrase opened the real content as an ordinary unlock** — the exact inversion the coerced-unlock feature exists to prevent, at the cost of a row swap. Every wrap (slot 1, slot 2, each security key's, the remote-unlock key's) now carries its slot as AES-GCM additional data, so a wrap moved to another slot fails to open there: a swapped row reads as two wrong passphrases (counted toward the tripwire like any other), and nothing is re-keyed. Wraps written before this change still open from any slot and are rewritten bound the next time the app holds the KEK that opens them — slot 1 at the next passphrase unlock, a security key's at its next unlock, the remote-unlock wrap at its next use, slot 2 the next time the secondary passphrase is set or removed (or at a re-key). **Residual until then:** a secondary passphrase set before this date keeps an unbound slot 2, and with it the swap exposure for that one slot — set it again to close it (Scenario 3b says the same). (2) **`confirmCurrentPassphrase`**, the gate the security settings will stand behind: accepts exactly the main passphrase (the secondary one is refused like any other and reads the same), derives it as the lock screen does, and acts on nothing — no write, no failed-attempt count, no unlock-log entry, no tab signal; it needs an unlocked vault and withholds its answer if the vault locks mid-check. Removing a security key now requires an unlocked vault, which it did not. (3) **The DEK is no longer for life.** It was minted once when Paranoid Mode was enabled and never rotated: changing the passphrase, removing a security key, turning remote unlock off or revoking an approver only re-wrapped or dropped a *wrapper* of the same key, so anyone who ever held it — an old disk image plus the passphrase of that time, a security key since removed, a trusted device since revoked, a memory dump of an unlocked session — kept reading everything this device wrote afterwards, in any later image. A **re-key** (`rekeyVault`; Settings → Security, and the default when the passphrase is changed) mints a fresh DEK and rewrites every content row, the changelog and the vault row under it in one transaction (all crypto in memory first — the same shape as the secondary-passphrase re-init), with a new salt and Argon2id, the sync secrets carried over, slot 2 re-randomised (the secondary passphrase must be set again; the UI says so to everyone, whether or not one is in use), every security key dropped (each would need a touch to re-wrap; the count is reported), remote unlock re-wrapped under the same remote-unlock key (approvers unaffected — revoking one is `removeApprover`'s job, which rotates that key), the shared-blob cache dropped, and the safety backups replaced by one fresh copy under the new key. It needs the current passphrase (the secondary one is refused like any other wrong one, and neither counts nor logs), locks the other tabs first and reloads them after, ends this tab's sync session and shows a wait screen instead of the app meanwhile, and refuses if any row is unreadable with the current key or an enable/disable is still pending. Interrupted, it rolls back to the old key (tested). **This is post-compromise security, not forward secrecy** — what was copied stays readable to whoever holds the copy and its key; see the new §4 subsection. **Impact on prior conclusions:** Scenarios 2, 3 and 8 gain a recovery step after a suspected key exposure (before, the honest answer was "re-enable Paranoid Mode from scratch"); Scenario 3b's slot 2 is re-randomised by a re-key; nothing changes about what is encrypted, the wire format, or the lock/wipe flows. (4) **The gate is in front of every change to how the vault opens.** Adding or removing a security key, setting or removing the secondary passphrase, changing the failed-attempt wipe limit, turning Paranoid Mode off, and enrolling, removing or turning off remote-unlock approvers now ask for the passphrase (the change-passphrase form and the re-key have their own field), so an unlocked session left unattended — the screen-lock grace runs up to 60 minutes, doubled by Relaxed unlock — is no longer enough to add a way in or take a control down. The secondary passphrase does not pass the gate and reads like any wrong one. After removing a security key the app offers the re-key on the spot, with the passphrase just typed. Not gated, deliberately: locking, the panic wipe, the idle timers, the extras, the passphrase Check, Verify and exports. One side effect worth stating: a toast fired while the app shell is unmounted — the re-key swaps it for a wait screen — now waits up to 5 s for the next shell instead of being dropped; a toast older than that still is, so nothing from before a lock surfaces after the unlock. (5) **Changing the sync password now rotates the whole repository — it used to break the Shared Folder and leave half the repo under the old key.** The old flow derived a new key and force-pushed the snapshot and an empty changelog under it, and stopped: every Shared Folder blob on `gtd25-blobs` stayed under the old key, so **every shared file became unreadable on every device** (a data-loss bug, not only a rotation gap); the three tier backups stayed under the old key for up to a week; the force push itself wrote the old snapshot, under the old key, to the migration backup file; the device registry's MACs (derived from the old password and salt) stopped verifying, so approver discovery and invite verification broke until each device happened to republish; and the pre-rotation history stayed reachable until the monthly squash. `rotateSyncKey` (`src/sync/key-rotation.ts`) now runs behind the settings form's password change, after a confirmation that says other devices must have synced first: it syncs under the old key, pins the new salt and a verifier of the new key in `syncMeta` so a retry rotates to the same key and refuses a different password, rewrites every live shared blob under the new key as **one root commit** of the blob branch (dangling objects until its single ref update, so nothing changes if it dies before), then — the commit point — caches the new key, stores the new password and force-pushes the snapshot **without** the old-key migration copy; then deletes the migration backups, rewrites the three tiers, re-MACs this device's registry entry, squashes the default branch on the spot and forgets the pin. Interrupted anywhere, saving the same new password again completes it; a shared file neither key opens is kept and reported, never dropped. Every other device republishes its registry entry when it adopts the new password (the password prompt does it; approver devices also do it whenever the cached salt changes). **Impact on prior conclusions:** Scenario 7's "rotation is forward-secret only" was both wrong in its terminology and optimistic about its scope — it is post-compromise security (§4), and it now actually covers the repo; the honest limit is unchanged: a clone or proxy log taken before, and GitHub's own garbage-collection schedule for unreachable objects. Not in this change: the registry MAC key is still the same PBKDF2 output as the content key imported as HMAC — a key reuse across primitives that a later change should separate with its own versioning, since fixing it invalidates every entry at once. (6) **Smaller things a review of the same area turned up.** The app's OS notifications — nudges quote task titles — were closed only by the secondary-passphrase re-init; a lock and the panic wipe now close them too (the OS's own notification history stays out of reach, as Scenario 3b says). The "wipe this device" escape on the sync-password prompt deleted the database by hand — no retry marker, a hang behind a second tab, Cache Storage, sessionStorage and the service worker left behind — and is the panic wipe now. The Paranoid panel's *Download recovery backup* wrote a plaintext zip to Downloads without asking, the one export that did not go through the export dialog; it does now, encrypted by default, plaintext only by choice, which retires the "still plaintext by design" line in Scenario 2. And the raw Argon2id output is zeroed once it has been imported as the (non-extractable) KEK, instead of lingering in the heap.)

**Previously updated:** 2026-09-22 (**Turning Paranoid Mode on or off survives the tab dying — and the safety backups around it.** (1) **An enable interrupted mid-encryption left the device looking un-Paranoid over rows it could no longer read, and a second enable then destroyed them.** The flag (`localStorage`) was raised only after every row had been rewritten, so a tab killed during the migration reloaded with no lock screen: the app ran un-Paranoid, the rows already encrypted showed blank, the PAT/sync password were still plaintext in `localSettings`, and the pre-existing plaintext safety backups were never purged. The only way out the UI offered — enabling again — minted a new DEK over the saved vault, and the rows encrypted by the first attempt became permanently unreadable (reproduced in a test before the fix). Now the flag goes up right after the vault is saved and before any row is touched, so a dead tab comes back at the lock screen and the unlock resumes the whole enable (encryption, then the credential strip, then the backup purge); an enable refuses to replace an existing vault; and a boot-time reconcile makes the flag agree with the vault in both directions (a vault saved just before the flag, and a flag left behind by a disable that had already deleted the vault, which otherwise stranded the app at a lock screen no vault could answer). Verified in Chromium by killing the tab mid-migration over 1500 rows. **If you ever saw blank lists after enabling Paranoid Mode and enabled it again, the content encrypted by the first attempt is gone from that device** — recover it from sync or another device. (2) **Disabling left the encrypted safety backups behind under a destroyed key**: listed, unrestorable, with a misleading "unlock the vault" error. The disable now rewrites them as plaintext while the key still exists (the rest of the database goes plaintext in the same step). (3) **"Download" on a safety backup wrote a plaintext zip to Downloads, even from a Paranoid device**, without asking; it now goes through the export dialog — encrypted by default in Paranoid Mode, plaintext only by explicit choice.)

**Previously updated:** 2026-09-22 (**Checking the secondary passphrase without using it.** Settings → Security → *Secondary passphrase* gains a **Check** field: type a passphrase and it says whether it is the main one, the secondary one, or neither — derived exactly as the lock screen would (same salt + KDF, slot 1 then slot 2, no trimming) but **never acted on**: no unlock, no re-key, no write of any kind, no unlock-log entry, no failed-attempt count, no tab signal. It exists so the user can confirm the secondary passphrase still works (e.g. after a main-passphrase change) without destroying the real data on this device to find out. **Impact on prior conclusions (Scenario 3b):** the "no way to query whether a secondary passphrase is set" property **holds** — the answer needs the passphrase itself, and a wrong guess reads the same whether slot 2 is in use or garbage. **New residual:** anyone holding an *unlocked* session gets a guess oracle for the secondary passphrase that is **not rate-limited and not logged** (each guess costs one full Argon2id derivation — the same as a lock-screen attempt); the lock screen's failed-attempt tripwire does not apply because the vault is already open. Against coercion it changes nothing: the lock-screen path is untouched, and a lock during a check suppresses its answer so it never surfaces on the lock screen. Also new: `e2e` now greps the built `dist/` for telltale vocabulary on every run, instead of by hand.)

**Previously updated:** 2026-09-20 (**Archiving lists — one new plaintext field and a scheduled destructive action.** Lists of both types can now be archived: `taskList.archivedAt` (a timestamp, absent = active) joins `deletedAt` in the always-plaintext metadata set, on the wire and at rest. It is **not** content — the list's `name` stays encrypted — but a backend reader now learns *which* lists you archived and *when*, and can tell an archived list from a live one without the key, the same exposure `deletedAt` already had. The new part worth stating plainly: this plaintext field **drives an automated deletion**. At startup, any list archived more than 12 months ago is soft-deleted into the Trash (cascading to its tasks and subtasks, recorded in the changelog so the deletion syncs), and the existing 30-day purge then hard-deletes it. So an attacker with **write** access to the backend — already able to destroy data by flipping `deletedAt`, which is equally unauthenticated — gains a quieter variant: back-dating `archivedAt` makes the *victim's own device* delete the list at its next start. No new capability class (see Scenario 7's least-privilege PAT recommendation), and the 30-day Trash window plus local backups remain the recovery path. Nothing else moved: no change to key derivation, the lock/unlock flows, SYNC_VERSION, or what runs while locked, and the section's device-local collapsed/expanded flag is a single boolean in `localStorage` — no names, never synced.)

**Previously updated:** 2026-09-20 (**Paranoid Mode review — controls that were not actually armed, and metadata the doc said was hidden.** Contrasted every claim in this file against the code. (1) **Four controls promised something they were not delivering.** Shared-folder blobs escaped the "locked writes fail closed" guarantee: `sharedBlobs` is binary, so it is not a middleware-handled table, and the cache keyed off the live DEK and fell back to writing plaintext — a lock landing mid-download (the phone backgrounding the app is enough) wrote file bytes to disk unencrypted. Saving sync settings cleared the plaintext PAT that remote unlock/wipe needs while locked, silently disarming **remote wipe** while Settings still read "Enabled". The failed-attempt wipe read `?? 0` — disabled — on any vault enabled before the setting existed, while Settings showed it armed at 10. The system idle lock could be permanently inert, its whole start path inside a catch that returned a no-op, with the toggle still on. All four fixed; the attempt wipe now self-heals to the default and says so once. (2) **The remote-unlock ceremony left loose ends:** abandoning a request (you unlocked another way) kept the ephemeral session key K resident for the life of the page, across later locks, with the ceremony files still in the repo; the ACR-001 digest binding rejected swapped requests in **silence**, so an active substitution attack looked like a normal approval; and only the passphrase path logged failures, leaving the audit trail tamper-evident for one unlock method out of three. (3) **Approver revocation did not exist** — this file claimed it did. It does now, and it rotates the RUK; the honest limit is that a disk image taken *before* the removal stays openable. Fixing it surfaced a latent bug: the approver side discarded any re-issued invite, so any re-key silently failed to land. (4) **`fieldTimestamps` shipped in the clear**, naming the encrypted fields of every record and when each changed — which falsified two claims here. It is encrypted as of **SYNC_VERSION 7**; a device on an older build refuses to sync until it updates, and nothing is migrated or deleted. (5) A pre-release reliability pass on all of the above caught three more, now fixed: the **"update required" gate covered only reads**, so an un-updated device's Force push (or ZIP import, backup restore, or changelog compaction) would have overwritten a newer remote and deleted the changelog — the one path in this release that could have destroyed another device's data; the new clipboard `pagehide` flush **fired on every later pagehide**, wiping a clipboard the app never owned; and counting a failed *security-key* unlock toward the wipe was wrong, because an enrolled credential can return different PRF output after an authenticator reset or on another device holding the same synced passkey. (6) Smaller: decrypted bytes survived a lock in a 60s object URL and in the clipboard auto-clear's closure; the share stash's 24h TTL was only enforced while unlocked; toasts rendered above the privacy veil; mindmap rows that failed to decrypt came back with no label; `img-src` allowed any https host. (7) **This document was overstating protection** in three places, now corrected: the PAT and this device's identity private keys are plaintext at rest while remote features are enrolled (structural — a locked device must reach its mailbox), `localSettings`/`syncMeta`/`pomodoroSounds` have no at-rest encryption at all, and `starred`/list type/custom snooze were never listed as plaintext.)

**Previously updated:** 2026-09-10 (**Secondary passphrase reliability review — and locked writes now fail closed**: (1) **Changing the main passphrase silently disabled the secondary passphrase.** The re-wrap picked a fresh salt, so slot 2 (wrapped under a KEK from the old salt) could no longer open: the secondary passphrase then read as a *wrong* passphrase and counted toward the failed-attempt wipe — exactly at the moment of coercion, with nothing in the UI to notice (by design there is no "configured" flag). The re-wrap now keeps the vault's salt + KDF (only a legacy PBKDF2 vault still moves to Argon2id), and a secondary passphrase can no longer be set on a legacy vault, whose unlock-time KDF upgrade would orphan it the same way. **A secondary passphrase set before this fix on a device whose main passphrase was later changed, or whose vault was upgraded from PBKDF2, is dead and must be set again.** (2) **The re-init left traces outside its transaction**, now destroyed right after the commit: the encrypted safety backups (unreadable under the destroyed key, but listed with their dates and failing to restore — a tell), a share stashed while locked (plaintext, and offered by the share prompt right after the unlock), the diagnostics log (sync activity, remote file names), sync bookkeeping in `localStorage`, the real repo name, the device id stamped on every real change, the remote-unlock identity, unlock-log entries for methods the vault no longer has, and the app's OS notifications (nudges quote task titles). The decoy's shared files now describe their dummy bytes (size, `text/plain`) instead of a real size/type that no longer matches. A failed re-key is logged under a neutral label. (3) **Other tabs and in-flight work:** a secondary unlock now locks the other tabs before re-keying and reloads them once the swap is on disk; a lock arriving mid re-key can no longer copy undecrypted rows into the new vault; locking ends the sync session (the operation in flight is aborted before any further local write, cached credentials are dropped) and clears in-memory UI state that could name real content (search text, a pending nudge). A remote backup already waiting out its random delay when Paranoid Mode is enabled — or the vault locks, or is re-keyed — re-checks before reading and pushing, instead of pushing whatever the device holds by then over the real remote backups. Rows the vault could not decrypt are no longer offered as merge suggestions (they all read "⚠︎ unreadable", looked like duplicates, and merging would have destroyed a row still recoverable by re-syncing). (4) **Locked writes fail closed — affects every Paranoid device, not only the secondary passphrase.** The at-rest middleware passed writes through untouched when it had no key, and the sync layer's pre-encryption also returned rows as-is without one; a sync still running when the vault locked could therefore write real remote content to IndexedDB **in plaintext**. With Paranoid Mode on and the vault locked, a write that would store plaintext content is now refused (deletes, already-encrypted rows and the disable migration's explicit bypass still pass). This closes a hole in Scenario 2's "content encrypted at rest" for the window between a lock and the end of an in-flight sync. (5) **The sync-password prompt stored the password in plaintext `localSettings` even on a Paranoid device** (and looked for the PAT there, where a Paranoid device never keeps it, so the prompt could not verify on such a device); it now stores the password in the vault like Settings → Sync does. See Scenarios 1 and 3b. Earlier 2026-07-29 — **Share into a locked vault — the hold is now visible, presence-only**: a share received while Paranoid Mode is **locked** was already stashed by the service worker and filed only after unlock, but the lock screen said nothing about it, so sharing into a locked app looked like it had silently failed. The lock screen now shows a **content-free** notice that a share is being held: it reads the stash's **timestamp only** — never title, text, url or filenames — so nothing shared is rendered before the vault is open, and it probes with `caches.has` so no cache is created on a device that never received a share. **Nothing changed about what is stored, where, or for how long:** the plaintext Cache-Storage stash, its 24h TTL + unlocked-start sweep (ACR-017) and the SW stash caps (ACR-018) are exactly as before, and the destination prompt still resumes on the next unlocked mount whichever unlock path (passphrase, security key, remote unlock) was used — a prompt interrupted by an idle re-lock also returns after the next unlock. **New, small disclosure:** someone holding the locked device can now see *that* something was shared into it (never what) — the same class of content-free signal as the locked unlock-nudge. Earlier 2026-07-27 — **Reliability pass — data-loss guard, encrypted safety backups, clock-skew detection**: (1) the "remote has a snapshot but no changelog" branch adopted the remote **without checking whether this device had data**, clearing the local tables and the pending changelog — silent loss of unpushed work whenever `gtd25-changelog.json` was missing (deleted, restored repo, interrupted setup). It now refuses and reports, changing nothing on either side. (2) The device-local safety copy is now taken **before every destructive path** (adopt-remote, restore, import), covers **mindmaps**, and on a **Paranoid device is created and encrypted** with the at-rest key instead of skipped — see Scenario 1 for what that second at-rest copy costs. Failures to write it are recorded instead of a console warning. (3) Every merge is LWW on the writer's `Date.now()`, with **no defence against a wrong device clock**: a device running ahead won every field comparison and silently dropped other devices' edits. The `Date` header of each GitHub response is now compared against the local clock; past 5 minutes it records a diagnostic and warns once per session. Stamps are NOT rewritten — that would break convergence. (4) A schema upgrade by another tab left this tab's database closed and every query failing with only a console warning; it now says so and offers a reload. Also today: **Multi-tab: locking is now app-wide**: the DEK is a per-context module variable, so locking (hotkey, idle timeout, lock-when-hidden) used to drop it **only in the tab that ran it** — a second forgotten tab stayed unlocked and readable with its own idle timer. A same-origin `BroadcastChannel` now propagates lock and wipe to every tab; it carries **signals only**, never key material, and has **no unlock signal by design**, so every message can only reduce access. A wipe additionally makes other tabs reload, closing the IndexedDB connections that block the deletion. Separately, `syncNow` now takes a cross-tab **Web Lock** so two tabs can't push the same pending changelog entries at once (never corrupting — entries are id-keyed and idempotent — but it burned API calls and tripped the 409 retry). See the LOCKED and panic-wipe entries in Scenario 3. Also today: **Capture protocol handler + capture link validation**: the manifest registers `web+gtd:` so the desktop bookmarklet can launch the installed app (Chrome refuses to capture `window.open` into an app window, which is why link handling alone did nothing). The payload lands in `?protocol=`, goes through the same sanitiser as `?capture` and is scrubbed from the address bar on the same ACR-004 path; no new capability, since any site could already navigate to `?capture`, though a link can now surface the app window and the browser gates the first protocol launch behind a permission dialog. Hardened while there: a captured `url` is stored as a task link **only if it is http(s)** — `javascript:`/`data:` values are dropped at capture time rather than trusting the render-time href sanitiser alone. Also today: **Privacy screen retimed — background-only, half the remaining idle**: the blur veil no longer raises the instant the app backgrounds, nor when it merely sits idle in the foreground. It now needs **both**: the app in the background (hidden tab or unfocused window) **and** half of the time that was still left before the auto-lock burned away. Net effect on posture — a foreground-but-unattended screen is **no longer covered**, and the delayed veil **cannot blank mobile task-switcher previews** (that snapshot is taken as you leave); a new device-local sub-setting, **"blur the moment it goes to the background"** (default off), restores both the old timing and the blanked preview. Dismissing while still in the background now restarts the countdown, closing a hole the retiming would otherwise open (one mouse move over an unfocused window would have disabled the veil indefinitely). Nothing about the auto-lock, the DEK, or what is stored changes — the veil was and remains deterrence over a DOM that still holds plaintext. See the Privacy screen entry in Scenario 3 for the full statement. Also today: **Mindmap outline import — tolerant parser + clipboard read**: the "Import outline" parser now accepts real chatbot markdown (`#`/`##` hierarchy, `-`/`*`/`+`/`1.` markers, `---` rules, tab- or space-indented outlines with no bullets). Still a **pure string parser** — no eval, no DOM, no network — under the same 2 MB / 2000-node / 1000-char caps, and the imported text lands in the same encrypted `mindmaps`/`mindmapNodes` tables as hand-typed nodes. Two posture-relevant details: (1) the indent scan is hand-rolled instead of `/^[ \t]*-\s/`, removing a **quadratic-backtracking (ReDoS) path** that a pasted megabyte of leading whitespace could have triggered — a local self-DoS only, now linear; (2) the dialog gains a **"Paste from clipboard"** button (`navigator.clipboard.readText()`, explicit user gesture, never auto-read on open) — the same clipboard-read capability Quick Capture and the Shared Folder already use, so no new permission class; failures are recorded in the redacted diagnostics log as `mindmapImport.clipboardRead` with no clipboard content. Same day, the device-local `gtd25-mindmap-ui` key gains **one boolean** — whether new maps start with smart colouring on — alongside the collapse ids and colour presets already documented there; no content, same panic-wipe sweep. Previously (2026-07-24): **Redact-mode coverage fix + unlock-audit alert**: (1) redact mode flagged the app-shell `<div>`, so its CSS rule could never reach top-layer dialogs, portalled menus or the drag ghost (browser-verified `filter: none`), and the always-visible reminder strips were never tagged at all — the flag moved to `<body>` and the sweep widened from 10 to ~40 components; residuals (native tooltips, focused fields) noted in the Redact-mode entry. (2) Failed unlock attempts since the last successful unlock now raise an **acknowledgeable dialog** instead of an auto-dismissing toast, listing each attempt's time and method; a clean unlock stays a quiet toast. Neither changes what is stored, synced or logged — the unlock log itself is unchanged. Earlier today: **CSP + Argon2id incident fix, persistent diagnostics, sync-key self-heal, image preview/copy**: (1) `script-src` gains **`'wasm-unsafe-eval'`** — WebAssembly-only eval, required by the Argon2id KDF; since ACR-016 (2026-06-09) every argon2 path had been throwing in production (secondary-passphrase setup broken, vaults upgraded to Argon2id during 06-05→09 unable to passphrase-unlock, the PBKDF2→Argon2id upgrade rejecting successful unlocks — now fail-safe and recorded). See the TCB section for the residual. (2) The **diagnostics log persists** in redacted plaintext localStorage, capped 100 entries / 7 days, swept by panic-wipe. (3) The **sync-key cache expiry keeps the salt** (public material) so the key re-derives on demand from the stored password — blob operations between syncs no longer fail with NO_SYNC_KEY after the 5/30-minute cache drop; the key-at-rest posture is unchanged. (4) Shared Folder **images preview in-page** (object URL, revoked on close) with **Copy** routed through the clipboard-hygiene wrapper, so the Paranoid auto-clear extra applies to image copies like text. Also today: **Web Share Target — destination prompt**: shared content is no longer auto-routed (files → Shared Folder, text → Inbox); the app now **asks the user** whether to file the share as an **Inbox task** or into the **Shared Folder**. A shared file's bytes always land in the E2E-encrypted Shared Folder — choosing Inbox additionally creates a task pointing at the file — so **no new plaintext-at-rest surface** is introduced; both destinations were already encrypted stores. The plaintext Cache-Storage stash now also waits for the **user's answer**: an unanswered or postponed prompt keeps the stash for the next unlocked start, **within the same 24h TTL + ACR-017 sweep** — the worst-case plaintext window is unchanged. No change to cryptography, the wire format, the SW stash caps (ACR-018), or what runs while the vault is locked. Earlier 2026-07-23: **Web Share Target file save — startup race fix**: sharing a photo/file into the app on Android could fail with "Failed to add shared file" because the share-target **consume runs at app startup**, before the async initial sync has derived+cached the sync key — and saving a Shared Folder file uploads its blob **through sync**, so `uploadSharedBlob` threw `NoSyncKeyError`/"Sync is not configured". The consume now **waits for sync readiness** (`canUploadSharedBlob` = credentials present + sync key cached) before saving files, and if sync never comes up (offline) it **keeps the stash and defers the whole payload** to the next unlocked start rather than dropping the file. **Security note:** this can keep the plaintext Cache-Storage stash across app opens until a successful consume, but **within the same 24h TTL + ACR-017 sweep** — the worst-case plaintext window is **unchanged**. No change to cryptography, the wire format, or what runs while the vault is locked. See "Web Share Target". Earlier 2026-07-23: **Mindmap smart colouring (opt-in, per map)**: a toolbar toggle that, while on, auto-colours nodes **at creation time** — each direct child of the root opens a new **branch** with its own colour, and everything created below a branch **inherits** the branch's colour, so each branch off the root reads as one colour. First branches reuse the five **theme-aware presets**; once those run out, overflow branches get **synthesised fixed-hex** colours (golden-angle hue rotation for non-repeating spread) — the same class as the user's saved custom palettes (validated `#rrggbb`, **do not adapt to dark mode**). New **encrypted** field `mindmap.smartColoring` (a boolean, added to `SENSITIVE_FIELDS.mindmap`; **no SYNC_VERSION bump** — additive + per-field LWW, same reasoning as `mindmap.background` and the node-formatting fields, including the transitional "an old build re-uploads it as plaintext until updated" residual — here only a boolean, never a name/label). The colours themselves are the **existing** per-node formatting fields, already encrypted and validated on write and render, so smart colouring adds **no new render surface**. No change to cryptography, key handling, storage, the wire format, or the lock/wipe flows. See "What is encrypted vs. always plaintext" → Mindmaps. Earlier 2026-07-22: **Paranoid extra: secondary passphrase / coerced-unlock re-init (opt-in)**: an optional second passphrase that, entered at the lock screen, looks like a normal unlock but atomically re-keys the device to **placeholder content** (structure — ids/refs/order/status/timestamps — preserved, all sensitive text replaced), drops sync credentials, and makes the secondary passphrase the device's real one (the original stops working). LUKS-style **two-slot** vault (slot 2 ALWAYS present, garbage when unused, so its presence signals nothing); re-init is a **single rolled-back-on-failure transaction** — tests assert no real-content marker survives anywhere and that an aborted run leaves the real vault intact. Deniability rests on uniform slot 2 + no stored flag + logged as a plain passphrase unlock; the shipped bundle avoids telltale vocabulary (verified — 0 “duress”/“decoy” strings in `dist`). Honest residuals: destructive on-device (recover via another device/repo), NOT forensic-proof (IndexedDB free-page ciphertext; a pre-coercion image can diff), and mild consistency tells. New Scenario 3b. Earlier 2026-07-22: **Paranoid extra: auto-clear clipboard (opt-in)**: wipe the clipboard 10–300 s after copying app content (outline/PNG/diagnostics) — **partial** mitigation, documented: can't touch OS clipboard history, needs focus to write (retries on next focus), and only compares-before-wiping when `clipboard-read` is already granted (never prompts), else clears blind. `paranoidClipboardClear*`, default off. See Scenario 3. Earlier 2026-07-22: **Paranoid extra: unlock audit trail (opt-in)**: device-local, never-synced log (≤50) of unlock method/success/time, shown post-unlock as “Last unlock … · N failed attempts since” for tamper-evidence — same plaintext class as `failedUnlockAttempts`/`unlockHistory`; a future duress unlock logs as a plain passphrase success. `paranoidUnlockLogEnabled`/`unlockLog`, default off. See Scenario 3. Earlier 2026-07-22: **Paranoid extra: redact mode (opt-in)**: sidebar eye button + Ctrl/Cmd+Shift+H blur all content-bearing elements (`data-redact` sweep), revealing only the hovered/focused one — shoulder-surfing deterrence for working in public; active flag in localStorage `gtd25-redacted` (boolean, no content, panic-wipe-swept); **deterrence only** — DOM still holds plaintext, storage/sync unchanged. Earlier 2026-07-22: **Paranoid extra: instant-lock hotkey (opt-in)**: Ctrl/Cmd+Shift+L locks the vault from anywhere, including inputs (`paranoidLockHotkeyEnabled`, device-local, default off) — strictly shrinks the unlocked window. Earlier 2026-07-22: **Paranoid extra: lock when hidden (opt-in)**: lock the vault after the tab has been hidden for 0–300 s (0 = the instant it hides) — covers tab switches, which the Chromium-only IdleDetector path never sees; background timer throttling makes non-zero delays “at least N seconds” (documented). Strictly shrinks the unlocked window; device-local `paranoidBackgroundLock*`, default off. See Scenario 3. Earlier 2026-07-22: **Paranoid extra: privacy screen (opt-in)**: while unlocked, an optional full-app **blur veil** raises on tab-background or once **50% of the idle window** passes without interaction, and drops on movement/keypress/focus (dismissal counts as real interaction and re-arms the idle timer; pointer movement is observed **only while the veil is up**, so ACR-002 — only real interaction defers the re-lock — keeps its shape). Narrows shoulder-surfing and task-switcher-preview exposure during the run-up to auto-lock; explicitly **deterrence, not cryptography** (plaintext stays in the DOM; memory capture unaffected; the DEK still drops only at the real auto-lock). Device-local toggle `paranoidPrivacyOverlayEnabled`, default off. See Scenario 3. Earlier 2026-07-22: **Downloadable safety backups**: the boot-time device-local safety backups (localStorage, **never created under Paranoid**) gained a **Download** button beside the existing Restore — it repackages the backup into the standard **unencrypted** backup zip so another device can import it. No new data is created or retained: the same plaintext already sits in this device's localStorage, and the exposure class is identical to the existing plain "Export" (**plaintext task content leaving the device** in a file the user then controls). The zip carries lists/tasks/subtasks only — mindmaps are **absent, not empty**, which the importer reads as "keep this device's mindmaps". Earlier 2026-07-22: **Mindmap image export + canvas background + saved presets**: maps can now be exported as **PNG/SVG** or **copied to the clipboard as PNG** — built client-side from the layout into a standalone SVG (real `<text>`, every label **XML-escaped**, colours resolved to literals, no network and no third-party rasteriser); the honest residual is the one inherent to any export: **plaintext content leaves the encrypted store** into a file or the system clipboard, same class as the existing markdown-outline export. New **encrypted** field `mindmap.background` (the canvas colour, `#rrggbb`, validated on write; added to `SENSITIVE_FIELDS`, no SYNC_VERSION bump — additive + per-field merge, same reasoning as the node formatting fields below). New device-local **saved colour presets** in the existing `gtd25-mindmap-ui` localStorage key (a name + three hex colours — the only user-typed text in that key); applying one writes **literal colours onto the node**, so the preset list is an authoring shortcut and never a rendering dependency. Earlier 2026-07-22: **Mindmap node formatting**: nodes gain an optional **shape** (rounded rect / circle / decision diamond) and **colours** — five theme-aware presets plus an advanced per-part picker (background / text / border) — set from a format bar that appears while a node is selected. **Five new fields on `mindmapNode`** (`shape`, `palette`, `colorBg`, `colorFg`, `colorBorder`), all added to `SENSITIVE_FIELDS` so they are **encrypted** on the wire and at rest (a colour scheme is content). **No SYNC_VERSION bump** (still 6): the fields are additive and merge per-field, so an older device cannot clobber them — the accepted transitional residual is that an **old build may re-upload the formatting fields as plaintext** (shape name / preset id / hex colour, never the label) until it updates. **New render surface, closed by construction:** colours reach a `style` attribute, so `palette` is restricted to a **known preset id** and colours to `#rrggbb`, validated **both on write and on render** — corrupt/hostile values from sync or import fall back to the default look. Presets are stored as **ids, not literal colours** (theme-aware, and nothing user-controlled is interpolated into a CSS variable name). No change to cryptography, key handling, storage locations, or lock/wipe flows. See "What is encrypted vs. always plaintext" → Mindmaps. Earlier 2026-07-21: **Mindmaps**: new section — hierarchical node maps organized in nested folders, stored as three new synced entity types (`mindmapFolders`/`mindmaps`/`mindmapNodes`) that ride the existing changelog + field-level-LWW sync (**SYNC_VERSION 5→6**, additive; older devices hit the "Update required" gate). **Posture:** folder/map **names** and node **labels** are the only content fields and are **encrypted** (`SENSITIVE_FIELDS` + Paranoid at-rest middleware coverage for the three new tables); **structure is plaintext metadata** (`mapId`/`parentId`/`folderId`/`order`/timestamps — same class as `task.listId`) so trees merge without decrypting. **New accepted residual:** a backend reader learns each map's node count/depth/fan-out/edit cadence and the folder topology (an incremental sharpening of the existing structure-leak class — never names or labels). **New rendering surface:** labels support a markdown subset rendered by a custom parser that emits **React elements only** (no innerHTML; `href`s validated to http/https), so stored-label markup injection is excluded by construction. **New import surface:** markdown-outline import is a pure string parser with node/label caps; ZIP import gains the same validation under the existing ACR-011 bounds. Device-local collapse state lives in localStorage `gtd25-mindmap-ui` as opaque ids (wiped by panic-wipe's `gtd25-*` sweep and Wipe All Data). Trash/purge/backup/export flows cover the new tables like tasks. See "What is encrypted vs. always plaintext" → Mindmaps. Earlier 2026-06-24: **Local de-duplication / merge (per-list, client-side)**: new feature that detects near-duplicate tasks/follow-ups *within a single list* (a **local lexical** title comparison — normalize + token Jaccard + character-bigram Dice; titles are compared **in memory only**, nothing leaves the device) and, on user confirmation in a review modal, **merges** the chosen entries into one survivor — folding in the others' `description`, `link`/`links`, and `discussionLog`, re-parenting subtasks, and **soft-deleting** the sources. **No security-posture change:** merge runs **entirely client-side** (no new network surface); it only ever combines content that already lives in the **encrypted** task/subtask fields (`SENSITIVE_FIELDS` — title/description/link/linkTitle/links/discussionLog), so it introduces **no new plaintext or at-rest exposure**; the only additions are local `DEDUPE_*` tunables (constants) — **no new persisted or synced fields**, and the suggestion-dismissal state is in-memory/per-session. **Reversible:** sources are soft-deleted (recoverable from Trash, plus an Undo toast that restores the survivor's pre-merge row, un-deletes the sources, and re-parents subtasks). **Concurrent-edit convergence:** survivor fields carry per-field timestamps (LWW) and `discussionLog` keeps using the existing **id-keyed union** merge, so a concurrent edit on another device cannot silently lose merged history — the residual is the standard one already documented (a concurrently-edited source can resurface from Trash via field-level merge; a single deleted discussion entry can be resurrected by a device still carrying it). Detection is skipped for lists larger than `DEDUPE_MAX_ITEMS` (bounded O(n²) cost). See "What is encrypted vs. always plaintext" and Scenarios 1/7. Earlier 2026-06-16: **Relaxed unlock — evaluation window 24 h → 36 h**: the trailing window over which re-unlocks accumulate the +10%/unlock multiplier (and over which `unlockHistory` is retained) widened from 24 h to 36 h. Net effect: a busy stretch's elevated multiplier lingers ~50% longer and reaches the cap more easily. **Worst case unchanged** — the ×2 cap, the absolute caps (idle 240 min, grace 60 min), the OS system-idle base threshold, and all wipe/lock paths are untouched; this is bounded convenience only. `unlockHistory` is now pruned to 36 h (same low-sensitivity, device-local, never-synced plaintext class). See **Scenario 3**. Earlier 2026-06-15: **Relaxed unlock (adaptive auto-lock)**: opt-in toggle (default **off**) that multiplies the **in-app idle auto-lock** and the **screen-lock grace** by a factor scaling with recent unlock frequency — **+10% per unlock beyond the first in the last 36 h, hard-capped at ×2** (`relaxedUnlockEnabled`) — to cut the number of daily security-key/trusted-device unlocks for heavy users. **Bounded by design:** never exceeds 2× the user's configured values (and the existing absolute caps: idle 240 min, grace 60 min); the **OS system-idle threshold stays at the base value** (the true-absence safety net — it also can't be live-adjusted without resetting OS idle detection), and **failed-attempt wipe, panic/remote wipe, manual lock, and ACR-002 (only real interaction re-arms) are all unchanged**. The multiplier is applied at runtime to the in-memory idle window (the next interaction re-arms it; never re-armed on a tick, which would prevent locking) and read live at screen-lock time for the grace. New device-local **`unlockHistory`** (unlock timestamps, pruned to 36 h, **never synced**, recorded only while enabled) — same plaintext class as `lastNudgeAt`; reveals unlock cadence to a seized-device reader (low sensitivity). **Honest residual:** this cannot improve the worst case — while enabled, the worst-case unlocked window during active use rises to ≤2× the configured idle/grace; enabling it authorizes that. See **Scenario 3** and Recommendation 5. Earlier 2026-06-15: **Configurable screen-lock grace**: the optional post-screen-lock app-lock grace (System idle lock → "Delay GTD25 lock after a brief screen lock") is now a user-set duration — device-local `paranoidSystemLockGraceMinutes`, clamped **1–60 min**, default **unchanged at 10** — instead of a fixed 10 minutes. Pure timing/UI knob: **no change** to cryptography, key handling, what is encrypted, storage, or the wire format; the value is device-local (not synced), exactly like its sibling enable flag. **Security note:** a larger grace **widens the window** in which the DEK stays resident in browser memory after the OS screen locks — the in-app idle timer and the system-idle→immediate-lock path are unchanged, and an enrolled remote wipe still fires while unlocked. Existing users' behavior is identical until they change the value. See **Scenario 3** and Recommendation 5. Earlier 2026-06-12: **Shared Folder clipboard paste (confirm-before-upload)**: Ctrl+V in the Shared Folder view now classifies clipboard content — files/screenshots via `clipboardData.files`, full-string http(s) URLs as links, other text as snippets — and shows a preview dialog before uploading through the existing encrypted item APIs (quota, `SENSITIVE_FIELDS` metadata encryption, blob encryption all unchanged). Replaces the previous silent-upload paste. No new persistence or wire format: pasted bytes stay **in memory** until approval (no plaintext stash, unlike the share-target path), and the image-preview object URL is revoked on close. Residuals: clipboard content is rendered on screen pre-approval (user-initiated paste; shoulder-surfing class), and a paste auto-takeover means sensitive clipboard text could be displayed unexpectedly — bounded by requiring the folder view to be open, vault unlocked, and focus outside any text field. Earlier 2026-06-12: **ACR-014 v3 — strength gate recalibrated to a realistic adversary (deliberate loosening) + GitHub Sync gate bypass closed**: the enforced floor for new secrets drops from frontier-cluster-resistant to professional-farm-resistant — the assumed offline attacker changes from a ~100,000-GPU cluster (~10⁹ PBKDF2 / ~10⁸ Argon2id guess/s) to a dedicated ~1,000-GPU professional farm for a full year (~10⁷ / ~10⁶ guess/s), an adversary class this document's scenarios actually posit. Required entropy at the unchanged ">1 year average crack" bar: sync ~55.8→**~49.2 bits**, vault ~52.5→**~45.8 bits** — practical effect: **4 random diceware words now pass both gates** (previously failed both) while 1–3 words, patterned, blacklisted, and repeated-character secrets still fail; estimator design, no-composition policy, and blacklist unchanged. Honest residuals: secrets accepted at the new floor resist the assumed farm for ~7+ years (sync) but NOT a nation-state cluster (explicit non-goal, documented), and backend ciphertext can be harvested now and cracked later on future hardware — the doc now says to prefer margin above the gate. Also closed: the **GitHub Sync settings form set/changed the sync password with no strength gate at all** (ACR-014 was bypassable there); it now enforces the same gate and shows the live strength bar. Earlier 2026-06-12: **reliability review: wipe completion guarantee + corrupt-vault unlock honesty**: from a dedicated reliability/resilience review. (1) **Wipe convergence** — panic/failed-attempt wipe previously treated a BLOCKED IndexedDB deletion (second tab holding the DB) as done and reloaded, which could leave all encrypted data behind with localStorage/SW cleared; it now arms a `gtd25-wipe-pending` marker cleared only on confirmed deletion, retried on every boot before the app reopens the DB — strengthens the wipe scenarios' "wipe actually ran" assumption (pre-imaging caveat unchanged). (2) **Failed-attempt fairness fix** — a corrupt secrets blob or a failed migration resume after a PASSED verifier no longer increments `failedUnlockAttempts`: previously a corrupted vault could burn attempts and ultimately trip the **failed-attempt wipe with the correct passphrase**; the lock screen now tells corrupt-vault/resume failures apart from a wrong passphrase. Wipe-threshold security is unaffected: wrong credentials count exactly as before (ACR-009 serialization unchanged). Also: remote-unlock requester expiry now deletes a late approval response file (dead ciphertext hygiene, ACR-006 unchanged), and periodic maintenance loops (recurring check, focus tick, approver poll) tag persistent failures into diagnostics instead of failing silently. Earlier 2026-06-12: **password-field reveal toggles**: every secret input (vault passphrase incl. the lock screen, PAT, sync password, export/import passphrases) gained the standard eye toggle to show/hide the typed value — user-initiated, display-only React state, never persisted; no change to key handling, lock flows, or what is stored; the added shoulder-surfing exposure requires a deliberate tap and is accepted (the Paranoid randomized on-screen keyboard path is unchanged). Also 2026-06-12: **"Wipe All Data" typed-confirmation gate + honest recoverability copy**: the sync-wide "Wipe All Data" action (Settings → Backups) is now gated behind typing `yes` into the confirm dialog — pure anti-accident UI friction; no change to cryptography, storage, the wire format, or what the wipe deletes. Its in-app copy was also corrected: it previously claimed the wipe "cannot be undone" and "deletes all tasks locally and remotely", while **by design** the encrypted tier backups (`gtd25-backup-{hourly,daily,weekly}.json`) are untouched, a fresh pre-wipe `gtd25-snapshot-v<ver>.backup.json` is written precisely so the wipe *can* be undone, and prior snapshots persist in default-branch git history until the ~monthly squash (all already documented below — see "Default-branch history is also bounded" and the "Backup retention caveat"). The dialog now states that encrypted remote backups are kept (or, with sync off, that the wipe is genuinely unrecoverable). Conclusion impact: nothing weakened; this closes a UI-vs-reality gap where a user could believe a wipe destroyed remote copies that in fact remain restorable — and remain readable to a Scenario 7 repo reader holding the sync password. Earlier 2026-06-11: **Paranoid Mode traffic discretion (anti-fingerprinting)**: Paranoid devices now reduce how much their sync traffic *stands out* to a TLS-intercepting proxy / monitoring security team (distinct from confidentiality, which is unchanged) — (1) **commit messages are neutralized** to a generic `"update"` so the `"gtd25 sync: …"` brand no longer appears in PUT/DELETE/commit bodies (messages are write-only — no functional effect); (2) **every poll interval is jittered ±30%** so the cadence is no longer a fixed-period beacon; (3) the **idle poll is gated behind a conditional GET** so the steady state is bodyless `304`s instead of full-body pulls. Non-paranoid devices are byte-for-byte unchanged. **Residuals (explicitly unchanged):** URL **paths** + blob branch still carry the `gtd25` brand (a filename/branch rename is a deferred backend migration), the inherent "regular encrypted blobs to a personal repo" **DLP shape** can't be made innocent against a competent analyst, and the **PAT/repo/metadata** exposures of Scenario 4 are unchanged; the only robust mitigation on a genuinely hostile network is **not syncing there**. See **Scenario 4**. Earlier 2026-06-11: **remote-unlock Approve cooldown 3s→2s**: the deliberate delay before the Approve button on the trusted device's remote-unlock prompt becomes clickable was reduced from 3 to 2 seconds. UI-friction tweak only — the ceremony's security still rests on the verification-code match, the never-approve-unsolicited rule and the request-digest binding (ACR-001), none of which change; marginally less forced reading time before approval, accepted. Earlier 2026-06-10: **discussionLog merge hardened — data-loss risk closed**: the follow-up discussion history is now merged as a **union by entry id** (per-entry newer-wins on collisions) instead of whole-field LWW, so concurrent appends/edits on two devices no longer silently drop one device's entries — this closes the data-loss residual previously documented in "What is encrypted vs. always plaintext". New, strictly smaller residuals: a concurrent **deletion** of a single entry can be resurrected by a device still carrying it, and a merged array may not propagate until the topic is next edited. No change to cryptography or the wire format (the array stays encrypted as a unit; merge runs post-decryption). Earlier 2026-06-10: **'working' status removed**: the legacy 'working' task/subtask status value and its machinery (working banner, "Next up" suggestion, Work buttons/shortcuts) were removed — superseded by Focus Mode. Legacy rows are normalized to 'todo' by a one-time local migration that syncs like any edit, plus normalization at every sync/import ingestion point (**SYNC_VERSION 4→5**; older devices hit the existing "Update required" gate until updated). No change to cryptography, key handling, or the wire format; if anything, a backend reader loses the live "which one task is being worked right now" status signal (the coarser `workedAt` timestamp remains). Earlier 2026-06-10: **Focus Mode**: new default view showing a strict 2-3 task daily commitment set. Adds **one plaintext metadata field**, `task.focusedAt` (timestamp, same class as `workedAt` — NOT in `SENSITIVE_FIELDS`), and a device-local `lastFocusRefillDay` on `localSettings` (never synced). No change to cryptography, key handling, lock flows, or the wire format. Residual: a backend reader additionally learns **which ~3 task ids are currently in focus** and the daily refill cadence — an incremental sharpening of the existing status/timestamp metadata leak, accepted. Earlier 2026-06-10: **ACR-014 strength gate v2 + live strength bar**: choosing a vault passphrase or sync password now shows a **live segmented strength bar**, and the submit gate passes only when the estimated **average offline crack time exceeds one year** at this document's own attacker rates (~55.8 bits for the sync password at PBKDF2 ~10⁹ guess/s; ~52.5 bits for the vault passphrase at Argon2id ~10⁸ guess/s). Entropy = min(charset estimate with repeat discount, word-structure estimate at 12.9 bits/word); the previous **composition rules are removed** — a long lowercase-only passphrase passes, while one or two dictionary-style words fail with an actionable hint; the common-password blacklist still hard-fails. Net effect: *stricter* on patterned secrets ("Password1!" now fails) and *fairer* to long passphrases. Residual: word detection is structural (no dictionary), so a rare or leet-mangled single word can be overrated — see "brute-force economics". Earlier 2026-06-09: **Codex AppSec remediation verified + ACR-001 fully closed** — an independent re-review confirmed all 16 audit findings fixed or accepted-and-documented (per-finding verification notes now in `codex_appsec_review.md`); the last open ACR-001 recommendation is implemented — the approver **signs the request digest into the unlock response** and the requester **rejects any response not bound to its own pending request's digest**, making the approval ceremony end-to-end bound to the verified request; the follow-up review's two new P3 findings on the share-target stash lifecycle are **fixed**: the plaintext stash is now **swept on every unlocked start** (consumed if fresh, **purged after a 24h TTL**) and cleared on the error path, so a lost `?shareTarget` redirect can no longer orphan it indefinitely (**ACR-017**); and the SW **caps stashed shares** (≤ 20 files, ≤ 30 MB per file/aggregate, skipped files surfaced) so a mis-share can't exhaust the origin's storage quota (**ACR-018**) — see "Web Share Target" below. Earlier 2026-06-09: **Web Share Target moved to POST/multipart** so Android can share **files** in — files land in the E2E-encrypted **Shared Folder**, text/links in the **Inbox**; shared content now travels in the POST **body, not the URL** (removes the GET-in-query leak), with a transient plaintext Cache-Storage stash as the documented residual. Earlier 2026-06-09: **second batch of Codex AppSec hardening (ACR-005–016)**: entity ciphertext is now AES-GCM **bound to its record (type:id) via AAD** so it can't be relocated across records — residual anti-replay/rollback documented (ACR-005); remote-unlock **requester-side TTL** wipes the in-RAM key + stale request on expiry (ACR-006); **approver invites are signed and verified against the MAC-authenticated registry** so a PAT-only writer can't register an approver bond (ACR-007); failed unlock no longer leaves the DEK resident (ACR-008) and the **attempt counter is serialized** against the latest persisted vault (ACR-009); **Pomodoro/sound-preset names documented as plaintext metadata** (ACR-010); **import resource limits** on ZIP/sound archives (ACR-011); the **security-key affordance self-heals from vault metadata** if the localStorage cache is cleared (ACR-012); the unsigned **pending wipe status is labelled advisory** while confirmed stays signed (ACR-013); a **weak-secret gate** blocks clearly-weak passphrases/sync passwords (ACR-014); **diagnostics scrub tokens/share-target/secret blobs** (ACR-015); and a **Trusted Computing Base section + production CSP** were added (ACR-016). Earlier 2026-06-09: **hardening from the Codex AppSec review**: the Paranoid idle re-lock is now re-armed **only by real user interaction** — background DEK access (recurring checks, liveQuery, sync) no longer keeps the vault unlocked (ACR-002); WebAuthn enrollment **no longer logs PRF output bytes or the salt** to the console (ACR-003); and the GET Web Share Target's query string is **redacted from service-worker logs and scrubbed from the URL before any async work** so shared content does not linger (ACR-004). Earlier 2026-06-09: **remote-unlock approval is now bound to the exact verified+displayed request** — the approver re-verifies the requester signature and requires a canonical request digest match before sealing RUK, closing the ACR-001 request-swap window where a backend/PAT writer could redirect RUK to attacker-controlled key material after the verification code was shown. Earlier 2026-06-09: the sync repo's **default branch is now also periodically history-squashed** (~monthly, content-preserving orphan commit + force-update) to bound git-history growth from per-sync JSON commits; CAS-guarded, transparent to the app's content-SHA concurrency and other devices, recovery via the preserved remote backup files. Earlier 2026-06-09: Shared Folder blobs live on a dedicated orphan branch `gtd25-blobs` that is periodically **history-squashed** (single orphan commit + force-update) to purge deleted files so the sync repo stops growing; and GitHub GCs the freed bytes on its own schedule; wipe empties the branch. Earlier 2026-06-09: added the **Shared Folder**: an E2E-encrypted link/file/snippet store synced across the user's devices; item metadata — type/name/size/url/blobId/mimeType — is encrypted with only opaque id/order/timestamps plaintext; file/snippet bytes are sync-key encrypted on the wire and DEK-encrypted at rest under Paranoid; residual leak is per-blob count + ciphertext size to a backend reader. Prior: remote-wipe device lifecycle derived from shared repo files; registry-entry deletion as decommission signal; serialized `remoteApproverFor` writes + backend-error resilience; diagnostics log hardened against payload leaks)
**Maintenance:** This document MUST be kept current. See "Keeping this document
updated" at the end and the corresponding rule in `CLAUDE.md`.

> Scope: the GTD25 client-side PWA, its GitHub sync backend, and the optional
> per-device "Paranoid Mode" at-rest encryption + lock. Analysis is grounded in
> the actual implementation, not aspirations. Honest residual risks are called out.

---

## 1. System overview

- **Client:** a static, offline-first PWA (React + Dexie/IndexedDB). All app logic
  runs in the browser; the **app code is public** (hosted on GitHub Pages at
  `gtd25static.github.io`) — security does **not** rely on code secrecy.
- **Sync backend:** the user's **own GitHub repository**, written/read via the
  GitHub Contents API using a stored Personal Access Token (PAT). Files: a
  `snapshot` + `changelog` (+ optional periodic remote backups). With sync off
  the local changelog keeps only each existing record's latest entry (since
  2026-10-03; it used to keep up to 10,000 past versions, deleted records
  included).
- **Two independent crypto layers:**
  1. **Sync E2E encryption (always on when sync is configured):** sensitive fields
     are AES‑256‑GCM encrypted with a key = `PBKDF2-SHA256(syncPassword,
     remoteSalt, 600_000)` before leaving the device. Same wire format whether
     Paranoid Mode is on or off (cross-compatible).
  2. **At-rest vault (Paranoid Mode, optional, per-device):** sensitive fields in
     IndexedDB are AES‑256‑GCM encrypted with a random **DEK**. The DEK is wrapped
     by a passphrase KEK = `Argon2id(passphrase, salt, 64 MiB, t=3)` and/or by the
     PRF KEK of **each enrolled FIDO2 security key** (the DEK is wrapped once per
     credential; **any one** enrolled authenticator unlocks). Enrolled authenticators
     may include external keys (YubiKey, USB/NFC) and a **phone over WebAuthn hybrid
     transport**. The PAT + syncPassword are moved into the encrypted vault (and
     cleared from plaintext storage).

### What is encrypted vs. always plaintext (critical)

Encryption is **field-level**. Encrypted fields (`SENSITIVE_FIELDS`):
- `taskList.name/savedSearches/notDuplicates` (the saved quick-filter
  searches, since SYNC_VERSION 8; the pairs of tasks marked "not duplicates"
  for merge suggestions, since SYNC_VERSION 11); `task.title/description/link/linkTitle/links/discussionLog`;
  `subtask.title/link/linkTitle/links`; the sensitive subset inside the
  `changeLog.data` snapshots (the entry's own `entityType`/`entityId`/
  `timestamp`/`deviceId` stay plaintext, as does every plaintext column of the
  changed row — a changelog entry is not an opaque blob);
  `sharedItem.type/name/size/url/blobId/mimeType/expiresAt` (Shared Folder —
  see below; `expiresAt`, the 12 h expiry of what a Paranoid Mode device adds
  — 24 h before 2026-10-28 — since SYNC_VERSION 12);
  and `mindmapFolder.name` / `mindmap.name` / `mindmap.background` /
  `mindmap.smartColoring` /
  `mindmapNode.label` + `mindmapNode.shape/palette/colorBg/colorFg/colorBorder`
  (Mindmaps — see below).
- **`_base` and `_pushed`, on every entity (since SYNC_VERSION 10, 2026-10-05)**
  — the per-field timestamps a device last saw from, and last sent to, the
  remote, used to recognise concurrent edits (sync conflicts). They tell what
  `fieldTimestamps` tells (field names and times), so they are encrypted
  wherever `fieldTimestamps` is: inside each row's blob and at rest; `_base`
  also inside change entries on the wire (`_pushed` never leaves the device).
  Neither enters a snapshot, an export, a safety copy, or a replace's upload
  (an import of an export carried `_base` into the remote until the final
  review of 2026-10-05), and a decoy row (secondary passphrase) carries neither.
- **Recorded sync conflicts** (`syncConflicts`, device-local, never synced):
  `label`, the field name and both versions (`localValue`/`remoteValue`) are
  encrypted at rest under Paranoid Mode; the id is a hash. Plaintext: the
  entity id, the kind (field / deleted here / deleted there), the two edit
  times and which one is shown — i.e. that this item was edited on two devices
  at once, and when. Old versions of content therefore stay on the device until
  the user decides, the item is edited again or goes, or 30 days pass (hidden
  from the list at once; removed from disk at the next successful sync's sweep
  — on a device whose sync stopped, they stay until it syncs again or is
  wiped). Every whole-state replace (wipe, import, restore, force pull, adopted
  reset) clears them.
- **`fieldTimestamps`, on every entity (since SYNC_VERSION 7, 2026-09-20).** Its
  *keys* are the record's field names — including the encrypted ones — and its
  values are when each last changed. In the clear it told a backend reader, and a
  disk image of a **locked** Paranoid device, which encrypted fields exist per
  record and when each was edited. Two claims below were false while it shipped
  plaintext and are now true: the discussionLog's last append was exposed, and a
  Shared Folder link (key `url`) was distinguishable from a file (keys `blobId` +
  `mimeType`) without decrypting anything. Safe to hide because every merge runs
  after decryption. **A device on an older build refuses to sync** ("update
  required") until it updates — it does not push, migrate or delete anything.
  At rest, rows nothing had rewritten since kept it beside their ciphertext
  until 2026-10-03, when the first unlock rewrites every such row once.
- `task.discussionLog` is the follow-up discussion history (`{id, at, note}[]`).
  The free-text `note` is content, so the **whole array** is encrypted as a unit
  (the per-entry `at` timestamps are encrypted too — they are not exposed as
  metadata, and since v7 neither is the array's last-edit time). The sync merge for this field is a **union by entry `id`** (not
  whole-field LWW, regardless of which side's field timestamp is newer), with
  per-entry newer-side-wins on id collisions — so two devices that each append
  or edit a discussion between syncs **converge without losing entries** (the
  former data-loss clobber is closed; see `UNION_ARRAY_FIELDS` in
  src/sync/field-timestamps.ts). Residuals (accepted, strictly smaller):
  (a) **deleting** an entry on one device while another still carries it
  resurrects the entry on merge (no per-entry tombstones; append is the
  dominant operation); (b) a merge applied from remote data does not re-log a
  change, so a resurrected/merged array may not propagate back until that
  topic's history is next edited.

**Always plaintext (metadata), at rest AND on the wire AND on the backend:**
- task/list/subtask **ids**, `listId`, `taskId`, `status`, `order`, `dueDate`,
  `createdAt`, `updatedAt`, `deletedAt`, recurrence/warning flags, `deviceId`,
  changelog `timestamp`. These are DB indexes and sync metadata.
- The snapshot's sync bookkeeping: `syncVersion`, `wipedAt` (when the last wipe /
  import / restore happened), `supersededEntryIds` (the change entries it
  replaced) and, since 2026-10-16, `compactedEntryIds` — the ids (≤ 1000, newest)
  of the change entries compaction folded in. Entry ids are random and already
  plaintext in the changelog; the list adds how many entries each compaction
  folded (activity volume, also visible in the history).
- `task.starred`, `taskList.type` (tasks vs. follow-ups), `task.blockedAt` /
  `completedAt` / `lastCompletedAt`: plaintext, same class as the rest of the
  row's state. A backend reader learns which items you flagged as important and
  which lists are follow-up lists.
- **`taskList.archivedAt`** — when a list was archived (absent = active), same
  class as `deletedAt`. Plaintext so the field-level merge and the startup
  expiry work without content. Residual: a backend reader learns which lists you
  archived and when; the list's `name` stays encrypted. It also **drives a
  destructive action** — a list archived over 12 months ago is soft-deleted into
  the Trash at startup (then hard-deleted by the 30-day purge), so back-dating
  this field on a writable backend makes the device delete the list itself. Same
  standing as tampering with `deletedAt` (Scenario 7); recovery is the 30-day
  Trash window — counted on each device from when the delete *arrived* there
  (since 2026-10-03; a back-dated `deletedAt` used to skip it) — and local backups. Since 2026-09-25 **`completedAt`, `status` and
  a follow-up's `archived` (with its field timestamp) drive the same kind of
  expiry**: a task completed, or a follow-up resolved, over 12 months ago goes to
  the Trash at startup. Back-dating them on a writable backend has the same
  effect and the same standing — such a writer can already set `deletedAt` —
  with the same recovery.
- Follow-up ping/snooze timing — `pingedAt`, `pingCooldown`, `pingCooldownUntil`,
  `pingCooldownCustomMs`, `snoozeCadence`, `snoozeCadenceDays`, `archived` — is
  plaintext metadata. This
  is deliberate: it lets the nudge engine work
  without unlocking the vault (the topic *titles* still require an unlocked vault
  to read). It also leaks how often you revisit topics. Since 2026-10-09
  **Unsnooze keeps `pingedAt`** (it clears only the snooze), so the time of a
  topic's last Discussed survives an early wake — before, Unsnooze erased it.
  Same field and class; one more data point for a backend reader, no content.
  The follow-up lists' **"Stalest first"** order is a device-local flag in
  localStorage (`gtd25-follow-up-stalest`, one boolean — no list ids, no
  content; never synced; swept by the panic wipe's `gtd25-*` prefix clear — like
  the theme, "Wipe All Data" leaves it, as it holds nothing about the data). The "idle" times and Insights' topic-health figures (going
  stale, oldest open, median time to resolve) are computed on screen from rows
  already decrypted; the topic titles they list are inside `data-redact`.
- **Focus Mode membership** — `task.focusedAt` — is plaintext metadata (a
  timestamp only, same class as `workedAt`/`completedAt`). Deliberate: it syncs
  via field timestamps with no content attached. Residual: a backend reader
  learns **which ~3 task ids** are currently in the focus set and the daily
  refill cadence. (`lastFocusRefillDay` is device-local and never synced.)
- **Mindmap structure** — `mindmapNode.mapId/parentId/order`, `mindmap.folderId`,
  `mindmapFolder.parentId`, plus ids/timestamps — is plaintext metadata (same
  class as `task.listId`), so devices can merge tree edits without decrypting.
  Residual: a backend reader learns the **shape** of each mindmap (node counts,
  depth, fan-out, edit cadence) and the folder-tree topology — never a name or
  a node label.
- **Pomodoro settings and sound-preset names** (`pomodoroSettings`, `soundPresets`):
  **plaintext by design**, both in the sync snapshot and at rest under Paranoid Mode
  (the at-rest middleware covers tasks/subtasks/lists/sharedItems/mindmaps/changelog). They
  are timer config + user-chosen preset labels, classified as **metadata, not content**.
  Residual: a backend reader can see preset names and productivity/notification settings.
  If a user puts sensitive text in a preset name, it is **not** protected — keep names
  generic. (Imported sound *audio* blobs are device-local and never synced.)

**Plaintext AT REST even under Paranoid Mode (tables the vault middleware does
not cover).** The at-rest middleware covers `tasks`/`subtasks`/`taskLists`/
`sharedItems`/`mindmapFolders`/`mindmaps`/`mindmapNodes`/`changeLog`/
`syncConflicts` — and
`sharedBlobs`, which is handled separately because it is binary. Everything else
in IndexedDB is readable from a disk image of a **locked** device:
- `localSettings` — and specifically:
  - **This device's long-term identity private keys** (`deviceIdentity`: P-256
    ECDH + ECDSA, as JWK) when remote unlock/wipe is enrolled. **Structural, not
    a bug:** the locked device must sign its own unlock request and reach the
    mailbox, so these cannot live behind the vault. What it costs, stated
    plainly: a disk image lets an attacker **impersonate this device** — post a
    signed unlock request (an approver still has to approve it, and the response
    is encrypted to an ephemeral key the image does not contain) and sign a fake
    wipe-status. It does **not** yield the DEK.
  - **The PAT**, for the same reason and only while remote unlock/wipe is
    enrolled (see Scenario 8). Note this contradicts nothing below but *does*
    qualify "credentials are encrypted at rest": with remote features on, one of
    them is not.
  - `remoteApproverFor[].ruk` on an **approver** device — the key that wraps
    another device's DEK. Approvers are required to be Paranoid-OFF, so their
    whole disk is plaintext anyway; this is why approver compromise is listed as
    a standing risk in Scenario 8.
  - The real repo name, the unlock log and unlock history, device name, and the
    nudge schedule.
- `syncMeta` — remote SHAs, last pull/push times, pending blob deletes: a
  sync-activity timeline that survives a lock — plus, since 2026-10-03, the
  name of the repository this device has seen encrypted and the highest sync
  version it has seen there (`encryptedRepo`, `maxSyncVersionSeen`) — and, since 2026-11-27, the salt
  that repository last opened with (`encryptedSalt`; public, it is in the
  remote snapshot).
- `localSettings.trashArrivals` (since 2026-10-03) — ids of records sync moved
  into the Trash and when they arrived: ids are already plaintext metadata.
- `pomodoroSounds` — **imported audio blobs, unencrypted**. Never synced, and the
  secondary-passphrase re-init does not replace them.

➡️ **Metadata leakage is inherent to every scenario below.** An adversary always
learns the structure, size, timing, due dates, completion state, device count,
and activity patterns of your data — only the free-text content is protected.

**Ciphertext is bound to its record.** Each entity's encrypted field-bundle (`_enc`)
is sealed with AES-GCM **additional authenticated data = `entityType:id`**, so a
backend/PAT writer can't silently relocate one record's encrypted content onto another
record (e.g. move task A's title/description onto task B) — a swap fails authentication
rather than impersonating the target (in the snapshot that stops the sync; a changelog
entry is dropped). Since 2026-10-03 an encrypted repository is also **ciphertext-only**:
a row or entry without `_enc`, or with plaintext content beside it, is dropped or
ignored, so content cannot be *forged* without the key either. All sensitive
fields of a record share one bundle, so cross-*field* swaps within a record are already
impossible. **Residual (anti-replay):** the AAD binds *identity*, not *freshness* — a
backend writer can still **roll a record back** to an older ciphertext it previously
saw, or replay a whole prior snapshot; metadata (due date, status, list membership)
remains plaintext-tamperable — with timestamps capped at 24 h in the future (since
2026-10-03) so a tampered change cannot outlast every later edit. Detecting rollback/replay would need per-record version
counters or a signed snapshot MAC (not yet implemented). Legacy pre-binding blobs stay
readable (an unbound fallback) and gain the binding when next re-encrypted.

#### Shared Folder (E2E file/link/snippet store synced across the user's devices)

The Shared Folder is a single app-level container holding three item types — links,
files, and text snippets — synced across the user's own devices (no multi-user
sharing; same single sync key as everything else).

- **Item metadata** (`sharedItem`): everything sensitive — the item **type**,
  **name/filename**, **size**, **url**, **mimeType**, the opaque **blobId** and,
  since SYNC_VERSION 12, the **expiresAt** of an item added from a Paranoid Mode
  device (below) — is encrypted as a unit into `_enc`. Only the opaque `id`, `order`, and timestamps are
  plaintext (parity with tasks). **No filename, type or URL leaks** in the
  metadata file — but no padding either: the ciphertext's length is the length of
  the name, URL and type put together (true of every record: a task's ciphertext
  length gives its title + description length). `blobId` is encrypted so a backend observer cannot link a metadata
  entry to its blob object.
- **File/snippet bytes** live in separate opaque backend objects at
  `gtd25-shared/{random-id}` (no extension → no type leak) on a **dedicated orphan
  branch `gtd25-blobs`**, kept off the default branch so blob churn never bloats the
  task/snapshot history. On the wire they are AES-GCM encrypted with the sync key
  (`encryptBytes`), bound to their id, and — since 2026-10-04 (**SYNC_VERSION 9**)
  — **padded**: the bytes are framed with their real length and zero-padded to a
  Padmé length (Nikitin et al., PURBs) with a 4 KiB floor. Every file up to 4 KiB
  (snippets, small files) uploads at the same size; above that the size is
  rounded so it reveals O(log log n) bits, for at most 6.25% more bytes (3.1%
  from 64 KiB). Before, the upload gave each file's size to the byte (decoded
  body − 28), which can be matched against known documents. Padded files carry
  their own AAD (`sharedBlob:v2:{id}`), so an older build fails to open one
  rather than showing the padding; v9 makes those builds stop syncing until they
  update (an older build's sync-password change would otherwise keep padded
  files under the old key, i.e. lose them).
- **History reclamation:** deleting a file makes **no request**; it drops the
  cached bytes and flags a compaction. The compaction that follows the next
  successful sync **history-squashes `gtd25-blobs`** — rebuilds it as a single
  orphan commit referencing only live blobs (reusing their git blob SHAs) and
  force-updates the ref, so deleted/old blobs become unreachable. It squashes
  whenever the tip holds a dead blob **or the branch has any history**, and a run
  that is skipped (truncated listing, the branch moved meanwhile) keeps the
  deletion pending for the next sync. **Until 2026-10-04 this did not happen:** a
  delete first removed the file from the tip with its own GET + DELETE, the
  compaction then found nothing at the tip to drop and never squashed — every
  deleted file stayed downloadable from the branch history by anyone holding the
  token. The bytes now stay at the tip only until the deleting device's next
  successful sync (seconds while it is open; until its next unlock if it locks
  first). We make history *unreferenced*; GitHub reclaims the bytes on its own GC
  schedule (we can't force it), so the repo stops growing and shrinks eventually,
  not instantly — and a proxy that logged the upload keeps its copy regardless.
  **What a compaction will not drop (since 2026-10-05):** it runs only with every
  shared item readable — never while the vault is locked (the rows are then
  ciphertext, with no `blobId` to match: until this date a compaction that
  started after a lock dropped **every** file and force-pushed the empty
  branch), nor while a row is quarantined (a failed decrypt), nor during a
  sync-password change. A file deleted here is dropped at once; a file on the
  branch that no item here names — another device's upload whose metadata has
  not arrived — is kept for a **week** before it counts as garbage (it used to
  be dropped on sight). Uploads, compactions, a password change's rewrite and a
  wipe's purge take one lock on this device (across tabs), so none of them
  undoes another here. Routine runs rewrite the branch only when they drop
  something (plus a one-time sweep of history older versions left): GitHub has
  no compare-and-swap on refs, so an upload from **another** device landing
  between a rewrite's ref re-read and its forced update is lost — that window
  remains, now only around actual deletions. A failed run (force pushes refused,
  say) waits an hour before the next. **Residual:** while a row stays
  unreadable, deleted files stay on the backend (re-syncing repairs the row).
- **Default-branch history is also bounded:** to stop the per-sync JSON commits
  (snapshot/changelog rewrites) from growing forever, the sync repo's **default
  branch is periodically (~monthly) history-squashed** to a single orphan commit
  that keeps the *current* tree. It is content-preserving — git blob SHAs are
  unchanged, so the app's content-SHA-based concurrency and every other device are
  unaffected — and CAS-guarded against a concurrent push. Recovery relies on the
  remote `gtd25-backup-{hourly,daily,weekly}.json` files (preserved by the squash),
  not git history. Same eventual-GC caveat as above.
- **At rest** (the device-local `sharedBlobs` cache): bytes are **DEK/Argon2id-encrypted
  when Paranoid Mode is on**, plaintext when off (same posture as tasks). The cache is
  dropped and re-downloaded whenever Paranoid is toggled, so the at-rest regime never
  mismatches. While the vault is **locked**, neither the sync key nor the DEK is in
  memory, so item metadata reads as `_enc`/`⚠︎ unreadable` and blobs cannot be fetched
  or decrypted — the folder UI shows a locked state. With **sync switched off** the
  folder makes no requests at all (since 2026-10-04 — it used to keep uploading,
  downloading and deleting files with the stored token); cached files still open.
- **Size limits** (30 MB folder cap, per-item = remaining) are a client-side UX guard,
  not a security control. They count the real (plaintext) size; on the wire the
  folder takes up to ~6% more, plus the 4 KiB floor per small item.
- **Ingestion paths:** upload button, drag & drop, the Web Share Target (see its
  stash residual below), and **clipboard paste** (Ctrl+V in the folder view —
  files/screenshots, URLs, or text). Pasted content is classified and shown in a
  confirm-before-upload preview; it travels **in memory only** (no plaintext
  stash, unlike the share target) into the same encrypted pipeline and quota.
  The image-preview object URL is transient and revoked on close; a **text
  snippet's preview** (2026-10-18) makes none — the decoded text is a React text
  node (markup in it stays literal), held only while the preview is open, and
  its Copy, like the card's "Copy text", goes through the clipboard-hygiene
  wrapper; a **download's**
  object URL is kept for a minute so the browser can fetch it, and is now tracked
  so a lock revokes it rather than leaving decrypted bytes resolvable at a
  same-origin `blob:` URL after the DEK is gone.
- **Deletion has no undo.** Unlike tasks and mindmaps there is no Trash: a
  deleted item is tombstoned and its backend blob removed by the next compaction. Since 2026-09-20 a
  **"Delete all"** empties the whole folder behind one confirmation (it loops the
  same per-item delete, so tombstones and change-log entries are unchanged — and
  since 2026-10-04 the backend sees one branch rewrite, not a burst of a GET and a
  DELETE per file). Both are gated on an unlocked vault, and the at-rest middleware
  would refuse the write regardless.
- **What a Paranoid Mode device adds expires after 12 h (since 2026-10-08,
  SYNC_VERSION 12; 24 h until 2026-10-28 — items created before then keep the
  24 h they carry).** Every item (file, snippet or link) created on a device with
  Paranoid Mode on carries `expiresAt = createdAt + 12 h`; there is no "keep"
  override, and the card shows a countdown ("Deletes in 5h"). The field is
  encrypted with the rest of the item: `createdAt` is plaintext, so in the clear
  `expiresAt` would add exactly one bit per item — *this device runs Paranoid
  Mode* — which is the bit Paranoid users least want published. Items added
  before Paranoid was turned on follow the 30-day rule below; an expiring item still expires
  if Paranoid is later turned off (the expiry is on the item, not the device).
  **Deletion** is an ordinary Delete (tombstone + change entry + cached bytes
  dropped + compaction flagged) performed by **whichever unlocked device — in
  Paranoid Mode or not — holds the item past its expiry**: at app open/unlock,
  when sync brings in an already-expired item, and by a timer at the expiry
  while the app stays open. The bytes then leave the `gtd25-blobs` tip at that
  device's next successful sync, exactly as for a manual Delete (see History
  reclamation). The field is untrusted on read: anything but a positive finite
  number means "never expires". **Residuals (honest):** (1) **nothing runs on
  the backend** — if no device is unlocked after the 12 h, the item and its
  bytes stay on GitHub until one is (a locked device never sweeps: its rows are
  ciphertext and the at-rest middleware refuses writes); (2) **device clocks**
  decide — one running ahead deletes early, one behind late; there is no
  authenticated time; (3) "deleted" means what a manual Delete means: the
  encrypted tombstone (name, URL of a link) lives on locally for the 30-day
  purge, the encrypted metadata stays in the remote `gtd25-backup-*` snapshots
  (about a week, the weekly tier), in default-branch history until its ~monthly
  squash and in any local ZIP export; the blob bytes stay in unreferenced git
  objects until GitHub's GC; a download, a copy to the clipboard or a proxy's
  log keeps its own copy; (4) a device still on a v11 build stops syncing
  ("update required") and keeps its local copy until it updates and receives
  the tombstone. The secondary-passphrase re-init keeps `expiresAt`
  (`STRUCTURAL_KEEP`): the replacement item still goes when the real one would
  have. **Integrity:** only a holder of the sync key can set or change an expiry
  (AES-GCM per record), and such a holder can already delete any item — no new
  capability.
- **Everything else is deleted 30 days after it was added (since 2026-10-28).**
  Every item, Paranoid or not, goes at `createdAt + 30 days` (the Paranoid
  `expiresAt`, when present, is always sooner); over its last 10 days the card
  fades into the page. Items already in the folder when the rule shipped are not
  deleted before **2026-11-07** (a constant in the code, so every device agrees
  without anything synced). The deadline is **derived** from the plaintext
  `createdAt` — no new field, nothing new in the clear (`createdAt` was already
  visible to a backend reader), no SYNC_VERSION bump: an older build never
  deletes on its own and simply receives the tombstone. Deletion, the sweep
  triggers and residuals (1)–(3) are exactly those of the Paranoid expiry above
  (an ordinary Delete by the first unlocked device past the deadline; nothing
  runs on the backend; device clocks decide; backups/history/tombstones keep the
  encrypted metadata a while). **Integrity (honest):** `createdAt` is plaintext
  metadata, so a backend writer (PAT, no sync password) can tamper with it inside
  the existing timestamp window: make an item go early — which grants nothing,
  it can already tombstone or delete it (Scenario 7) — or postpone its deletion,
  keeping ciphertext on GitHub it already holds. It gains no read access either
  way. A file shared from Android to the Inbox leaves a pointer task that
  outlives the file it names.
- **Residual leak (accepted):** an adversary who can read the backend (Scenario 7),
  or who watches the traffic (Scenario 4), sees the **number** of blob objects, each
  one's **padded size bucket** (exact size for files written before 2026-10-04,
  until the next sync-password change re-encrypts them — what a proxy already
  logged keeps the exact size), **when** each was uploaded or downloaded, plus the
  count/timestamps of `sharedItem` metadata rows. This is the per-file-blob
  trade-off (chosen for efficient incremental sync); it never reveals filenames,
  types, URLs, or content. Padding hides *which* file moved, not *that* one did:
  large encrypted uploads to a personal repository remain conspicuous to an
  inspecting proxy or DLP. "Wipe All Data" (gated behind a typed `yes` confirmation)
  clears local items/blobs, pushes an empty
  snapshot, **and history-squashes `gtd25-blobs` down to its placeholder** so blob
  bytes are purged from the branch (then GC'd by GitHub on its schedule); the
  encrypted task-snapshot backups are deliberately **kept** (plus a fresh pre-wipe
  backup) so the wipe is recoverable.

#### Mindmaps (hierarchical node maps organized in folders)

Mindmaps are trees of labelled nodes stored as three synced entity types
(`mindmapFolders` / `mindmaps` / `mindmapNodes`), merging per-node via the same
changelog + field-level-LWW machinery as tasks (**SYNC_VERSION 6**, additive).

- **Encrypted:** folder/map **names**, node **labels**, node **formatting**
  (`shape`, `palette`, `colorBg`, `colorFg`, `colorBorder`), and the map-level
  `background` and `smartColoring` flag, in `_enc` on the
  wire and at rest under Paranoid (the at-rest middleware covers the three new
  tables). Labels may contain a markdown subset. Formatting is encrypted because
  a colour scheme *is* content ("red = blocked"), and hiding it costs nothing —
  it is not needed to merge structure.
- **Smart colouring (opt-in per map, `mindmap.smartColoring`):** while on, node
  creation auto-assigns a **branch colour** — each direct child of the root opens
  a new branch (first the five theme-aware presets, then **synthesised fixed-hex**
  colours by golden-angle hue rotation, the same class as saved custom palettes)
  and deeper nodes inherit their parent's. It writes only the **existing** per-node
  formatting fields above (validated on write and render — the canvas colour on
  render and import too since 2026-10-03; until then a value from a backup import
  reached the `style` attribute unchecked), so it adds **no new
  render surface**; the flag itself is a boolean, encrypted like `background`.
- **Formatting is validated, never interpolated raw:** `shape` must be one of
  three literals, `palette` must be a **known preset id** (it is interpolated
  into a `var(--mm-<id>-…)` name) and the three per-part colours must match
  `^#[0-9a-f]{6}$`. Validation runs both **on write** (`updateMindmapNodeStyle`
  drops anything else) and **on render** (`resolveNodeStyle` falls back to the
  default look), so a hostile or corrupt value arriving from **sync, backup
  import, or a tampered local DB** cannot reach a `style` attribute. Presets are
  stored as an **id, never as literal colours**, so they are also theme-aware.
- **Transitional plaintext exposure (self-healing):** a device still running a
  build from before this feature decrypts a node's `_enc` blob, keeps the
  unknown formatting keys on its row, and — because its own `SENSITIVE_FIELDS`
  list doesn't contain them — would re-upload them **as plaintext columns**
  until it is updated. Exposure is limited to a shape name / preset id / hex
  colour (never the label), and a re-encrypt happens on the first write from an
  updated device. Not gated by a SYNC_VERSION bump: the additive fields merge
  per-field, so an old client's payload (which carries no timestamps for them)
  cannot clobber formatting, and bumping would have broken sync for
  not-yet-updated devices over a cosmetic feature.
- **Plaintext:** all structure (see the metadata bullet above). Accepted
  residual: graph shape/topology/timing is visible to a backend reader.
- **Rendering surface (stored-content XSS):** node labels are rendered by a
  **custom markdown-subset parser that emits React elements only** — no
  `dangerouslySetInnerHTML`, no raw HTML pass-through anywhere, so markup
  injection via a synced label is impossible by construction. The single
  sanitized surface is link `href`s, validated to http/https (a `javascript:`
  URL renders as plain text) and opened with `rel="noopener noreferrer"`.
- **Untrusted import surface:** "Import outline" parses a user-supplied `.md`
  file, paste, or **clipboard read** with a pure string parser (no eval, no DOM,
  no network), capped at 2 MB of text, 2000 nodes and 1000 chars/label; ZIP
  backup import applies the same caps plus the existing
  `MAX_RECORDS_PER_ARRAY`/size bounds (ACR-011 class) — enforced *while*
  inflating since 2026-10-03 (they ran on the inflated result, so a zip bomb
  exhausted memory first). The parser is tolerant by
  design (chatbot markdown: `#`/`##` hierarchy, `-`/`*`/`+`/`1.` markers, plain
  indented text) but every pattern is anchored after a hand-rolled indent scan,
  so no regex backtracks over attacker-chosen whitespace runs. Imported labels
  are stored and rendered exactly like typed ones — the markdown renderer's
  existing sanitisation (link `href`s restricted to http/https) is what keeps a
  hostile pasted label from becoming a `javascript:` link. Reading the clipboard
  requires an explicit button press (never on dialog open) and is the same
  capability Quick Capture and the Shared Folder already use.
- **Device-local UI state:** collapse/expand state lives in localStorage
  (`gtd25-mindmap-ui`) as **opaque node ids only** — no content, plus the user's
  saved colour presets (a name + three hex colours; the only user-typed text in
  that key, low sensitivity, e.g. "Corporate") and one boolean, whether newly
  created maps start with smart colouring on (an authoring preference; the map's
  own `smartColoring` flag stays an encrypted, synced field), and another, whether the
  browser search's "Node text" toggle is on (never the query). Applying a preset writes the
  **literal colours onto the node** (which are encrypted like the rest of the
  formatting), so the preset list is an authoring shortcut, never a rendering
  dependency — a styled node looks identical on a device that has never seen the
  preset. It is removed by "Wipe All Data" and swept by the panic wipe's
  `gtd25-*` prefix clear.
- **Search (2026-10-18):** the browser searches folder/map names across every
  folder and, opt-in ("Node text"), every node label; the open map has a find bar
  that highlights matches and opens collapsed branches hiding them — for the
  search only, never written to the collapse state. Matching runs on the
  decrypted rows already in memory (labels as plain text: no `href` is
  searched). Both queries are **memory only** and cleared on lock; results'
  excerpts and folder paths render inside `data-redact`.
- **Image export (PNG/SVG):** "Download PNG/SVG" and "Copy PNG to clipboard"
  build a standalone SVG **from the layout data**, entirely client-side (no
  network, no third-party rasteriser): labels become real SVG `<text>` with
  every label **XML-escaped**, so a stored label cannot inject markup into the
  exported document, and colours are resolved to literals so the file carries no
  reference back to the app. The PNG is rasterised in a local `<canvas>` from
  that same SVG. **Residual (inherent to exporting):** the output is
  **plaintext content leaving the encrypted store** — a downloaded file, or the
  system clipboard, which other apps can read. Same class as the existing
  markdown-outline export, now with the map's colours and shapes too.
- Trash/restore, 30-day tombstone purge, ZIP export/import and remote backups
  cover mindmaps exactly like tasks. Old clients (≤ v5) hit the existing
  "Update required" gate rather than mis-parsing mindmap changelog entries.

**The "Update required" gate now covers writes, not just reads (2026-09-20).**
It had only ever guarded the *pull* paths. A device on an older build that met a
newer remote refused to sync — and then the obvious thing to reach for is
Settings → **Force push**, which had no version check at all: it would replace
the newer snapshot with that device's older-format data and delete the
changelog, destroying every edit the updated devices had made since. The same
was true of a ZIP import, a backup restore, and the changelog compaction that
runs *before* the pull's own check. All four now refuse a remote written by a
newer version and say so. This matters on any install where devices update at
different times — which is every install, and is how a version bump like v7 is
supposed to be survivable: **the un-updated device waits, it does not lose and
does not overwrite.**

### Crypto inventory
| Purpose | Algo | Key derivation | Verifier (oracle) |
|---|---|---|---|
| Sync content | AES‑256‑GCM in the v2 envelope (`src/crypto/envelope.ts`: suite byte, AAD = header ‖ purpose ‖ binding); Shared Folder files: C2SP chunked encryption (Cobblestone‑128, 16 KiB chunks, key commitment) under an HKDF subkey | Argon2id (64 MiB, t=3, p=1) master from `syncPassword` + the salt (`$g2a$…`, which names the parameters), then HKDF‑SHA256 subkeys: content, registry MAC, registry seal, shared‑file stream, remote‑unlock psk. A legacy (PBKDF2) salt is refused (since 2026‑12‑13) | `encryptionVerifier` in snapshot |
| Remote unlock (Scenario 8) | HPKE RFC 9180: DHKEM(P‑256, HKDF‑SHA256), HKDF‑SHA256, AES‑128‑GCM; signatures ECDSA P‑256 | invites: psk = sync‑keyring subkey; requests: psk = HKDF(remote‑unlock key, protected device id); ECIES is neither read nor written any more | the signed request digest + a 4‑digit code compared by the user |
| Device registry | HMAC‑SHA256 (MAC) + AES‑256‑GCM v2 (sealed name/flag) | HKDF subkeys of the sync keyring; an entry with its name in the clear counts as absent | the entry MAC |
| Export ZIP (encrypted) | AES‑256‑GCM v2 envelope | Argon2id keyring salt in the manifest (exports made before 2026‑12: PBKDF2, header‑less — still importable, read only) | `verifier` in the manifest |
| Vault at-rest | AES‑256‑GCM (random DEK) | DEK wrapped by Argon2id(passphrase; a vault with no recorded KDF — PBKDF2 — is refused) and/or FIDO2‑PRF — each wrap a v2 envelope bound to **its slot** (the two pre‑envelope wrap formats are still READ: see the 2026‑12‑13 entry) (`slot1`/`slot2`/`prf:<credential>`/`ruk`), so wraps can't be moved between slots | `verifier` in vault row |
| Device enrolment by QR (Scenario 9) | AES‑256‑GCM, AAD = pairing id | HKDF‑SHA256(ECDH‑P256 of two one-time, non-extractable key pairs ‖ 256‑bit QR secret; salt = pairing id; info = both public keys) | none — a 6‑digit code from the same HKDF output, compared by the user on both screens |

### Key sizes, KDFs & brute-force economics

**Exact parameters (from the code):**

| Item | Value |
|---|---|
| Symmetric cipher | AES‑256‑GCM (256‑bit keys, 96‑bit random IV, 128‑bit auth tag); every ciphertext names its suite and is bound to its purpose and record. Messages per key: ~10⁷ a year at heavy use, far below the ~10⁹ budget for random 96‑bit nonces (each key change restarts it); a suite id makes a move to XAES‑256‑GCM one new suite. Large files: Cobblestone‑128. |
| Random DEK (vault) | 256‑bit, CSPRNG (`crypto.subtle.generateKey`) |
| FIDO2‑PRF KEK (security key) | 256‑bit, hardware‑derived (hmac‑secret) |
| Salts | 128‑bit (16 bytes), CSPRNG, unique per vault/remote |
| Sync KDF | **Argon2id, 64 MiB, t=3, p=1** → 256‑bit master → HKDF‑SHA256 subkeys (PBKDF2‑HMAC‑SHA256 600k before 2026‑12‑12; such a salt is now refused). A salt asking for less than 64 MiB/t=2, or more than 128 MiB/t=4/p=1, is refused. |
| Vault KDF | **Argon2id, 64 MiB, t=3, p=1** → 256‑bit |

**The keys themselves are not the attack surface.** The DEK, the PRF KEK, and the
sync key are full‑entropy 256‑bit material — directly brute‑forcing them is 2²⁵⁶,
i.e. impossible. **The only practical attack is guessing the human secret that
wraps them** (the `syncPassword` for sync content; the vault `passphrase` for
local data), validated offline via the `verifier` oracles. The **security‑key
path has no guessable secret at all** (the 256‑bit PRF output never leaves the
key) → not brute‑forceable.

So effective strength = **password entropy × per‑guess KDF cost**. Online guessing
at the lock screen is irrelevant (the failed‑attempt wipe throttles it); the real
threat is **offline** (a seized disk for the vault, a readable backend/proxy log
for sync), where the verifier lets the attacker check guesses at full hardware
speed.

**Per‑guess cost & assumed attacker** (order‑of‑magnitude, still
attacker‑favourable — a dedicated **~1,000‑GPU professional cracking farm
running a full year against this one user**, a multi‑million‑dollar
commitment already implausible for a personal task vault):

| KDF | ~per‑GPU rate | ~aggregate (1,000 GPUs) |
|---|---|---|
| PBKDF2‑600k | 10⁴–10⁵ guess/s | **~10⁷ guess/s** |
| Argon2id 64 MiB | 10³ guess/s (memory‑hard caps parallelism) | **~10⁶ guess/s** |

**Explicit non‑goal:** resistance to a ~100,000‑GPU frontier/nation‑state
cluster (~10⁹/10⁸ guess/s — the previous calibration) is NOT a design target;
no scenario in this document posits one. Each 100× of attacker scale costs
~6.6 bits ≈ half a diceware word — users who want frontier‑cluster margin add
one more word. Caveat that cuts the other way: backend ciphertext can be
**harvested now and cracked later** on future hardware, so the 1‑year bar at
today's rates is a floor, not a ceiling — prefer margin above the gate.

**Entropy of common secret styles:** lowercase ≈ 4.7 bits/char · alphanumeric ≈
5.95 · full‑ASCII ≈ 6.55 · **diceware word ≈ 12.9 bits/word** · digit ≈ 3.32.

**Average time to crack (search half the space) at the rates above:**

Since 2026-12-12 the sync key is Argon2id too, so a repository that has moved
to the v2 keyring falls in the right‑hand column; the left one is what the
ciphertext of a repository that has NOT moved yet (and any copy of it someone
kept from before — harvest now, crack later) costs, and what its old PBKDF2
salt keeps costing forever.

| Secret | ~Entropy | Sync `syncPassword`, legacy PBKDF2 repository (~10⁷/s) | Vault `passphrase`, and a v2 (Argon2id) repository (~10⁶/s) |
|---|---|---|---|
| 6‑digit PIN | ~20 bits | **instant** | **instant** |
| 8‑char random alnum | ~48 bits | ~5 months | ~4.5 years |
| 4 diceware words | ~52 bits | ~7 years | ~70 years |
| 10‑char random alnum | ~60 bits | ~1,800 years | ~18,000 years |
| 5 diceware words | ~65 bits | ~58,000 years | ~580,000 years |
| 6 diceware words | ~77 bits | ~240 million years | ~2.4 billion years |

**Implications (the honest headline):**
- **Entropy dominates; the KDF is a ~1‑order‑of‑magnitude modifier.** Argon2id
  buys roughly **10×** over PBKDF2‑600k at scale (its bigger win — capping
  massive GPU/ASIC *parallelism* via memory‑hardness — is real but conservatively
  not counted here). **A weak password falls under either KDF; a strong one
  resists both.** Don't lean on the KDF to rescue a short password.
- **A 6‑digit (or any low‑entropy) PIN is worthless offline** — broken in
  well under a second regardless of KDF. This is exactly why the vault uses a
  full passphrase, not a PIN, for the at‑rest secret.
- **The `syncPassword` was the weaker‑KDF secret (PBKDF2 until 2026‑12‑12; a
  repository moves to Argon2id automatically, see the crypto inventory) AND it
  guards the backend/proxy copies** (which an adversary may retain forever — harvest now, crack later).
  Target **≥ 4 diceware words (~52 bits, ~7 years average against the assumed
  farm)**; 5 words buys decades of hardware‑improvement margin. An 8‑char
  "complex" password (~48 bits) falls in **months**, not years.
- **The vault `passphrase`** should likewise be **≥ 4 diceware words**; the
  attacker additionally needs the disk image first.
- **A security key does not raise offline strength.** It is hardware-bound
  (256-bit PRF, no guessable secret), but it *adds* a way in: the passphrase
  wrap (slot 1) is always on the disk too, so against a disk image the vault is
  exactly as strong as the passphrase. What the key buys is not typing the
  passphrase (keyloggers, Scenario 5) — which lets a key-first user afford a very
  long passphrase they rarely type. (Until 2026-10-03 this document called the key
  the tier for seizure and offline attack.)
- These figures assume *random* secrets. Human‑memorable, patterned, or
  dictionary‑derived passwords have far less entropy than their length suggests
  and can fall orders of magnitude faster (smart mask/rule attacks).
- **Enforced at secret choice (ACR-014 v3):** the app gates new vault passphrases
  and sync passwords on this exact model — `src/lib/password-strength.ts` (with a
  live `PasswordStrengthBar` at every choose-a-secret point, including the GitHub
  Sync settings form, which previously bypassed the gate entirely) estimates
  entropy as min(charset-based with repeat discount, word-structure at 12.9
  bits/word) and requires **> 1 year average crack time** at the rates above
  (~45.8 bits vault / ~49.2 bits sync — i.e. 4 random diceware words pass both).
  There are no composition rules; the common-password list still hard-fails.
  Since 2026-10-03 patterns are priced at what they cost to guess — repeated
  text, alphabet/digit sequences of 4+, keyboard rows of 5+, a known password
  inside a longer secret (as one word) — after `passwordpasswordpassword`, the
  alphabet, a keyboard row and `correcthorsebatterystaple` were found to pass.
  Residual: the word model is structural (no dictionary), so a rare or
  leet-mangled word can be overrated, and random unbroken letter strings are
  conservatively under-rated.

---

## 2. Assets to protect
1. **Task content** (titles, descriptions, links) — the primary secret.
2. **Credentials:** the GitHub **PAT** and the **syncPassword**.
3. **Metadata** (best-effort only — structurally unprotected).
4. **Presence/usage** of the app on a device (minimised, not hidden).

---

## 3. Threat scenarios

Legend: 🔴 full compromise · 🟠 partial / conditional · 🟢 protected (to a stated bound).

### Scenario 1 — Paranoid Mode ON vs OFF (baseline)
This is a modifier on every other scenario, summarised here:

- **OFF:** IndexedDB holds **plaintext** task content; `localStorage`/IndexedDB
  hold the **PAT and syncPassword in plaintext**; local backups are plaintext.
  Only the *sync* layer protects data *in transit/at the backend*. Anything with
  local access wins.
- **ON:** local content + credentials are encrypted at rest behind the vault
  (passphrase Argon2id and/or security key). No **remote** backups are created,
  and since 2026-07-27 the device-local safety copy is **created but encrypted**
  with the same at-rest key as the database rows (it used to be skipped outright,
  which honoured "no plaintext on disk" at the price of leaving the configuration
  that most needs a safety net without one). What that costs, stated plainly: a
  second at-rest copy of task/mindmap content exists in IndexedDB (table
  `localBackups` of the app's own database since 2026-10-06; `localStorage`
  `gtd25-local-backup-*` before, moved over at startup — localStorage's few MB
  stopped holding copies at ~1,200 tasks), readable only while the vault is
  unlocked, gone with the panic wipe's database deletion (and the legacy keys
  with its `gtd25-*` clear), emptied by the secondary-passphrase re-init and by a
  re-key, and **holding deleted content until it rotates out** — up to four copies are kept (the two newest, the newest taken
  before a change, and the oldest such of the last day), so a task deleted now can still sit in a
  backup taken before the deletion. No new key material and no new key exposure:
  same key, same lock, same wipe. It is never written while locked (the rows
  would still be ciphertext) — including the boot-time copy, which on a
  Paranoid device therefore only happens when the vault is unlocked within the
  first seconds after start — and a secondary-passphrase unlock deletes it
  (Scenario 3b). Enabling deletes the plaintext copies that existed before, once
  every row has been rewritten (so they stay a recovery point during the
  migration) — by `removeItem`, which, like IndexedDB, does not securely erase:
  their bytes may linger in the browser's storage files until overwritten.
  Disabling rewrites the encrypted copies as plaintext while the key still
  exists (before 2026-09-22 they were left encrypted under a destroyed key). **Locked writes fail closed** (since 2026-09-10): with the vault
  locked, the at-rest middleware refuses any write that would store plaintext
  content, so work still in flight when the vault locks — a sync mid-pull, most
  obviously — fails instead of landing on disk unencrypted; locking also aborts
  that sync session. Before this, such a sync wrote the rows it had fetched in
  plaintext. Sync credentials entered anywhere (Settings → Sync, the sync-password
  prompt) are stored only in the vault — **with one declared exception**: while
  remote unlock/wipe is enrolled the PAT is *also* kept in plaintext
  `localSettings`, because a locked device has no other way to reach its mailbox
  (Scenario 8), and so are this device's identity private keys. Saving sync
  settings used to clear that PAT copy unconditionally, which silently disarmed
  remote wipe while Settings still read "Enabled"; since 2026-09-20 the save
  preserves it when enrolled. An idle/lock screen gates access; failed-attempt
  and panic wipes exist — the attempt wipe defaults to **10** tries, is settable
  0–50, and **0 disables it**. Vaults enabled before that setting existed had it
  silently off while the UI showed it armed; they are now armed to the default on
  their next unlock, which says so once. **Only a wrong passphrase advances it.**
  A failed security-key or remote unlock is written to the unlock log — so the
  audit trail covers all three methods — but deliberately not counted, because
  neither can be told apart from a legitimate one going wrong: an enrolled
  credential can return different PRF output after an authenticator reset or on
  another device holding the same synced passkey, and the remote path is driven
  by whoever can write the repo, which would hand them a way to wipe the device
  from a distance.
  Protection is bounded by **passphrase strength** (or the security key) and is
  **only effective while locked** (see Scenario 3).
- **Turning it on or off survives the tab dying (since 2026-09-22).** The two
  halves of "this device is Paranoid" live in different stores — the flag in
  `localStorage`, the vault in IndexedDB — and can't be written atomically; the
  vault is the authority, since it holds the only key to the encrypted rows. An
  enable saves the vault (with the credentials already inside it), raises the
  flag, and only then rewrites rows; a crash at any later point comes back at the
  lock screen, and the unlock resumes the whole enable. A boot-time reconcile
  (before the first render) raises the flag for a vault saved just before a crash
  and drops a flag left behind by a disable that had already deleted the vault.
  An enable never replaces an existing vault. Before this, a crash
  mid-migration reloaded as an un-Paranoid app over half-encrypted rows (plaintext
  credentials and backups still in place), and re-enabling destroyed the rows the
  first attempt had encrypted. A device that went through that before the fix
  keeps the loss; the fix does not recover it.
- **…and with the app open in other tabs (since 2026-09-25).** A disable locks
  the app's other tabs before it decrypts anything and reloads them once it is
  done; an enable reloads them into the lock screen before it encrypts anything
  (an open tab used to read the rows mid-rewrite and crash). An at-rest key is only active while the Paranoid flag is up, and the
  disable lowers the flag before it deletes the vault, with a last decrypt pass
  in between — so a background write, in this tab or in one that missed the
  lock, can no longer leave a row encrypted under a key that stops existing a
  moment later. Before, it did: an unlocked second tab (or the disabling tab's
  own Focus refill) wrote rows nothing could ever decrypt again. **Residual:** a
  write encrypted in memory before the flag went down and stored after that last
  pass is refused (lost, not left unreadable).

### Scenario 2 — Device seized, **disk imaged** (offline)
What the attacker gets from the image: IndexedDB, `localStorage`, the SW asset
cache — and, if the vault was unlocked when the machine hibernated or paged
memory out, whatever of the DEK and decrypted content the hibernation file or
swap holds (see Scenario 3's sleep residual).

- **Paranoid OFF — 🔴 full compromise.** Plaintext task content, the PAT, and the
  syncPassword are all recoverable directly. The PAT then grants backend access
  and the syncPassword decrypts everything synced.
- **Paranoid ON — 🟠 content protected to passphrase strength; metadata leaks.**
  The image yields: encrypted rows (`_enc`), the **wrapped DEK**, `passSalt`, and
  a `verifier` (an offline oracle to test passphrase guesses). To recover content
  the attacker must **brute-force the passphrase** (Argon2id 64 MiB — costly but
  bounded by passphrase entropy; a weak passphrase falls — see the in-repo
  estimate) **or** possess the **security key** (its secret is *not on the disk*,
  so a security-key-wrapped DEK is not offline-recoverable).
  - **Residual risks:** (a) **metadata** is plaintext; (b) **forensic residue** —
    IndexedDB/LevelDB may retain old plaintext pages from *before* Paranoid Mode
    was enabled until storage compaction; the migration rewrites rows but cannot
    guarantee the underlying engine overwrote old pages; (c) app **presence** is
    evident from the SW cache + origin history.
  - **Re-key after a suspected copy (2026-09-22).** If an image *and* the
    passphrase of that time may be in someone's hands, Settings → Security →
    *Re-key this device* mints a new DEK: the image stays readable to them,
    everything written afterwards is not (post-compromise security, §4). A
    passphrase change re-keys by default.
  - **Mitigations in place:** Argon2id KDF (the passphrase sets the offline
    strength — a security key does not, see above), persistent-storage request, panic/failed-attempt wipe
    (note: wipes only help *before* imaging — a copied disk is immune). The wipe
    sets a `gtd25-wipe-pending` marker that survives until the IndexedDB
    deletion is **confirmed**: a deletion blocked by a second tab is retried on
    every app boot (`retryPendingWipe`), so an interrupted wipe converges to
    complete instead of silently leaving data behind — and, since 2026-09-25,
    leaves the app that boots after it with a working (empty) database; before,
    nothing could be saved until a second reload. Since 2026-07-27 the wipe
    also **signals the other tabs** over the same-origin tab channel: they drop
    their keys and reload, which closes the very IndexedDB connections that block
    the deletion, so the common two-tab case now usually completes on the first
    attempt rather than on the next boot. The wipe does not *wait* for them —
    a panic wipe starts immediately and the marker still covers the rest.

#### Backup/export files (manual ZIP exports)
- **`exportToZip()` offers an encrypted container.** The export dialog lets the
  user pick: unencrypted (legacy), or AES‑256‑GCM encrypted with a key derived
  (PBKDF2‑SHA256, 600k) from **either a typed passphrase or the existing sync
  password**. The ZIP holds a plaintext `manifest.json` (`format`, `exportVersion`,
  `exportedAt`, `kdf`, `salt`, `verifier`, `keySource` — all non-sensitive) and an
  encrypted `data.enc` blob. Import detects the format, validates the password via
  the verifier (clear "wrong password" error), then decrypts.
- **Stronger than the sync wire format on purpose:** the *entire* payload —
  including metadata — is inside `data.enc`, so an encrypted export leaks **no**
  metadata, unlike the sync snapshot (which leaves metadata plaintext). It does
  **not** contain the PAT/syncPassword (an export carries lists, tasks, subtasks,
  mindmaps, Shared Folder links, settings, pomodoro and sound presets — no
  credentials).
- **Residual:** unencrypted export is still available by user choice (in Paranoid
  Mode the dialog *defaults* to encrypted but does not forbid plaintext). Strength
  is bounded by passphrase entropy; PBKDF2‑600k is weaker than the vault's
  Argon2id. Export reads decrypted data, so in Paranoid Mode it requires an
  **unlocked vault**. The Paranoid panel's *Download recovery backup* goes through
  the same dialog since 2026-09-22 (encrypted by default); until then it wrote a
  plaintext zip to Downloads without asking.
- **Downloading a safety backup** (Settings → Backups → *Download*) goes through
  the same dialog and the same choice since 2026-09-22 — encrypted by default in
  Paranoid Mode. Before, it silently wrote a **plaintext** zip to Downloads, even
  from a Paranoid device.

### Scenario 3 — Device seized, **memory dumped** (RAM capture while powered on)
- **Paranoid OFF — 🔴.** Plaintext content + PAT + syncPassword are in the JS heap.
- **Paranoid ON + UNLOCKED — 🔴.** While unlocked, the **DEK**, decrypted data,
  PAT, syncPassword and the derived sync key are in memory. At-rest encryption
  does **not** defend a live memory capture. This is the fundamental limit of
  any in-browser scheme. If the optional **screen-lock grace** is enabled
  (configurable, default 10 min, up to 60), an OS screen-lock event does not
  immediately drop the DEK; the app remains in this unlocked category until the
  grace expires, unless the screen unlocks/activity resumes first (which cancels
  the pending app lock) or another lock path fires. The grace is judged on the
  wall clock when the screen unlocks (2026-10-01): time asleep counts, so a lid
  closed for longer than the grace reopens locked. A longer grace lengthens this
  exposure window. If **Relaxed unlock** is enabled, both the in-app idle timeout and
  the screen-lock grace are scaled by up to **2×** (growing with how many times you've
  unlocked in the last 36 h), so this unlocked window can reach twice your configured
  values — bounded, opt-in, and never affecting the OS system-idle lock (which stays
  at the base threshold).
- **Paranoid ON + LOCKED — 🟠.** On lock the app drops the DEK (`currentDek=null`),
  clears cached secrets, and clears the sync key; the encrypted data lives in
  IndexedDB, not necessarily in the heap. A dump taken while locked recovers
  *much less*, but **not nothing**: JS strings (a recently typed passphrase), or a
  not-yet‑garbage-collected key object, may linger; a full process dump can
  include the browser's crypto subsystem. **Locking reduces, does not eliminate.**
  Two concrete retainers of decrypted *content* outlived the lock until
  2026-09-20 and are now cleared with it: a shared-folder download's `blob:` URL
  (kept a minute so the browser can fetch it — and resolvable from any
  same-origin context in the meantime), and the clipboard auto-clear's retained
  copy of the last copied text (up to its full 5-minute delay). The session also
  ends sync, clears the search box, the list filter and any unsent follow-up note (drafts kept in memory, never on disk — 2026-10-08), and dismisses a nudge that names a task, and closes the app's OS notifications
  (a nudge quotes a task title; the OS's own notification history is out of
  reach — see Scenario 3b). The panic wipe closes them too.
  - **Mitigations:** aggressive auto-lock (idle timeout + optional system-idle /
    screen-lock detection), keylogger-safe security-key unlock (no passphrase
    string in memory), short unlocked windows. The idle timer is re-armed **only by
    real user interaction** (pointer/key via `touchVaultActivity`) — **DEK access by
    background code (recurring-task checks, liveQuery refreshes, sync) no longer
    defers the re-lock**, so an idle-but-open tab still locks on schedule (ACR-002).
    **Idle time includes time asleep (2026-10-01):** the timer's clock stops while
    the machine sleeps, so idle time is also judged on the wall clock — before an
    interaction re-arms it, every 2 s while unlocked, and on visibility / focus /
    pageshow. A device woken past its window locks within ~2 s, and the first
    click on waking can no longer re-arm it.
    **Residual — asleep or frozen means unlocked:** every lock path needs
    JavaScript to run, and a sleeping machine, a frozen tab or a page in the
    back/forward cache runs none. A laptop closed with the vault unlocked keeps
    the DEK, the sync credentials and the rendered plaintext in RAM until it wakes
    (the wall-clock check then locks within ~2 s) — a RAM capture of the sleeping
    machine gets them. Lock-when-hidden (since 2026-10-03 also on freeze and
    back/forward cache) and the screen-lock lock with no grace shrink this, still
    only if the browser delivers the event before the machine suspends.
    **Recommendation:** keep idle timeout short and lock before walking away; treat
    memory capture while unlocked as unwinnable — and **re-key** afterwards
    (Settings → Security, 2026-09-22): a DEK lifted from memory opens nothing the
    device writes after that.
  - **Locking is app-wide, not per tab (2026-07-27).** The DEK is a module
    variable, so it used to be that locking — by hotkey, idle timeout or
    lock-when-hidden — dropped the key *only in the tab that ran it*: a second,
    forgotten tab stayed unlocked and readable, with its own idle timer running
    off its own activity. Your auto-lock was worth whatever your least-used tab
    was doing. A same-origin `BroadcastChannel` (`src/lib/tab-channel.ts`) now
    propagates it: any tab locking locks them all. Deliberate asymmetry — the
    channel carries **signals only** (`lock`, `wipe`), never key material, and
    there is **no unlock signal and must never be one**, since propagating an
    unlock would mean moving the DEK between contexts. Every message therefore
    only ever *reduces* access, so a same-origin script forging one gains
    nothing (at worst it locks or reloads you — and it could already call
    `panicWipe` directly), and a dropped message degrades to the old per-tab
    behaviour. Residual: this is in-page signalling, so a tab that is suspended
    or crashed processes it on its next run; and per-tab UI state (privacy
    screen, redact mode) is still per tab.
  - **Auto-clear clipboard (opt-in Paranoid extra, 2026-07-22):** after copying
    app content (outline / PNG / diagnostics), the clipboard is wiped once a
    configurable 10–300 s passes. **Partial mitigation, stated in the UI**: it
    cannot reach OS clipboard *managers / history* (Win+V, third-party
    managers) — only the live clipboard; the Clipboard API needs focus to write,
    so an unfocused clear retries on next focus; time asleep counts — coming
    back past the delay clears at once (2026-10-01); and it only skips a wipe of
    content-you-since-copied when `clipboard-read` is *already* granted (never
    prompted) — otherwise it clears unconditionally. Reduces, does not eliminate,
    the copied-content residue.
  - **Unlock audit trail (opt-in Paranoid extra, 2026-07-22):** a device-local,
    never-synced log (capped at 50) of unlock attempts — method + success + time
    — surfaced after unlock as "Last unlock <when> · N failed attempts since",
    so activity in your absence is **tamper-evident**. Same accepted plaintext
    class as the existing `failedUnlockAttempts` / `unlockHistory` (a
    seized-device reader learns unlock cadence; low sensitivity). A **duress**
    unlock (below) is recorded as a plain `'passphrase'` success — the log never
    distinguishes it.
  - **Redact mode (opt-in Paranoid extra, 2026-07-22):** a toggle (sidebar eye
    button / Ctrl+Cmd+Shift+H) that CSS-blurs every content-bearing card and
    name across the app, revealing only the element under the cursor or
    keyboard focus — for working with the app open in public. The active flag
    is mirrored to localStorage (`gtd25-redacted`, one boolean, no content;
    swept by the `gtd25-*` panic-wipe prefix) so it survives a lock/unlock in
    public. **Deterrence only, stated in the UI**: the plaintext is in the DOM,
    a mild blur can be defeated by OCR or a paused screen recording, and it
    does not change what is stored or synced.
    **Coverage fix (2026-07-24):** the flag was set on the app-shell `<div>`, so
    the rule `.gtd-redacted [data-redact]` could not reach anything painted
    outside that subtree — verified in a real browser: portalled menus, the
    drag-overlay ghost and every `showModal()` dialog computed `filter: none`
    while redact mode was on. It now flags `<body>`, and the sweep was widened
    from 10 to ~40 components: the always-on reminder strips (Due soon / Ready
    to discuss / Blocked — the reported leak, and the most legible thing on the
    screen), the current list-name header, the sidebar search + rename inputs,
    toasts, confirm-dialog messages, context-menu list names, drag ghosts,
    trash/attention/insights rows, merge previews, discussion notes, and the
    task/subtask/capture forms. **Known residuals:** native `title=` tooltips
    and `alt` text are browser chrome that CSS filters cannot blur; a focused
    field is revealed by design (`:focus-within`) so whatever you are actively
    typing stays legible.
  - **Instant-lock hotkey (opt-in Paranoid extra, 2026-07-22):** Ctrl/Cmd+Shift+L
    drops the DEK immediately from anywhere in the app, including inputs — the
    reflex-speed version of the sidebar lock button. Strictly shrinks the
    unlocked window; no new exposure.
  - **Lock when hidden (opt-in Paranoid extra, 2026-07-22):** locks the vault
    once the tab has been hidden for a configurable 0–300 s (0 = immediately).
    Catches **tab switches**, which the IdleDetector path does not see, and
    works in every browser (the IdleDetector is Chromium-only). Honest limit:
    background-tab timers are throttled, so a non-zero delay means "at least
    N seconds" (the 0 case rides the visibility event itself and is exact).
    Coming back after longer than the delay locks even if the timer never fired
    (device asleep, tab frozen — 2026-10-01; it used to be cancelled instead).
    Since 2026-10-03 it also arms when the unlock itself finishes in the
    background, and locks at once when the page is **frozen** or enters the
    **back/forward cache**, where no timer can run.
    Strictly shrinks the unlocked window — no new exposure.
  - **Privacy screen (opt-in Paranoid extra, 2026-07-22; retimed 2026-07-27):**
    while unlocked, a full-app blur veil raises once the app has been in the
    **background** — tab hidden, or window merely unfocused — for **half the
    time that was still left before the auto-lock** when it went away. It drops
    on any real interaction (which also re-arms the idle timer — a wake gesture
    is interaction; regaining focus or visibility lifts it too but, not being a
    gesture, no longer re-arms anything — 2026-10-01; pointer *movement* is
    listened to only while the veil is up,
    so ACR-002's shape is unchanged: background code still can't defer the
    lock); waking it while still in the background restarts the countdown, so a
    stray mouse move over an unfocused window can't switch the veil off until
    the next backgrounding. This narrows the **shoulder-surfing /
    glance-at-an-unattended-screen** window during the run-up to the auto-lock.
    Until 2026-09-20 the "full-app" veil had a hole: toasts are promoted into the
    browser's **top layer** (popover), which no z-index reaches, so one fired
    just before backgrounding stayed fully legible over the blur — and several of
    them name a list or a task. They are now hidden while the veil is up — and,
    since 2026-10-03, so are open **modal dialogs**, which `showModal()` puts in
    the same top layer (an open form or the Focus nudge stayed legible).
    Two deliberate reductions in coverage versus the original timing, both the
    user's call: (1) an app that is **on screen and focused** but untouched is
    no longer veiled at all — being idle in the foreground used to be enough,
    now background is required; (2) the delayed veil **does not blank mobile
    task-switcher previews**, because that snapshot is taken at the instant of
    backgrounding, long before any countdown expires. The **"blur the moment it
    goes to the background"** sub-setting (device-local, default off) restores
    the original instant-on-background behaviour and with it the blanked
    preview — on a phone it is effectively required for that protection.
    **Deterrence, not cryptography**: the DOM behind the CSS veil still holds
    plaintext, and a memory/DOM capture is unaffected — the DEK drops only when
    the real auto-lock fires. Accepted tradeoff: a nudged mouse lifts the veil
    and defers the lock (that pair is inherent to "dismiss on movement").

### Scenario 3b — **Coerced unlock** (someone forces you to open the vault)

Optional, opt-in: a **secondary passphrase** (internally the vault's "slot 2"),
set only from Settings while unlocked. Entering it at the lock screen looks and
logs like a completely ordinary passphrase unlock, but atomically **re-keys the
device to placeholder content**: every sensitive field is replaced with ordinary
to-do content in the browser's language (lorem until 2026-10-03 — fake on sight),
distinct within each list/task/map, the Inbox keeping its name,
while **all structure is preserved** (ids, parent/list/map refs, order, status,
timestamps), sync credentials are dropped, the changelog / sync bookkeeping
/ security-key + remote-unlock enrolments are cleared, and the shared-blob cache
is rewritten with placeholder bytes encrypted under the new key. From
then on the secondary passphrase *is* the device's real passphrase and the
original passphrase no longer unlocks anything. Recovery of the real data is via
another device or the encrypted sync repo (re-link sync with the real sync
password). Re-linking asks before replacing the device's content (as for any
never-synced device with content) and always **replaces** it — never merges, or
the decoy session's items would be uploaded into the real repository.

- **Vault format:** the DEK is wrapped in **two slots** under the same
  salt+KDF, so one derivation per attempt tries slot 1 (normal) then slot 2
  (secondary). **Slot 2 is ALWAYS present** — random garbage when no secondary
  passphrase is configured, indistinguishable in size/shape from a real wrap —
  so its presence never reveals whether the feature is in use. Existing vaults
  are backfilled with a garbage slot 2 on next unlock.
- **Each wrap is bound to its slot (2026-09-22).** Until then the two slots were
  interchangeable: whoever could rewrite the `vault` row of a locked device
  (a seized disk that comes back, or code running in the page) could swap them,
  after which the **real passphrase ran this re-init over the real content and
  the secondary passphrase opened the real content** — the inversion this
  feature exists to prevent, bought with one row edit before the coercion. Every
  wrap now carries its slot as AES-GCM additional data, so a swapped row reads
  as two wrong passphrases and re-keys nothing (tested: swap, both fail, swap
  back, both work). A wrap from before the binding still opens from any slot
  and is rewritten bound when the app next holds its KEK — slot 1 at the next
  passphrase unlock, slot 2 when the secondary passphrase is next set or
  removed. **A secondary passphrase set before 2026-09-22 therefore keeps the
  old exposure for slot 2 until it is set again** (the settings section says so,
  to everyone, whether or not one is in use).
- **Reliability / no-trace (verified by tests — unit *and*, since 2026-09-10, an
  end-to-end Playwright suite that drives the real production build):** the e2e
  run matters because it exercises the shipped CSP, the Argon2id wasm path and
  the service worker, which is exactly the combination that broke silently in the
  2026-07-24 incident below; it asserts that after a secondary unlock no real
  content remains in IndexedDB, `localStorage`, `sessionStorage` or **Cache
  Storage**, that a held share is dropped, that other tabs lock and reload, and
  that the device never reaches GitHub. All crypto runs in memory,
  then a **single Dexie transaction** clears and rewrites every content table,
  writes the re-keyed vault, and severs sync. Interrupted mid-way ⇒ the
  transaction rolls back and the device is byte-for-byte pre-coercion (real data
  intact, both passphrases still work, retryable) — never a half-exposed state.
  Tests assert that **no marker of the real content survives anywhere** (rows,
  ciphertext, changelog, blobs, vault secrets) after a secondary unlock, that
  structure is preserved, that the old passphrase is dead, and that an aborted
  re-init leaves everything intact.
- **Beyond the transaction (added 2026-09-10 — a review found each of these
  surviving the swap):** inside the transaction the re-init also drops the repo
  name, rotates the device id stamped on every real change, drops the
  remote-unlock identity published in the repo's device registry, and relabels
  every unlock-log entry as a passphrase one (a security-key or remote unlock can't
  have happened on a vault that has neither; until 2026-10-03 the others were
  dropped, which could raise a stale failed-attempts alert). Right after the commit it deletes
  the device-local safety backups (encrypted under the destroyed key — unreadable,
  but listed with their dates and failing to restore), the real content of a share
  stashed while locked (replaced with placeholder content since 2026-10-03, so the
  prompt the lock screen promised still comes — it used to be deleted), the
  pages captured while locked (held in memory for the unlock to file; since
  2026-10-15 replaced with as many placeholder pages, which the unlock files
  into the placeholder Inbox), the
  diagnostics log (sync activity, remote file names), sync bookkeeping in
  `localStorage`, and the app's OS notifications. Those can't join the Dexie
  transaction: a tab killed between commit and cleanup leaves them behind on an
  already re-keyed device — never a half-swapped vault. The decoy's shared files
  describe their dummy bytes (size, `text/plain`), not the real file's, and open
  (until 2026-10-03 those bytes were cached in plaintext and failed to decrypt).
  The tab's cached device id is reset with the swap (until 2026-10-03 it went on
  stamping new changes with the replaced id).
- **Other tabs and in-flight work:** the other tabs are told to lock before the
  re-key and to reload once it is on disk, so none keeps the real key or real
  content in memory. A lock arriving mid re-key is ignored by the re-keying tab
  (it still sits at its lock screen; the lock would have nulled the read key
  halfway and copied undecrypted rows into the new vault), and real rows that no
  longer decrypt get a decoy like any other. Locking ends the sync session and
  locked writes of content fail closed (Scenario 1), so a sync in flight at the
  lock can't put real remote content into the placeholder vault.
- **Survives changes of the main passphrase:** changing it keeps the salt and KDF
  that slot 2 depends on. Before 2026-09-10 it didn't, and the secondary
  passphrase then failed as a *wrong* passphrase (counting toward the wipe
  tripwire). A secondary passphrase can't be set on a legacy PBKDF2 vault, whose
  upgrade would orphan it. **If the main passphrase was changed after setting a
  secondary one before that date, set the secondary passphrase again.**
- **Deniability of the *feature*** rests on: slot 2 being uniformly present; the
  unlock being logged as a plain passphrase success (the audit trail never
  distinguishes it); no stored "configured" flag and a settings control that is
  identical whether or not one is set. In the **shipped bundle**, the alarming
  vocabulary is deliberately avoided — no "duress"/"decoy" strings or symbol
  names ship (verified on every e2e run, which greps the built `dist/`; "panic" does appear, but only as the
  separate, visible *Panic wipe* feature, never in this one); the neutral surface
  is a "secondary passphrase", and since 2026-10-03 Settings no longer says what it
  does (it described the swap, and where the real data still was). This does **not** hide the capability from someone who
  reads the public source repo — it only avoids a device-side devtools/bundle
  grep handing an adversary the word to demand.
- **Checking without using it (added 2026-09-22):** Settings → *Secondary
  passphrase* → **Check** tells the user whether a typed passphrase is the main
  one, the secondary one, or neither, deriving it exactly as the lock screen does
  (same salt + KDF, slot 1 then slot 2, as typed and then trimmed — since
  2026-09-25, like every passphrase check) — and stops there: no unlock,
  no re-key, no write, no unlock-log entry, no failed-attempt count, no tab
  signal (tests assert the on-disk database is identical before and after, and
  that the secondary passphrase still re-keys at the lock screen afterwards). It
  answers only for a passphrase you type — a wrong guess reads "doesn't open this
  vault" whether or not slot 2 is in use — so it keeps the no-query property
  above. It needs an unlocked vault and suppresses its answer if the vault locks
  mid-check, so the answer can't appear on the lock screen. **Residual:** it is an
  unlimited, unlogged guess oracle for whoever holds an unlocked session (one
  full Argon2id derivation per guess, like a lock-screen attempt); the
  lock-screen tripwire does not cover it.
- **Honest residuals:**
  - **Destructive on this device.** The real data is gone locally; recovery
    needs another device or the repo. This defends "unlock it for me NOW", not
    data preservation.
  - **Not forensic-proof.** IndexedDB does not securely erase overwritten pages,
    so an image taken *after* a secondary unlock may still contain old ciphertext
    in free space — readable only with the real DEK, which no longer exists on
    the device. An adversary holding a **pre-coercion image** can diff and detect
    the mass re-encryption. Duress defends the coercion moment, not a before/after
    forensic comparison.
  - **Consistency tells.** "Sync never set up here", "no security key
    enrolled", no safety backups and an empty diagnostics log are mild
    inconsistencies a sophisticated adversary might probe. Two more, not
    scrubbed by the re-init: the Relaxed-unlock `unlockHistory` (a 36h list of
    unlock times, when that feature is on), and — outside this device's reach —
    the device's identity entry still published in the repo's device registry,
    which the re-init cannot delete because it drops the sync credentials in the
    same transaction. Imported pomodoro audio also survives untouched. So is timing: the
    unlock takes longer than usual (every row is decrypted and re-encrypted), and
    any other open tab reloads. A re-key that fails shows as a wrong passphrase
    but, unlike one, is neither counted toward the wipe tripwire nor logged as a
    failed attempt.
  - **Outside what a web page can clean:** the OS notification history (a nudge
    shown before the coercion may stay in the OS's own log after the app closes
    it; one shown without the service worker can't even be enumerated), browser
    history entries of `?capture=` / `web+gtd:` links (the captured page's title
    and URL), clipboard history, and the downloads folder.
  - **Open decision:** nudge notifications quote the task title on Paranoid
    devices too — a disclosure to the OS notification store that exists
    independently of this feature.
  - **Deliberately not treated as content:** Pomodoro preset names, imported sound
    file names, saved mind-map palette names and the device name — user-chosen
    labels, left as they are, the same classification that leaves them
    unencrypted at rest.
  - A **weak secondary passphrase is a real pre-coercion risk** (slot 2 wraps the
    real DEK), so it is held to the same strength gate (ACR-014) as the main
    passphrase and must differ from it.

### Scenario 4 — **TLS interception** (no device access; proxy inspects HTTPS)
A browser cannot prevent TLS MITM (no cert pinning). The proxy sees the decrypted
GitHub API traffic.

- **An interceptor that modifies traffic is a full compromise (🔴).** With a root
  CA trusted by the device it can answer the app's own update checks with a
  modified service worker and bundle (and a `version.json` that matches), which
  then reads the DEK, the sync password and the PAT. Nothing in a browser can pin
  `github.io`. Don't load or update the app — or reopen it with an update waiting —
  on a network you know inspects TLS. **Since 2026-10-09 a locked Paranoid device
  installs a waiting update on its own** (see "What runs while locked"), so on
  such a network only "don't open the app" is still in your hands while the vault
  is locked: the check itself installs the build, and it now runs in that same
  session — the lock screen you type into included. (The click was never a real
  control: a waiting worker activates at the next cold start anyway — see the
  trusted code base.) The rest of this scenario assumes a proxy that only reads.
- **Both ON and OFF (identical wire format) — 🟠.** Exposed: the **PAT** (sent as
  `Authorization: Bearer …` on every request — unavoidable client-side), the
  **repo name**, all **plaintext metadata**, and the **ciphertext** content.
  *Not* exposed (without the syncPassword): task content (AES‑GCM, sync key).
  - **Consequences:** the captured PAT escalates to **Scenario 6/7** (backend
    read/write). A logging proxy retains *all* ciphertext + metadata forever, so
    later key rotation cannot un-expose past data.
  - **Mitigations / recommendations:** use a **fine-grained, single-repo,
    least-privilege, short-expiry PAT**; rotate it if a TLS-inspecting environment
    is suspected; minimise what is synced; accept that metadata + the PAT are
    visible to such a proxy. Paranoid Mode does **not** change this *confidentiality*
    surface (PAT/metadata/ciphertext stay visible) — but it now adds limited
    **traffic discretion**, see the next bullet.

- **Traffic fingerprinting / beaconing — does the app *draw attention*? (distinct
  from the confidentiality bullet).** Even a proxy that never decrypts content sees
  *shape*, and a custom app beaconing to a personal GitHub repo on a fixed cadence
  pattern-matches what security teams hunt for (exfiltration / C2). The tells:
  (a) the app brand `gtd25` in commit messages **and** file paths; (b) a perfectly
  periodic poll (~2 GETs / 30 s while the app is visible and unlocked; the sync
  poll stops while hidden or locked), ~240 req/hr to one host; on an enrolled
  Paranoid device the wipe watcher adds ~1 GET / 12 s while visible, ~1 / 2 min
  while hidden (since 2026-10-04; ~1 / 12 s before, hidden or not); and **every
  Paranoid-OFF device with sync set up** — enrolled or not — polls its approver
  inbox, plus one request per device it manages, every 12 s while visible, plus a
  registry read once a minute when it manages any (this line used to say "only if
  remote unlock is enrolled", which understated it); (c) regular opaque
  high-entropy uploads to a private repo — to DLP, encryption makes this *more*
  suspicious, not less; (d) background update checks to the app's host (`sw.js`
  and `version.json`) — every ~30 min (jittered in Paranoid) and on focus/after a
  sync, at most every 10 min (20 in Paranoid), none while the app is hidden (since
  2026-10-04; before, every 30 min regardless, and after any sync). `version.json`
  carried the latest commit subject (e.g. "…remote unlock and wipe") on every
  check until 2026-10-04 — up to 25 by design, one in practice because the deploy
  checks out a single commit; it now names the build only, and the subjects are in
  `changes.json`, fetched once when an update is offered.
  - **What Paranoid Mode does (2026-06-11) — 🟠→🟡 on the *fingerprint*, not the
    content:** (1) **neutralizes commit messages** to a generic `"update"` (the
    `"gtd25 sync: …"` brand no longer appears in PUT/DELETE/commit bodies); (2)
    **jitters every poll interval ±30%** so the cadence is no longer a fixed-period
    beacon; (3) gates the idle poll behind a **conditional GET** so the steady state
    is two bodyless `304`s rather than full-body pulls (until 2026-10-04 the
    probe never learned the ETags a sync had read, so after every sync — own edit
    or another device's — it downloaded both files whole and then ran a full sync
    that downloaded them again: ~7 full-body GETs per own edit, now ~3). Non-paranoid devices are
    unchanged. This defeats cheap brand/periodicity heuristics and stops a benign
    tool from being *misclassified* as malware.
  - **Residuals (honest):** the app's identity cannot be hidden by code: every API
    request carries `Origin: https://gtd25static.github.io` (and a `Referer` to
    match), and DNS/SNI show that host on every load and update check — its public
    repository then describes the app. Renaming the `gtd25-*` paths and the
    `gtd25-blobs` branch would therefore buy nothing and is **not planned**; only
    serving the app from a neutral origin would. The **URL paths** keep the brand
    under MITM; the **inherent shape** (regular encrypted blobs to a personal cloud repo)
    cannot be made innocent against a competent analyst who decrypts/inspects; and
    the **PAT/repo/metadata** exposures above are unchanged. The only robust
    mitigation on a genuinely hostile/monitored network is **not syncing there**
    (sync later over a channel it does not inspect). If that network's policy forbids
    personal cloud sync, the correct course is to not sync there — not to camouflage.

### Scenario 5 — **Keylogger** on the device
Captures keystrokes (and, in capable EDR, clipboard).

- **Paranoid OFF — 🟠→🔴.** The **syncPassword** (typed at setup) and any typed
  **PAT** are captured. Combined with Scenario 4/7 ciphertext, content is
  decryptable.
- **Paranoid ON — 🟠, degrades to 🔴 if combined with disk access.** The unlock
  **passphrase**, if typed, is captured → with a disk image (Scenario 2) the
  attacker unlocks the vault → full local content + credentials. The syncPassword
  is also typed at setup.
  - **Mitigations in place:** (a) **security-key unlock** — nothing is typed; the
    PRF secret never enters the keyboard/clipboard, and the key's PIN *alone* is
    useless without the physical key. **Multiple keys may be enrolled** (e.g. a
    primary YubiKey plus a backup key, and/or a **phone over hybrid transport**), so
    the keylogger-safe path stays available even when one authenticator is absent.
    (b) **opt-in randomized on-screen keyboard** — defeats keystroke + mouse-
    coordinate logging **only if the screen is not captured and memory is not
    scraped** (narrow, conditional — a full EDR with screenshot/memory access
    defeats it).
  - ⚠️ **Phone authenticators are a softer factor than a dedicated FIDO2 key.** An
    Android passkey is typically **Google-synced**, so its PRF/`hmac-secret` may be
    backed up to the user's Google account (Google's E2E passkey backup, gated by a
    device lock-screen knowledge factor). Unlike the hardware-bound YubiKey (no cloud
    copy, secret never extractable), this makes **"Google account + device PIN"** a
    potential recovery/attack path *for that authenticator*. It does **not** weaken
    the laptop directly — nothing is typed there, no secret sits on the laptop disk,
    and nothing transits the GTD backend — but the phone is a more-exposed, possibly
    cloud-recoverable key. Device-bound credentials are strictly stronger but cannot
    be forced from the web. Keep a hardware key as the primary high-assurance factor.
  - **Enrolling more authenticators widens the unlock surface** (any one unlocks).
    Per-key removal/rotation is therefore important; remove a lost/retired key
    promptly in Security settings — and **re-key**: dropping the credential's
    wrapped-DEK entry stops it opening this device from now on, but it still opens
    any image of the disk taken before (the app offers the re-key right after a
    removal). Until 2026-10-03 this line said a re-key was not required.
  - **Recommendations:** on an untrusted machine use the **security key** as the
    daily unlock; treat any passphrase/syncPassword typed there as **burned**. The
    sync password can be changed from another device; the vault passphrase is
    per device, so changing it means typing it there again — re-key from that
    machine only once it is trusted again. Ideally perform setup (where the
    syncPassword is chosen) on a trusted device. Since 2026-10-03 the Settings
    gates accept a touch of the security key instead of the passphrase (until
    then every gated change made a key-only user type it).

- **Unattended unlocked session (2026-09-22).** A keylogger is not needed to
  abuse an unlocked laptop left for a moment: until this date, whoever sat down
  could enrol their own security key, set a secondary passphrase, add an
  approver device or set the attempt-wipe limit to 0 with no passphrase asked.
  Every such change now needs the passphrase (Scenario 3's key management is
  the list). Against a keylogger that already has the passphrase this changes
  nothing — the point is the session, not the keystrokes.

### Scenario 6 — Attacker knows the repo name but has **no valid PAT**
- **Both ON and OFF — 🟢 (conditional on repo being PRIVATE).** GitHub enforces
  authentication: a **private** repo returns 404 to unauthenticated/unauthorized
  callers (it won't even confirm existence). Knowing the name yields nothing.
  - ⚠️ **Critical dependency:** if the sync repo is **public** (user
    misconfiguration), knowing the name = full read access → collapses to
    **Scenario 7**. The app does not (and cannot) enforce repo visibility.
  - **Recommendation:** the sync repo **must be private**. (The app-hosting repo
    `gtd25static.github.io` is public but contains only app code — no user data.)

### Scenario 7 — Attacker **can read the GitHub backend** (valid PAT, or public repo)
They obtain `snapshot`, `changelog`, any remote backups, **and the full git
history**.

- **Both ON and OFF — 🟠.** Fully exposed: **all metadata** + the complete
  **history** of it (timestamps, due dates, statuses, structure, deleted-item
  metadata until pruned, device count). Content is **ciphertext**, protected only
  by the **syncPassword** via **PBKDF2‑600k**.
  - **Weakness:** the snapshot's `encryptionVerifier` is an **offline oracle** to
    validate guessed syncPasswords; PBKDF2‑600k is far weaker than the vault's
    Argon2id, so a **weak syncPassword is GPU-brute-forceable**. Changing the
    password protects only what is written *afterwards* (post-compromise
    security, §4): whoever copied the repo or logged the traffic before keeps
    reading that copy, and unreachable git objects survive until GitHub's
    garbage collection — there is no forward secrecy here. Since 2026-09-22 the
    change does rotate the whole repo (snapshot, changelog, every shared file,
    the backups, the registry MACs) and squashes the history on the spot;
    before, it left the shared files and backups under the old key and made
    every shared file unreadable.
  - **Paranoid Mode does not help here** — it never changes the backend bytes.
  - **A writer (the PAT, no syncPassword)** cannot read content and, since
    2026-10-03, cannot forge it either (see "Ciphertext is bound to its record"),
    make a change outlast later edits, purge a device's Trash early, or strip the
    salt to have content re-encrypted as empty (nor, since 2026-10-16, delete the
    whole snapshot to the same end — before, that worked). It still can: delete or roll back
    records and snapshots (the Trash and local backups are the recovery), tamper
    with metadata inside the 24 h window, lower `syncVersion` so a still-older
    build syncs (detected afterwards, not prevented), and DoS sync.
    **Escalation to code:** a classic `repo`-scope PAT, or any token that can push
    to the repository serving this app, turns a PAT leak into a push to the app
    itself — every device runs it at the next update (TCB). Settings warns about
    both since 2026-10-03.
  - **Recommendations:** use a **strong, high-entropy syncPassword**; a PAT with
    **write** access also enables data destruction/tampering (use least
    privilege: fine-grained, the sync repository only). Repo history squashing is **automatic** (~monthly on the default
    branch, plus the blob branch after deletes — the latter only actually removed
    deleted files from its history since 2026-10-04) — nothing to do by hand; it
    shrinks the standing ciphertext window but does not help against an attacker
    who already cloned or proxied it.
  - **Device registry (since 2026-11-27):** device names and the Paranoid flag are
    sealed under the sync password (see Scenario 8, "Registry metadata"); the
    reader still sees how many devices there are, their ids, public keys and
    `updatedAt`, and — from the mailbox file names — which ones take part in
    remote unlock and in which role.

### Scenario 8 — Remote unlock & wipe (optional, opt-in per device)
A Paranoid device may enrol one or more **trusted approver devices** (which MUST be
Paranoid-OFF) that can, via files relayed through the existing GitHub repo,
**remotely unlock** the locked device (you approve on the trusted device) or
**remotely wipe** it if lost. Mechanics: at enrolment a random **RUK** wraps the
DEK (`dekWrappedByRuk` on disk) and is delivered HPKE-sealed (RFC 9180, psk mode) to each approver's
identity key; the approver stores RUK and prunes accepted/stale invite mailbox
entries so forgotten devices are not silently re-created. To unlock, the locked
device posts a signed request carrying an **ephemeral session key K (RAM-only)**
HPKE-sealed to the approver; the approver returns RUK encrypted under K; the
locked device unwraps the DEK. Device identity keys are distributed via a registry
**authenticated by a syncPassword-derived HMAC**.

- **Confidentiality vs. disk image + fully-logged backend — 🟢 (forward-secret).**
  K lives only in the locked device's RAM; RUK lives only on the approver; the disk
  holds only `dekWrappedByRuk`. The backend only ever carries values encrypted to
  the approver's key or to the ephemeral K. So a seized disk **plus** a complete
  proxy/git log still cannot reconstruct the DEK.
- ⚠️ **Cost — the PAT is kept plaintext at rest while remote features are enrolled**
  (the locked device needs it to reach the mailbox). This **weakens Scenario 2**: a
  disk-only attacker (theft/loss/border, *without* the proxy) now also gets backend
  **metadata + tamper/delete** — but **not content** (still syncPassword-gated) and
  **not the vault** (DEK independent). For the corporate-proxy adversary this is no
  new exposure (the proxy already had the PAT). Use a least-privilege single-repo PAT.
- **Adding approvers later** keeps the SAME RUK (stored as `rukWrappedByDek`, i.e.
  RUK encrypted under the DEK) so existing approvers are not re-keyed. No new at-rest
  exposure: recovering RUK from `rukWrappedByDek` requires the DEK (an unlocked vault),
  exactly like reading content.
- **New standing factor — the approver holds RUK.** **Approver compromise + a disk
  image of the locked device = DEK.** The approver is therefore a deliberately
  chosen, trusted device; a **Paranoid device is forbidden from being an approver**
  (enrolment offers only Paranoid-OFF devices; a device refuses approver duties and
  drops held RUKs — and, since 2026-10-03, its identity keys — the moment its own
  Paranoid Mode is enabled, re-publishes itself as Paranoid and empties its mailbox;
  a protected device stops delivering keys to an approver that turned Paranoid).
- **Forged-request resistance.** A disk-image attacker has the locked device's
  *signing* key (plaintext, so it can sign while locked) and can post a fake unlock
  request — but completion requires **you approving on the trusted device**. Requests
  are single-use and short-TTL (since 2026-10-03 one dated more than 2 minutes ahead
  is ignored; before, a future date kept it on the approver's screen for as long as
  it said), and both screens show a
  **verification code** (derived from K) that must match; an **unexpected prompt is
  an attack signal → deny**. **Approval is cryptographically bound to the exact
  request that was verified and displayed:** when you approve, the approver re-verifies
  the requester signature **and** requires the request to hash to the same canonical
  digest (over `fromDeviceId|nonce|ts|kForApprover`) it showed you — so a
  backend/PAT/same-account writer that **swaps the request after the code is shown**
  (substituting attacker-controlled ECIES key material) is **rejected by the approver**,
  not merely caught by you noticing a code mismatch. The binding is **end-to-end**: the
  approver also **signs the request digest into the response**, and the requester
  accepts only a response carrying the digest of its own pending request — a
  validly-signed response for any other request (a coerced or buggy approver answering
  the wrong ceremony) is ignored. A **denial is remembered** (since 2026-10-03): that
  device's requests pause for 10 minutes, so it cannot ask every few seconds until
  someone taps Approve, and Settings says that an unexpected request means its key is
  likely out (forget or wipe it, re-key it). **Since 2026-10-08 a paused request is
  held back, not dropped:** it shows as a line at the bottom ("held back: you
  declined a request from it at …") with *Show request* / *Ignore* instead of the
  overlay — dropped, the paused device just waited on a code nobody would see (a
  Deny on a request that had already run out paused the next, real one with
  nothing said on either side). *Show request* lifts that pause (memory only; a
  new denial starts a new one) and shows the ordinary prompt, code and 2-second
  Approve delay included; the wear-down defence stands, as the line takes a tap to
  become a prompt. **Expiry is judged on the wall clock** (timers stand still
  while the device sleeps): a Deny on an expired request only closes it — no
  denial recorded, no pause — and Approve on one sends nothing. **The update
  prompt waits for unlock requests** on a trusted device: nothing is offered
  while the app looks for them (opening it, coming back to it after a minute)
  or while its prompt is on screen, at most 20 s for the look so a broken build
  can still be updated out of. A held line does not hold the update (it sits
  above it): requests signed with a key a disk image holds must not be able to
  keep a trusted device from updating. **Reliability review (2026-10-08):** the
  prompt is a modal `<dialog>` in the top layer — as a plain overlay it sat
  hidden under an open Settings (itself a modal dialog), where you look at your
  trusted devices; a request that reaches a trusted device but **cannot be
  answered there now says why** instead of being dropped (not signed by the key
  held for the sender — re-setup or someone else; dated ahead of this clock, and
  "not a clock slip: its key is likely out" when far ahead; no key for this
  device; made for an older key of it) — a line with no Approve, recorded once
  in the diagnostics; a request file that is not well-formed is nothing, where a
  missing field threw and stopped every look for requests (a PAT holder could
  park one there); one failing housekeeping step (registry, invitations) or one
  unreadable device no longer skips the others; an approval that fails on the
  network keeps the prompt to try again (the request is re-verified against the
  shown digest each time); requests, approvals and invitations are written again
  on a stale sha instead of failing ("CONFLICT" — an invitation failing that way
  during a re-key turned remote unlock off); "Cancel request" takes the request
  off the backend; and an approval whose key no longer opens the vault is said on
  the locked device, which keeps waiting for another trusted device. An approver
  **not** in Paranoid Mode keeps the derived registry MAC key in memory (it
  re-derived PBKDF2-600k every 12 s poll); its sync password is on its disk in
  the clear anyway, and a Paranoid device never keeps it. Residual: still user-gated (don't
  approve prompts you didn't initiate; check the code) — but the code-vs-swap window is
  now closed by the digest binding rather than relying on vigilance alone.
- **After a sync-password change** the registry's MACs are under the old
  password and read as forged. The device that changed it republishes its own
  entry as part of the rotation; every other device republishes when it adopts
  the new password (the password prompt does it), and approver devices also do
  whenever the salt they last published under changes. Until a device has come
  back, its entry is missing, not wrong — nothing trusts an old-MAC entry.
- **Registry metadata (since 2026-11-27).** Each entry's device name and Paranoid
  flag are sealed (AES-GCM under a key derived from the registry MAC key, AAD the
  `deviceId`, padded to 128 bytes); on the wire `paranoid` is always `false` and
  the MAC covers the sealed value. Before, both were plaintext, so a backend reader
  could pick out the Paranoid devices by name. Residual: for devices enrolled in
  remote unlock the role is still inferable from the mailbox file names (and a
  protected device's daily heartbeat); names written before the change survive in
  copies already taken and in git objects GitHub has not collected yet — each
  device squashes the default branch once after sealing.
- **Identity-key trust.** The registry MAC (syncPassword-derived) stops a PAT-only
  attacker from injecting or substituting approver identity keys; enrolment is
  **owner-gated** (only an unlocked owner can grant an approver — delivering RUK needs
  the live DEK) and **fingerprint-confirmed** — since 2026-10-03 for real: until then
  the approver never showed its own fingerprint, so there was nothing to compare the
  protected device's display with. **Disk-writer residual (2026-10-03):** the cached
  approver list sits in the plaintext vault row (the lock screen needs it), so
  someone who can rewrite a locked device's disk could swap an approver's key and
  receive the RUK through the next remote unlock (the code still matches: it depends
  only on K). A copy sealed under the DEK is checked at every unlock and turns remote
  unlock off on a mismatch — detection after the fact, not prevention; such a writer
  can usually also tamper with the cached app code. **Revocation exists since
  2026-09-20** and re-keys: removing an approver generates a fresh RUK, hands it
  to every device that stays, re-wraps the DEK under it, and clears the removed
  device's mailbox invite. Delivery happens *before* the re-wrap, so a failure
  aborts with the old key still valid for everyone rather than leaving the vault
  wrapped under a key nobody holds; the operation is idempotent and converges on
  retry. A failure *part-way* is not "nothing changed": the device being removed
  can still unlock until it is run again (the error says so since 2026-10-03).
  Since 2026-10-05 the new key is **staged** in the vault (`dekWrappedByRukNext`)
  *before* it is handed out, so the ones already handed it can unlock too —
  they used to hold a key that opened nothing, worst of all after a killed tab,
  which no error reported. While a removal is unfinished, two wraps open the
  vault: the old key (still held by the device being removed — as before) and the
  staged one (held only by approvers that stay). A re-issue after a re-key stages
  the same way. First-time enrolment follows the
  same order since 2026-10-03 (it used to wrap first). Removing the last approver turns the feature off instead of leaving a
  dead wrap. **Honest limit:** rotation protects this disk *from here on* — a
  disk image taken **before** the removal is still openable with the copy that
  device already has, because a key cannot be un-copied. (Before this there was
  no per-approver removal at all, the teardown rotated nothing, and the receiving
  device discarded any re-issued invite, so a re-key silently failed to land.)
  Residual: trust is only as strong as the
  syncPassword (the same anchor as content) — the fingerprint match is the backstop.
- **Remote wipe — recoverable DoS only.** A wipe command is a one-way, approver-
  *signed* message; a captured **PAT alone cannot forge it**. Worst case (an attacker
  holding a *trusted device's* signing key) destroys local encrypted data the
  attacker could not read anyway — recoverable by re-syncing. **Delivery requires the
  protected device's app to be open and online** (it polls whether the vault is
  locked or unlocked; a powered-off/closed device receives the command on next open).
  It polls **even with sync switched off** — deliberately: turning sync off to keep
  a device quiet must not silently disarm its remote wipe. Cadence: ~12 s (±30%)
  while the app is visible, locked or not; **~2 min while it is hidden** (since
  2026-10-04 — it used to be ~12 s hidden too, ~300 requests an hour from a window
  nobody was looking at), with an immediate check when it becomes visible. So a
  wipe sent to a hidden app typically lands within ~2.5 min, up to ~4 min (jitter,
  plus Chrome's once-a-minute throttling of pages hidden over 5 minutes, plus a
  slow request making the next check skip) — before, ~16 s, or ~1 min once the
  page had been hidden over 5 minutes.
  Before wiping, the protected device best-effort writes a **protected-device-signed**
  wipe confirmation (`gtd25-wipe-status-{deviceId}.json`) so the trusted device can
  show "wipe confirmed". Confirmation is not guaranteed: if the device loses network
  after receiving a valid command but before writing the status, it still wipes and
  the trusted device remains at "sent / pending confirmation".
- **Shared, file-derived wipe lifecycle.** Each trusted (approver) device derives a
  managed device's lifecycle (idle → wipe sent/pending → confirmed → decommissioned)
  from the **shared** repo files — the command, the signed wipe-status, and the
  MAC-authenticated device registry — rather than only its own local notes, so all
  trusted devices converge on the same view. **Decommission = an authenticated
  tombstone** (since 2026-10-03; it used to be the mere *absence* of the entry, which
  anyone with the PAT could arrange — disarming remote unlock and wipe on every
  approver — and a corrupt registry file dropped everyone): *purge* (only after a
  verified confirmation) replaces the device's registry entry with a MAC'd tombstone
  and deletes the command/status/unlock files; *forget* (no confirmation yet) writes
  the tombstone but intentionally leaves the wipe command **armed** so the device
  still self-wipes if it reappears. Either action removes the device from every
  trusted device's list — at their next background tick (once a minute) or Settings
  refresh. Residual: a writer can delete a tombstone before an approver has seen it. Residual: a *forgotten*
  device's still-armed command (and any later wipe-status it publishes) become bounded
  orphan files for that one deviceId — the accepted cost of "forget but stay armed".
  Any one trusted device can decommission for all of them; this is within the existing
  mutual-trust boundary (every approver can already unlock/wipe the protected device).
  Forget is **not** evidence that the wipe ran.
  - **Signed vs. advisory status (ACR-013).** Only the **confirmed** state is
    authenticated: it derives from a **device-signed** wipe-status, and the actual wipe
    only runs after the protected device verifies the **approver's signature** on the
    command. The intermediate **"sent · unconfirmed"** line is derived from the
    *unsigned* shared command file (an approver holds the protected device's verify key,
    not the other approvers') and is therefore **advisory only** — a backend/PAT writer
    could fabricate or clear a *pending* indicator, but cannot forge a confirmation or
    cause an unsigned wipe to execute. The UI labels the pending line "advisory".
  - **"Last seen" (since 2026-09-25).** While **unlocked**, a protected device
    re-publishes its own registry entry at most once a day (it needs the sync-derived
    MAC key, so never while locked); its trusted devices show the entry's MAC-verified
    `updatedAt` as "last seen", and after 14 days of silence "no activity since …".
    A backend writer can't fake a later time (the MAC covers it). **This is how a
    duress wipe shows up, by design (user's choice among three options):** a device
    wiped by its secondary passphrase sends *nothing* — no status, no removal — it
    just stops refreshing, exactly like a device left unused or lost, so neither the
    repo nor another device reveals that a coercion or a wipe happened (Scenario 3b
    and the "stays off GitHub" guarantee are unchanged). The owner removes it with the
    existing wipe-then-forget. **Residual:** the entry's plaintext `updatedAt`, and the
    git history of `gtd25-devices.json`, now show a reader of the backend (Scenario 7)
    on which days each protected device was unlocked with sync — day granularity, and
    largely visible before from its own sync pushes on the days it edited something.
- **Consistency under concurrency / backend faults.** All `remoteApproverFor` writes
  are serialized through an async mutex that re-reads the latest map inside the
  critical section, so the background status-refresh timer can no longer clobber a
  concurrent purge/forget and resurrect a removed device. Network I/O happens outside
  the lock. Operations are fault-tolerant: a transient GitHub error (e.g. a 5xx) on a
  registry/status read is treated conservatively (never a mass-decommission, never a
  wipe), per-device refresh failures are skipped and retried, purge/forget always
  remove the local entry even if remote cleanup partially fails, and a failed
  `sendRemoteWipe` records no false "command sent" state.

### Scenario 9 — QR enrolment of a new device (non-Paranoid only, both sides)

**What moves where** (`src/sync/device-enroll.ts`, `joinRepository` in `sync-engine.ts`):
- **The QR** (shown on demand by a device that syncs; single use; valid 5 min; hidden as
  soon as the new device answers): repository, **PAT**, a pairing id, the old device's
  one-time P-256 public key, a one-time 256-bit secret. **Not** the sync password.
- **The repository**, on a temporary branch `gtd25-enroll-<pairing id>` (never the default
  branch) created as **one orphan commit holding only the exchange file**: the new device's
  one-time public key, then the sync password as AES‑256‑GCM ciphertext under HKDF(ECDH ‖ QR
  secret). The new device deletes the branch once it has the answer; either side deletes it on
  cancel, mismatch or timeout (best effort), and every new "Add a device" deletes any
  `gtd25-enroll-*` branch left behind (a tab closed mid-exchange runs no cleanup).
- **Memory only**: both private keys (generated non-extractable, dropped with the dialog), the
  QR text and the derived key. Camera frames are decoded on the device — by the browser's own
  `BarcodeDetector` where there is one (Chrome on Android hands them to Google Play services'
  on-device barcode scanner; macOS and ChromeOS to their own), else by jsQR in the page — and
  the app neither stores nor sends them. The platform detector is browser/OS code outside this
  app (TCB, §4). The QR is plain text, not a URL: the phone's own camera app has nothing to open,
  so the code never lands in browser or camera-app history.
- **At the end**, on the new device, all or nothing: first, before anything changes, the
  repository must hold a snapshot this version reads and the password must open its verifier
  (a repository **without** data is refused — the next sync's first-device path would
  otherwise upload this device's data into it). Then, under the sync lock: PAT, repository and
  sync password in plaintext localSettings — exactly what typing them into Settings stores on a
  non-Paranoid device (Scenario 2, OFF column) — a fresh sync state (nothing of a repository it
  synced before carries over: an unfinished password change, a pending blob purge, the session
  caches), and a force pull (its pending changes discarded, its data replaced, a safety copy
  kept; nothing of it is uploaded). A pull that does not complete puts the previous settings
  and sync state back.

**Threats and what holds:**
- **(a) Someone sees or records the QR** (over the shoulder, a camera in the room, screen
  sharing, a screenshot or an OS screen history such as Windows Recall). 🟠 They get the
  **PAT**: Scenario 7 (read and write ciphertext, delete or tamper as a backend writer) until
  the token is replaced — **not** the content and **not** the password. The QR secret alone is
  useless without a private key. *If in doubt, replace the PAT* — the dialog says so whenever
  something looks wrong. A token that reaches further — a classic `repo` token, or one that
  can push to this app's own site, where one push runs code on every device — would make a
  photo of the QR far worse, so the old device checks the token's reach first (the same check
  as at save time) and shows no code for such a token. The check is best effort: when GitHub
  cannot be asked, the code is shown.
- **(b) They race the real device with the photographed QR.** 🟢 The first answer wins: the
  real device is told "this code was already used" and shows **no code**, so the user has
  nothing that matches and does not confirm. The old device shows a code the attacker can
  compute; it says to send only if the new device shows exactly that code. **Residual:** a
  user who confirms without looking at the new device gives the attacker the password.
- **(c) They replace the new device's request after it was written.** 🟢 The code on each
  screen comes from the ECDH secret: without one of the private keys the attacker cannot predict
  the new device's code, so the two codes differ (a 1-in-10⁶ chance of a match, one try per QR).
  The answer is written only over the exact request whose code was shown (sha check): a request
  swapped after that is refused. The new device stops when its own key disappears from the file.
- **(d) A live observer of the new device's screen who holds the QR.** 🟠 Knowing the new
  device's code, they can delete its request (the new device then says the other side
  cancelled — and that a code still shown there must not be confirmed) and post their own, after
  grinding ~10⁶ key pairs, within the QR's 5 minutes, for one whose code on the old device equals
  the code the user saw. A user who confirms then sends them the password. Accepted, with the
  warning: it needs a live view of the new device's screen as well as the QR.
- **(e) Someone else's QR.** 🟠 Scanning a QR shown by a device that is not yours makes this
  device join **their** repository: your data on this device is not uploaded (force pull), but
  what you write from then on syncs to them, and the password you then hold is theirs. A
  repository without data is refused (see "At the end"), so nothing already on this device is
  uploaded there. The dialog says to scan only codes from your own devices before the camera
  opens, and shows the repository's name next to the code. *Only scan codes from your own
  devices.*
- **(f) A crafted QR as input.** 🟢 Parsed strictly: fixed prefix, repository and token held
  to GitHub's alphabets and lengths (no path, query or header injection), pairing id, secret
  and public key exactly sized (the key an uncompressed P‑256 point), 1 KB cap. The exchange
  file is likewise validated before use — a well-formed key that is not on the curve included —
  and anything else is "tampered": nothing is sent.
- **(g) What GitHub keeps.** 🟢 for content / 🟠 for metadata. The default branch's history
  never holds the exchange. The deleted branch's commits stay until GitHub's own garbage
  collection (there is no API to force it; their SHAs are visible to a token holder through the
  events API). They hold a public key and a ciphertext that opens only with the QR secret
  (never written anywhere) **and** one of the private keys (gone with the page): forward
  secret, and **not opened by a later break of P‑256 alone** (harvest now, decrypt later needs
  the QR picture too). A reader of the backend (Scenario 7) learns that, and when, a device was
  enrolled. A branch left behind (a tab closed mid-exchange, a delete that failed offline)
  holds only its own orphan commit — it keeps none of the default branch's history reachable,
  so it does not undo the squash a password change makes — and the next "Add a device" deletes
  it.
- **(h) Paranoid Mode.** Not offered on either side, and `joinRepository` refuses with the
  Paranoid flag set: a Paranoid device keeps its sync secrets in the vault and changing where it
  syncs is behind the passphrase (Scenario 3); a QR would be a way around both.

---

## 4. Cross-cutting residual risks (true in multiple scenarios)

### Forward secrecy vs. post-compromise security — what rotation does and does not do

Two properties, often confused, neither free:
- **Forward secrecy:** a key obtained *today* does not open what was captured
  *earlier*.
- **Post-compromise security** (backward secrecy): a key obtained *earlier* does
  not open what is written *after* the owner rotates.

**Neither key here gives forward secrecy, and nothing in this design can.** The
sync content key is derived from a static password: whoever captured ciphertext
(a TLS proxy, a repo clone, git history, a disk image) and later learns the
password reads all of it, forever — Scenario 7's "harvest now, crack later". At
rest, an old disk image plus the passphrase or DEK of that time opens that image.
Forward secrecy for a multi-device store would need per-device secrets that are
not derived from the password (an enrolment ceremony between devices) — a
redesign this app does not attempt — and against a proxy that already captured
everything there is no forward secrecy to be had with a password-derived key at
all.

**Post-compromise security is what rotation buys:**
- **At rest — re-key (2026-09-22).** A fresh DEK; everything on the device
  rewritten under it (the header entry of that date has the mechanics). After
  it, a copied wrapped DEK plus the old passphrase, a removed security key, a
  revoked approver's remote-unlock key, or a DEK from a memory dump open
  **nothing written from then on**. Old ciphertext in IndexedDB free space
  (Scenario 2's forensic residue) is unreadable without the old image *and* the
  old key — the crypto-shredding the secondary-passphrase re-init already
  relied on. Until 2026-10-03 this did **not** hold with remote unlock on: the
  re-key kept the remote-unlock key, which the old image held under the old DEK,
  so a DEK from a dump opened later images through it; the re-key now hands the
  approvers a new one (or turns remote unlock off when it cannot). **What a
  re-key does not rotate:** the sync password and the PAT, kept in
  `vault.secrets` and carried over — whoever had the DEK read them too. After a
  storage or memory copy, change the sync password and revoke the token as well
  (Settings says so next to *Re-key*).
- **On the wire — changing the sync password (complete since 2026-09-22).**
  Derives a new key at a new salt and rewrites everything the old key covered:
  the snapshot and changelog, every live Shared Folder blob (as one root commit
  of the blob branch), the three tier backups and the registry MACs, drops the
  migration backups, and squashes the default branch on the spot so the old-key
  objects are unreachable. Resumable from any interruption, on any device: the
  new salt and a verifier of the new key are pinned locally **and on the remote**
  (`gtd25-key-rotation.json`, since 2026-10-05), and the same password completes
  it. That file is the material the snapshot itself carries once the change
  commits — it opens the new password to offline guessing a few minutes earlier,
  nothing more. Since 2026-10-06 a change that fails **before the shared files
  moved** (a check that says "nothing was changed", or a network error before
  the blob branch's ref update) removes its own mark and pin again: left behind,
  every device refused Shared Folder uploads and skipped its remote backups until
  that device finished or forgot the change. A change resumed from an earlier
  pin, or one whose ref update may have landed, keeps both (its files may be
  under the new key). While a change is unfinished, the device that started it also
  keeps the **previous** password and salt beside the current password (same
  storage, same protection), so a retry after the commit point can still
  re-encrypt what the old key covers; they are dropped when the change completes
  or is forgotten. Other devices are asked for the new password on their next sync;
  what they pushed during the change is carried over re-encrypted, and what they
  had not pushed is kept and pushed once the new password is entered there
  (until 2026-10-05 the changelog was emptied at the commit point and both were
  lost). Since 2026-10-05 each tier backup is re-encrypted **as it was** (its own
  content and time) instead of being overwritten with the current snapshot: the
  hourly/daily/weekly restore points survive a password change — and so does
  what they hold (a task deleted yesterday stays in the daily backup, under the
  new key, until that tier is next refreshed). Registry entries and tombstones of
  every device are re-MACed (only this device's was), so a forgotten device's
  tombstone keeps counting. Until 2026-09-22 the change re-encrypted the snapshot
  only and made every shared file unreadable.

**What rotation does not do**, said once so no scenario has to hedge: it does
not un-copy — a clone, proxy log or disk image taken before the rotation stays
exactly as readable as it was, to whoever holds its key. It does not erase —
IndexedDB does not securely delete overwritten pages, and GitHub garbage-collects
unreachable objects on its own schedule. And it is only as good as its trigger:
the app cannot know a key leaked. **Re-key after removing a security key or a
trusted device, after typing the passphrase on a machine you do not trust, and
after any suspected copy of the device's storage** (Recommendation 10).

### Trusted Computing Base (TCB) — what you implicitly trust (ACR-016)
All of this app's protections assume the code running in your browser is the code we
shipped. The following are **inside the TCB**: compromising any one is equivalent to a
full client compromise, and **no in-app control (Paranoid Mode, lock screen, wipes)
defends against it**:
- **The hosting origin (GitHub Pages).** Whoever can serve content at the app's origin
  can serve **malicious same-origin JavaScript**, which can read the DEK and all
  decrypted data while unlocked. Same-origin XSS has identical impact — hence the
  strict no-`dangerouslySetInnerHTML` posture and URL sanitization.
- **The build & deploy pipeline and dependency tree.** A poisoned dependency, a
  compromised CI step, or a tampered release artifact is full client compromise.
- **The service worker.** It is same-origin, persistent, and intercepts navigations; a
  malicious SW update is full compromise. The update prompt and the commit check
  (`version.json`) are **not** controls against it: they read the same origin
  and channel the attacker controls — a malicious deploy can ship a `version.json`
  naming the running commit, the prompt then stays silent, and the waiting worker
  activates at the next cold start. They detect accidental staleness only; real
  assurance would need signed releases.
- **The browser, OS, and any installed extensions.** Extensions with host access and
  local malware can read the heap while unlocked; these are **out of scope** unless
  separately mitigated (use a trusted device; that is the point of Paranoid Mode's
  "untrusted device" guidance being about *typing the passphrase*, not about defeating
  a compromised browser).

**Defense-in-depth (not a substitute for the above):** the production `index.html`
ships a **Content-Security-Policy** meta. The full policy, so the gaps are
visible: `default-src 'self'`; `script-src 'self' 'wasm-unsafe-eval'`;
`style-src 'self' 'unsafe-inline'`; `img-src 'self' data: blob:`;
`font-src 'self' data:`; `connect-src 'self' https://api.github.com`;
`worker-src 'self' blob:`; `manifest-src 'self'`; `object-src 'none'`;
`base-uri 'self'`; `form-action 'self'`. `img-src` allowed **any https host**
until 2026-09-20, which left an injected script a beacon to anywhere it liked;
nothing in the app loads a remote image, so it was removed and the exfiltration
claim below holds for images — not for exfiltration in general: `connect-src`
allows `api.github.com`, where an injected script can write to a gist with its
own token, and CSP does not govern top-level navigation or WebRTC; only
`script-src` is a meaningful barrier. `'unsafe-inline'` for styles remains, for runtime-injected
Tailwind. This raises the bar for injected-script and exfiltration attacks but
cannot stop an attacker who can replace the served bundle itself. It is build-only (the dev server needs
inline/eval for HMR).

`'wasm-unsafe-eval'` (added 2026-07-24) permits **WebAssembly compilation only — not JS
`eval`** — and is required by the Argon2id vault KDF (hash-wasm). Residual: a script
that already executes on the origin could compile attacker-supplied wasm bytes, but
script execution on the origin is already the game-over condition above; no new
injection vector is opened. **Incident note:** from the CSP's introduction (2026-06-09)
until this fix, every Argon2id operation threw in production — vaults upgraded to
Argon2id during 2026-06-05→09 could not passphrase-unlock (masked in practice by
relaxed unlock / the PRF security key), secondary-passphrase setup failed, and the
transparent PBKDF2→Argon2id upgrade rejected an otherwise-successful unlock's promise.
That upgrade is now **fail-safe** (caught + recorded to diagnostics; the unlock stands),
and `setSecondaryPassphrase` reports KDF failures as a clear user-facing error.

**Backup retention caveat:** enabling Paranoid Mode stops *new* backups but does **not**
retroactively delete remote backups created earlier (while OFF). Those older plaintext
snapshots may persist in the sync repo's history until pruned/rotated. Rotate the
syncPassword and prune old backups if the earlier plaintext exposure matters.

- **Web Share Target (Android "share to GTD25").** The share target is **POST /
  share-target (multipart/form-data)**, so shared content travels in the request
  **body, not the URL** — this removes the earlier GET-in-query-string exposure
  (no shared title/text/url in browser history, the address bar, or SW URL logs).
  The service worker can't reach the encrypted store, so it **stashes the payload in
  Cache Storage** and redirects the app to consume it: the app **prompts the user**
  to file the share as an **Inbox task** or into the **E2E-encrypted Shared Folder**
  (a shared file's bytes always land in the Shared Folder; choosing Inbox
  additionally creates a task pointing at the file). **Residual:** the Cache stash holds
  the shared bytes/text in **plaintext** until the client consumes and deletes it
  (best-effort `caches.delete`). On a **Paranoid + locked** device the stash therefore
  persists in Cache Storage **in plaintext until the vault is unlocked** and the app
  (mounted only when unlocked) processes it — a same-origin, device-local exposure for
  the share window. Since 2026-07-29 the **lock screen says a share is being held**, so
  sharing into a locked device no longer looks like a silent failure; that notice is
  **presence-only** — it reads the stash's timestamp and renders no shared content —
  and the payload is still filed only after unlock, by the same post-unlock prompt,
  for any unlock path (passphrase, security key, remote unlock). Its only new
  disclosure is *that* a share exists to whoever holds the locked device.
  The stash lifetime is **bounded** (ACR-017): the app sweeps the
  stash on **every unlocked start** — not only on the `?shareTarget` redirect — so an
  orphaned stash (redirect lost, app next opened from the launcher) is offered if
  fresh and **purged unconsumed after 24h**; an unanswered destination prompt (or an
  explicit "ask me later") keeps the stash for the next start, so the worst-case
  plaintext window is **unchanged** — the same 24h TTL + sweep bound applies whether
  or not the user has answered; the error path clears any partial stash
  on both the SW and client ends. A shared **file** whose blob upload can't run yet
  because **sync isn't initialised at consume time** (the consume runs at startup,
  before the sync key finishes deriving) is **not dropped or half-saved**: the client
  waits briefly for sync, and if it stays unavailable keeps the stash and defers the
  **whole** payload to the next unlocked start — still within the same 24h plaintext
  bound (so the worst-case exposure window is unchanged). The SW also **caps what it stashes** (ACR-018):
  ≤ 20 files, ≤ 30 MB per file and in aggregate (mirroring the Shared Folder quota,
  which remains the authoritative consume-time check), with skipped files surfaced to
  the user. Residual: the plaintext-until-unlock window on a locked Paranoid device
  remains. Mitigation: unlock promptly, or don't share into a locked Paranoid
  device. Shares are **not** necessarily user-initiated: any website can POST to
  the share-target path (a form on its page navigates there). Since 2026-10-03 a
  share already waiting is never replaced by the next one (it used to be
  overwritten), and the prompt says to keep only what you just shared. (The bookmarklet capture still uses a GET
  `?capture` URL, which is scrubbed at the earliest point — ACR-004; since
  2026-10-03 that is before the first render (until then a locked Paranoid device
  kept the captured title and URL in the address bar until someone unlocked). Since
  2026-07-27 the manifest also declares `handle_links: 'preferred'` and registers
  the **`web+gtd:` protocol handler**, so a capture can launch the installed
  **app window** instead of a tab; its payload arrives in `?protocol=` and is
  scrubbed by the same ACR-004 path before any async work. No new capability —
  any site could already navigate to `?capture`, and both shapes run the same
  sanitiser — but two things are worth stating. **Surfacing:** a link from
  elsewhere can now bring the app window forward, which on an unlocked device
  puts content on screen; a locked Paranoid device still shows only the lock
  screen, and the browser gates the first protocol launch behind its own
  permission dialog. **Link validation:** every capture entry point is
  attacker-drivable, so a `url` param is only stored as the task's link when it
  is http(s) — a `javascript:`/`data:` value is dropped at capture time instead
  of relying solely on the render-time href sanitiser. **Since 2026-10-15** the
  manifest's `launch_handler` is `focus-existing`: a launch reaches the app
  window already open (through `window.launchQueue`, same origin check and
  sanitiser) instead of a new one. With that window **unlocked**, a `web+gtd:`
  link clicked on any page brings it to the front and files the capture at once
  — no unlock in between, which the new locked window used to force in Paranoid
  Mode. Not only `web+gtd:` links: Chrome captures a plain https link to the
  app into the app window without any prompt, so any page whose link you click
  can do this. The launching page learns nothing (data only flows in); the
  residual is unsolicited, inert Inbox tasks (an http(s) link at most — a
  phishing lure in a list you trust) and an unlocked window brought forward. A
  window whose idle time ran out locks before filing; a locked window holds up
  to 20 captures in memory until the unlock, and the locked auto-update waits
  for them. **Later the same day, Paranoid Mode got its check back:** every
  capture there asks "Add to Inbox?" (title and URL shown, nothing focused,
  closing discards) and only *Add* files it — the residual becomes a lure the
  user confirms.)
- **Metadata is never protected.** Structure, timing, due dates, status, sizes,
  and device/activity patterns leak everywhere.
- **Git history + a logging TLS proxy are append-only from the defender's view.**
  Anything ever synced may be retained by an adversary; you cannot retroactively
  un-expose it. Key rotation is **forward-secret only**.
- **The diagnostics error log is local-only plaintext.** It lives in a ring buffer
  (never synced) the user can read/copy from Settings; since 2026-07-24 it also
  **persists across reloads/updates** in plaintext `localStorage`
  (`gtd25-diagnostics-log`), because a memory-only log kept vanishing before the
  error it existed to report could be read. Bounded: 100 entries, pruned after
  **7 days**, clearable from Settings, and removed by panic-wipe's `gtd25-*`
  localStorage sweep. To keep it from becoming a content sink, `recordError` only
  ever stores the text of `Error`/string inputs (plus a capped stack); any other
  thrown/rejected value is reduced to its type (`[Object]`), so an unexpected throw
  carrying an entity payload cannot leak its fields into the log. Messages/stacks
  are length-capped, and are additionally **scrubbed before storage** (ACR-015) —
  before anything touches disk: GitHub tokens, `Authorization`/`Bearer` values,
  Web-Share-Target query content (`title`/`text`/`url`), and long high-entropy
  base64 blobs (keys/ciphertext) are replaced with `[redacted…]`. Residual: scrubbed
  error metadata (context labels + messages) now rests on disk in plaintext for up
  to a week, on Paranoid devices too — accepted for debuggability; it never holds
  task/vault content by construction.
- **Client-side timed/failure wipes only run when our code runs** — useless
  against an offline disk image or memory dump. The same applies to **remote wipe**
  (Scenario 8): it is delivered only while the protected app is open and online
  (locked or unlocked).
- **What runs while locked is minimal but no longer nil.** The full list is the
  service-worker update detector/prompt, the remote-wipe watcher and lock-screen
  unlock poll (both only when Scenario 8 is enrolled), the pomodoro clock, and
  the **locked nudge** — which reads the plaintext metadata columns of
  `taskLists`/`tasks` every 60s (never content: without the DEK the rows are
  ciphertext), writes `localSettings.lastNudgeAt`, and can fire an OS
  notification saying work is due. That last one is a "this device has pending
  work" signal that exists while locked, and it mutates IndexedDB on a
  60-second beat. The lock screen also purges an expired share stash (a
  timestamp read and a delete; no key involved). Since 2026-10-15 the
  launch-queue consumer runs too: a capture launched at a locked window is
  parsed, sanitised and held in memory (no key, no IndexedDB write) until the
  unlock files it. Taking them in turn: the service
  worker update detector/prompt stays mounted on the lock screen so a broken
  locked build can be refreshed without wiping. It can check public update
  metadata, ask a waiting service worker to activate, and reload; it does **not**
  access the DEK, decrypted content, syncPassword, or PAT. **Since 2026-10-09 it
  does that on its own** when a new build is waiting (never a bare reload), at a
  safe moment only (`lib/locked-update`): no unlock under way (`isUnlocking()`),
  no trusted-device request still open, nobody using the lock screen (text in
  the passphrase field, the wipe confirmation, a touch or key in the last 10 s),
  the ambient sound off, and no other tab with its vault open — each open tab
  holds a shared Web Lock `gtd25-unlocked` (presence only: no key, no content,
  and holding it unlocks nothing; the tab channel still carries only signals
  that reduce access); a browser without Web Locks never updates unasked. An
  update that did not take (the same build after its reload) holds the next
  unasked one off for an hour. Otherwise the banner's *Update now* remains.
  **Residual:** a passphrase being typed in the instant between the start of the
  update and its reload is lost, and a security-key touch just begun is
  cancelled — retyped or retried, nothing leaks; an interrupted trusted-device
  request runs out on its own (the approver starts again). Same-commit service
  worker refresh signals are suppressed to avoid update-banner loops. **A
  user-initiated check reports what it actually found (2026-09-22):** it waits
  for the browser's update job instead of a fixed timer, says so when nothing is
  registered to install updates or when the check did not complete, and compares
  the deployed commit against the running one, so a worker that is stuck — or
  whose script the network is rewriting (when the rewrite does not also cover
  `version.json`) — can no longer report the device as
  current. It mattered: **being able to tell whether you are running the build
  you think you are** is the first thing every other guarantee here rests on. If an update
  is detected while a Paranoid vault is **unlocked**, applying it is deferred until
  the vault is already locked; the app does **not** persist or carry the DEK across
  reloads to preserve the unlocked state. To make the lock/reload explicit, the app
  stores a short-lived, non-sensitive local marker before a Paranoid update
  (`from`/`to` build commits + timestamp only) and shows an "updated; vault locked"
  banner after the running build changes — the same for an update applied on its
  own while locked. Its countdown starts only once the app is in view and in
  focus (or touched), so an update applied while you were away is still on
  screen when you come back: with no click, it and the version indicator are
  how you learn the build changed. If remote unlock/wipe is enrolled
  (Scenario 8), an always-mounted wipe watcher polls the backend mailbox
  (conditional requests) and can run `panicWipe` on an approver-signed command while
  the app is locked **or unlocked**; the lock screen separately polls for approved
  unlock responses. That remote path uses the plaintext PAT and does not read
  decrypted task content. If the optional screen-lock grace is enabled (configurable,
  default 10 min, up to 60), screen-lock events schedule an app lock instead of
  dropping the DEK immediately; system-idle events still lock normally. This is a
  convenience/security tradeoff — a longer grace keeps the DEK resident longer.
- **The two passwords have very different strength floors:** the vault passphrase
  uses Argon2id; the **syncPassword still uses PBKDF2‑600k** (kept for cross-device
  wire compatibility). The backend's confidentiality is bounded by the weaker one.
- **Forensic residue** of pre-Paranoid plaintext may persist on disk until
  storage compaction.

---

## 5. Recommendations (prioritised)
1. **Use a private sync repo** (Scenario 6/7 hinge on this).
2. **Use a fine-grained, single-repo, least-privilege, short-expiry PAT**; rotate
   it where TLS inspection is suspected (Scenario 4).
3. **Use a strong syncPassword** (the backend's only content protection;
   PBKDF2‑600k + offline oracle ⇒ weak passwords fall — Scenario 7).
4. **On untrusted machines, enable Paranoid Mode and unlock with a security key**
   (keylogger- and at-rest-strong; Scenarios 2/3/5). **Enroll a backup authenticator**
   (a second hardware key, or a phone over hybrid transport) so a missing primary key
   never forces you back to typing the passphrase. Prefer a hardware key as the
   primary factor; treat a Google-synced phone passkey as a softer, cloud-recoverable
   convenience factor (Scenario 5). Remove lost/retired keys promptly.
5. **Keep the idle/auto-lock window short** and lock before stepping away
   (Scenario 3). If you enable the screen-lock grace (configurable, default 10 min,
   up to 60), understand that GTD25 may remain unlocked in browser memory for the
   whole grace — prefer the smallest value you can tolerate.
6. **Do setup / passphrase changes on a trusted device** (Scenario 5).
7. Treat a complex passphrase as essential; a low-entropy one is the limiting
   factor for the disk-seizure case (Scenario 2).
8. **Encrypt manual ZIP exports** (Export → passphrase or sync password). An
   unencrypted export on disk is plaintext content + metadata (Scenario 2).
9. **If you enable remote unlock/wipe** (Scenario 8): pick only devices you fully
   control as approvers, confirm the fingerprint at enrolment, never approve an
   unlock prompt you did not initiate (and check the verification code), and accept
   that the PAT is plaintext at rest while it is enabled (use a least-privilege PAT).
   Wipe confirmations are best-effort; a pending command may still have wiped the
   device if it lost network before writing the signed status.
10. **Re-key the device** (Settings → Security) after removing a security key or a
   trusted device, after typing the passphrase on a machine you do not trust, and
   whenever a copy of the device's storage plus the passphrase of that time may
   exist. Post-compromise security, not forward secrecy: what was copied stays
   readable (§4). A passphrase change re-keys by default. When the reason is a
   copy of storage or memory, **also change the sync password and revoke the
   GitHub token** — a re-key carries both over, and the copy held them.
11. **Enrol devices by QR only between your own devices, out of view** (Scenario 9): show
   the code only when the new device is ready, never screenshot it, send the password only
   when both screens show the same code, and replace the PAT if a code was seen by anyone else
   or the dialog reports someone else answered.

## 6. Summary matrix (content confidentiality)
| # | Threat | Paranoid OFF | Paranoid ON |
|---|---|---|---|
| 2 | Disk imaging | 🔴 plaintext + creds | 🟠 to passphrase/key strength; metadata leaks; forensic residue (⚠️ PAT plaintext if remote unlock/wipe enrolled — Scenario 8) |
| 3 | Memory dump | 🔴 | 🔴 if unlocked; 🟠 if locked (not guaranteed) |
| 4 | TLS interception | 🟠 content safe (sync key); PAT+metadata exposed | 🟠 same (identical wire) |
| 5 | Keylogger | 🟠 syncPassword/PAT captured | 🟠 passphrase captured; 🟢 if security-key-only & untyped |
| 6 | Repo name, no PAT | 🟢 if repo private | 🟢 if repo private |
| 7 | Backend readable | 🟠 content to syncPassword strength; metadata fully exposed | 🟠 same (no effect) |
| 8 | Remote unlock/wipe (opt-in) | n/a | 🟢 unlock is forward-secret vs disk+backend; ⚠️ PAT plaintext at rest; approver holds RUK (approver+disk = DEK); wipe = recoverable DoS with best-effort signed confirmation |
| 9 | QR enrolment (opt-in) | 🟠 a photo of the QR (on screen ≤ 5 min) = the PAT until replaced (Scenario 7; refused for over-reaching tokens); 🟢 password only after a matching code; leftovers on GitHub need the QR secret + a discarded key; 🟠 a stranger's QR joins their repo (nothing uploaded) | n/a (not offered) |

---

## 7. Keeping this document updated
Whenever a change affects the security posture — cryptography, key derivation,
what is encrypted vs. plaintext, storage locations, the sync/wire format, auth/PAT
handling, the lock/unlock or wipe flows, backups, or what runs while locked — this
file MUST be updated in the same change, and the user MUST be told what changed and
which prior threat-model conclusions it affects.
