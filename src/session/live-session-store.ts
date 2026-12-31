// IndexedDB persistence for the live session's completed results, so a hard
// refresh (or an accidental tab close) does not discard a finished batch.
//
// The store deliberately reports storage outcomes instead of treating a
// missing/blocked database as a successful write. Scheduling, retries, and
// clear-vs-write ordering live in live-session-controller.ts; this module is a
// single-attempt adapter around IndexedDB transactions.
//
// Schema v2 (D5) adds a createdAt index and a quarantine store. Restore reads
// the index newest-first with a bounded cursor (never a getAll of the whole
// store) and stops at the session limit; records that fail validation are moved
// into quarantine instead of being deleted, and valid records beyond the limit
// are left in place untouched. The v1 -> v2 upgrade preserves every existing
// record and backfills a createdAt for any record missing one so the new index
// can see it.
//
// The database is a single origin-wide store, so concurrent tabs share it. Each
// record therefore carries per-tab ownership (ownerId + heartbeatMs); every
// mutation is scoped so a tab can only ever overwrite, delete, or clear records
// it owns or that a crashed/closed peer left behind. See the ownership section
// below.
import {
  MAX_SESSION_JOBS,
  normalizeSessionJob,
  resolveAnalysisProvenance,
} from "@/audio/session-file";
import type { AnalysisJob } from "@/types/audio";

const DB_NAME = "truepeak-live-session";
// Bumped to 2 for the createdAt index that powers the bounded newest-first
// restore and the quarantine store that holds records failing validation.
const DB_VERSION = 2;
const STORE_NAME = "jobs";
const CREATED_AT_INDEX = "createdAt";
const QUARANTINE_STORE_NAME = "quarantine";
// Restore never surfaces more than the portable-session limit; the cursor stops
// here instead of scanning or loading the whole store into memory at once.
const RESTORE_LIMIT = MAX_SESSION_JOBS;

// ---------------------------------------------------------------------------
// Cross-tab ownership (finding [4]).
//
// Whether an owner is still open is answered by a Web Lock, not guessed from
// its heartbeat: every page holds a lock named after its full owner id, and the
// browser releases it when the page closes, reloads, or crashes. Frozen and
// hidden pages keep theirs. See isPeerLive for the exact rule and the heartbeat
// fallback; "live" and "closed" below mean that rule's answer.
//
// Two tabs open on the same origin share this one database. Without ownership,
// a Clear Session or a job removal in one tab wipes/deletes records another tab
// persisted, destroying that peer's only crash-recovery copy. Every record this
// tab writes is stamped with a per-tab ownerId and a heartbeatMs timestamp:
//
//   * ownerId is this tab's persisted sessionStorage id joined to a nonce held
//     only in memory for this script evaluation (see resolveOwnerId). The
//     sessionStorage half alone is NOT distinct in any other tab: a browsing
//     context created by cloning (Chrome/Edge/Firefox/Safari "Duplicate Tab",
//     some session restores) starts with a copy of the original's session
//     storage, so the clone would resolve the exact same id. The in-memory
//     nonce fixes that -- a clone gets a fresh JS context, so it mints its own
//     nonce even though its sessionStorage was copied.
//   * A tab may overwrite/delete/clear ONLY records whose full ownerId (stored
//     half + nonce) matches its own, legacy rows with no owner (pre-ownership
//     data, treated as stale-owned), or foreign rows whose owner has closed.
//     A live peer's row is left strictly untouched -- this is what stops a
//     cloned tab from clearing or deleting the original's rows just because it
//     inherited the same sessionStorage id.
//   * Restore SURFACES every valid row view-only (showing a completed result
//     mutates nothing), and ADOPTS (re-stamps) own/closed/legacy rows, plus rows
//     whose stored half matches even if the nonce differs, unless that other
//     page still holds its lock (it is then a duplicated tab, not this tab's
//     previous load) -- without locks, a plain reload of
//     this same tab re-evaluates the script (new nonce) but keeps the same
//     sessionStorage, so without this the reloaded tab could not reclaim its
//     own just-written rows until they aged past the stale window. This
//     relaxation is restore-only: write/delete/clear never use it, so it can
//     never become a way for a cloned tab to destroy the original's data. A
//     live peer's fresh row is surfaced but left owned by the peer -- only the
//     mutating write/delete/clear paths withhold it. Surfacing (not withholding)
//     on restore is what keeps single-tab recovery working after an accidental
//     close when locks are unavailable: the per-tab ownerId dies with the tab, so
//     within the stale window the reopened tab's OWN just-closed rows are then
//     indistinguishable from a live peer's; withholding them there would silently
//     discard the finished batch.
//   * heartbeatMs is set on every write. A periodic timer keeps it fresh only
//     while the tab holds no lock, because then it is the one sign that the tab
//     is open. A tab with a lock leaves its rows alone: touching a timestamp
//     makes IndexedDB rewrite the whole record, timeline included.
const OWNER_STORAGE_KEY = "truepeak-live-session-owner";
// A tab with no usable sessionStorage (private mode, storage disabled) shares
// this fixed id for its stored half. That disables cross-tab protection for
// such a tab's stored half -- matching the pre-ownership behaviour, so it is
// no worse than before -- but the per-load nonce still applies on top of it
// (see resolveOwnerId), and the stored half is identical on the next load, so
// same-tab refresh recovery still works via the restore-only relaxation above.
const FALLBACK_OWNER_ID = "truepeak-live-session-fallback-owner";
// Joins the persisted (sessionStorage) half of an owner id to the in-memory
// per-load nonce. Chosen so it cannot collide with a mintOwnerId() output
// (crypto.randomUUID hyphens, or the base36/base36 fallback format).
const OWNER_ID_SEPARATOR = "::";
// Fallback for owners a lock cannot vouch for: a foreign record whose owner has
// not refreshed within this window is treated as a crashed/closed tab's
// leftover: adoptable. Two minutes rides out a
// backgrounded or GC-paused tab and a slow write cycle, yet reclaims a genuinely
// dead tab's copy promptly. Tabs without a lock refresh well inside it.
const STALE_AFTER_MS = 2 * 60 * 1000;
// Comfortably under half the stale window, so an active tab refreshes at least
// twice before it could be judged stale even if a tick is missed.
const HEARTBEAT_INTERVAL_MS = 45 * 1000;
const OWNER_LOCK_PREFIX = "truepeak-live-session-owner:";
// Marks a page that is parked in the back/forward cache (see suspendOwnership).
const SUSPENDED_OWNER_PREFIX = "truepeak-live-session-suspended:";
// A lock request for a unique name and a lock query both answer within
// milliseconds. If the browser never answers, storage work continues instead of
// hanging: this page's stamps make no lock claim, and other pages' rows are
// judged by isPeerLive's rules for a missing answer.
const LOCK_ANSWER_TIMEOUT_MS = 1000;

export interface LiveSessionOwnershipOptions {
  /** Overrides the sessionStorage-derived tab id. Injected by tests. */
  ownerId?: string;
  /** Overrides Date.now() for deterministic heartbeats. Injected by tests. */
  now?: number;
  /** Overrides the staleness window. Injected by tests. */
  staleAfterMs?: number;
}

let cachedStoredOwnerId: string | null = null;

function mintOwnerId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // crypto access can throw in locked-down contexts; fall through.
  }
  return `owner-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Minted once, the moment this module is evaluated -- i.e. once per page load,
// including a duplicated tab, which gets a fresh JS context of its own even
// though it inherits a copy of sessionStorage. Held only in memory, so a
// cloned sessionStorage can never carry it over.
const LOAD_NONCE = mintOwnerId();

// This tab's persisted id: a sessionStorage-persisted uuid when possible, else
// a fixed shared fallback. Cached so every operation in one page uses a single
// id. This is only the STORED half of ownership -- see resolveOwnerId, which
// is what every caller in this module actually uses.
function resolveStoredOwnerId(): string {
  if (cachedStoredOwnerId != null) {
    return cachedStoredOwnerId;
  }
  try {
    if (typeof sessionStorage !== "undefined") {
      const existing = sessionStorage.getItem(OWNER_STORAGE_KEY);
      if (typeof existing === "string" && existing.length > 0) {
        cachedStoredOwnerId = existing;
        return existing;
      }
      const minted = mintOwnerId();
      sessionStorage.setItem(OWNER_STORAGE_KEY, minted);
      cachedStoredOwnerId = minted;
      return minted;
    }
  } catch {
    // sessionStorage can be unavailable or throw (private mode, quota). Use the
    // fixed fallback so recovery still degrades gracefully.
  }
  cachedStoredOwnerId = FALLBACK_OWNER_ID;
  return cachedStoredOwnerId;
}

// This tab's effective owner id: the persisted half (above) joined to the
// in-memory LOAD_NONCE. The persisted half alone is not unique to this tab --
// a duplicated tab inherits a copy of sessionStorage and would resolve the
// same one -- so every write/delete/clear ownership check below is scoped to
// the FULL id. Restore additionally accepts a stored-half-only match (see
// isRestoreAdoptable) so a plain reload of this same tab, which mints a new
// nonce, can still reclaim its own rows without waiting out the stale window.
function resolveOwnerId(): string {
  return `${resolveStoredOwnerId()}${OWNER_ID_SEPARATOR}${LOAD_NONCE}`;
}

// The persisted (sessionStorage) half of a full owner id, i.e. everything
// before the nonce separator. Two tabs sharing this value either are the same
// tab across a reload, or are a duplicated tab pair -- isRestoreAdoptable is
// the only place that distinction is deliberately not made.
function storedOwnerPart(ownerId: string): string {
  const separatorIndex = ownerId.indexOf(OWNER_ID_SEPARATOR);
  return separatorIndex === -1 ? ownerId : ownerId.slice(0, separatorIndex);
}

function recordOwnerId(record: Record<string, unknown>): string | null {
  const ownerId = record.ownerId;
  return typeof ownerId === "string" && ownerId.length > 0 ? ownerId : null;
}

function recordHeartbeat(record: Record<string, unknown>): number | null {
  const heartbeat = record.heartbeatMs;
  return typeof heartbeat === "number" && Number.isFinite(heartbeat) ? heartbeat : null;
}

function lockManager(): LockManager | null {
  try {
    return typeof navigator !== "undefined" ? navigator.locks ?? null : null;
  } catch {
    return null;
  }
}

function withTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timeoutId = setTimeout(() => resolve(fallback), LOCK_ANSWER_TIMEOUT_MS);
    promise.then(
      (value) => {
        clearTimeout(timeoutId);
        resolve(value);
      },
      () => {
        clearTimeout(timeoutId);
        resolve(fallback);
      },
    );
  });
}

let tabOwnershipStarted = false;
let releaseOwnerLock: (() => void) | null = null;
let ownerLockSettled: Promise<void> = Promise.resolve();
// True when this page may own rows stamped before its lock was granted (or while
// it had none). Those depend on their heartbeat, so the timer has to refresh them
// once more, which adds the lock claim.
let hasStampsWithoutLock = false;

function requestOwnerLock(locks: LockManager): void {
  const ownerId = resolveOwnerId();
  ownerLockSettled = new Promise((settled) => {
    locks
      .request(`${OWNER_LOCK_PREFIX}${ownerId}`, () =>
        new Promise<void>((release) => {
          releaseOwnerLock = release;
          try {
            localStorage.removeItem(`${SUSPENDED_OWNER_PREFIX}${ownerId}`);
          } catch {
            // The marker expires on its own.
          }
          settled();
        }),
      )
      .catch(() => {
        releaseOwnerLock = null;
        settled();
      });
  });
}

// A page that goes into the back/forward cache gives up its lock and leaves a
// timestamped marker instead. Keeping the lock there would cost the user the
// cached page: Chromium evicts it as soon as another TruePeak tab asks which
// locks are held ("weblocks-contention"), and the web platform tests expect a
// page that holds a lock not to be cached at all. The marker keeps the parked
// page's rows protected for the stale window, as its last heartbeat always did.
// `persisted` is false for a close or a reload, where the browser drops the lock.
function suspendOwnership(event: PageTransitionEvent): void {
  if (!event.persisted || !releaseOwnerLock) {
    return;
  }
  try {
    localStorage.setItem(
      `${SUSPENDED_OWNER_PREFIX}${resolveOwnerId()}`,
      String(Date.now()),
    );
  } catch {
    return; // no marker, so keep the lock: protecting the rows comes first
  }
  releaseOwnerLock();
  releaseOwnerLock = null;
}

/**
 * Hold this page's owner lock for as long as the page is open, so other tabs
 * can tell its rows apart from a closed tab's. Safe to call more than once.
 */
export function startTabOwnership(): void {
  const locks = lockManager();
  if (tabOwnershipStarted || typeof window === "undefined" || !locks) {
    return;
  }
  tabOwnershipStarted = true;
  requestOwnerLock(locks);
  window.addEventListener("pagehide", suspendOwnership);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && !releaseOwnerLock) {
      requestOwnerLock(locks);
    }
  });
}

interface PeerLiveness {
  /** Taken before the lock query; a row stamped later belongs to a page opened since. */
  askedAt: number;
  held: ReadonlySet<string>;
  suspended: ReadonlyMap<string, number>;
}

function readSuspendedOwners(into: Map<string, number>): void {
  try {
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(SUSPENDED_OWNER_PREFIX)) {
        continue;
      }
      const suspendedAt = Number(localStorage.getItem(key));
      if (Date.now() - suspendedAt <= STALE_AFTER_MS) {
        into.set(key.slice(SUSPENDED_OWNER_PREFIX.length), suspendedAt);
      } else {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Without localStorage no page can have parked itself this way.
  }
}

// Which pages are open right now, or null when the browser cannot say.
async function readPeerLiveness(): Promise<PeerLiveness | null> {
  const locks = lockManager();
  if (!locks) {
    return null;
  }
  const askedAt = Date.now();
  const suspended = new Map<string, number>();
  // Read on both sides of the query: a page being parked or restored meanwhile
  // is always covered by its marker or its lock.
  readSuspendedOwners(suspended);
  const snapshot = await withTimeout<LockManagerSnapshot | null>(locks.query(), null);
  if (!snapshot) {
    return null;
  }
  readSuspendedOwners(suspended);
  const held = new Set<string>();
  for (const lock of snapshot.held ?? []) {
    if (lock.name?.startsWith(OWNER_LOCK_PREFIX)) {
      held.add(lock.name.slice(OWNER_LOCK_PREFIX.length));
    }
  }
  return { askedAt, held, suspended };
}

export interface OwnershipStamp {
  ownerId: string;
  now: number;
  /** True once this page holds its lock, so its stamps can say so. */
  lockHeld: boolean;
}

interface OwnershipContext extends OwnershipStamp {
  staleAfterMs: number;
  peers: PeerLiveness | null;
}

export function currentOwnershipStamp(
  options: LiveSessionOwnershipOptions = {},
): OwnershipStamp {
  const ownerId = options.ownerId ?? resolveOwnerId();
  return {
    ownerId,
    now: options.now ?? Date.now(),
    lockHeld: releaseOwnerLock !== null && ownerId === resolveOwnerId(),
  };
}

// IndexedDB transactions commit as soon as they are idle, so everything
// ownership needs is resolved before one starts. The stamp is taken last: one
// that claims the lock must be later than the moment the lock was granted.
export async function resolveOwnership(
  options: LiveSessionOwnershipOptions = {},
): Promise<OwnershipContext> {
  await withTimeout(ownerLockSettled, undefined);
  const peers = await readPeerLiveness();
  const stamp = currentOwnershipStamp(options);
  if (!stamp.lockHeld) {
    hasStampsWithoutLock = true;
  }
  return {
    ...stamp,
    staleAfterMs: options.staleAfterMs ?? STALE_AFTER_MS,
    peers,
  };
}

// Whether a record belongs to another page that is still open.
//
//   * Its owner holds the lock: open, however old the heartbeat is. This covers
//     hidden, frozen, and duplicated tabs.
//   * Its owner had the lock when it stamped the row, holds none now, and is not
//     parked in the back/forward cache: closed, however fresh the heartbeat is.
//     Only a stamp made after we asked is excepted, because that page opened
//     too late to be in the answer.
//   * Its owner had the lock when it stamped the row, but the browser did not
//     answer: open. A page with a lock does not refresh its heartbeat, so an old
//     one proves nothing, and deleting an open tab's only recovery copy is worse
//     than keeping a closed tab's until the next answer.
//   * Anything else (no lock support, a tab still running a release without
//     locks, a parked page): open while its last sign of life is recent.
//
// `ownerLock` repeats the owner id instead of being a flag, so a release without
// locks that adopts the row, and keeps fields it does not know, cannot leave a
// claim that its own id is backed by a lock.
function isPeerLive(record: Record<string, unknown>, context: OwnershipContext): boolean {
  const owner = recordOwnerId(record);
  if (owner === null || owner === context.ownerId) {
    return false;
  }
  const { peers } = context;
  if (peers?.held.has(owner)) {
    return true;
  }
  if (!peers && record.ownerLock === owner) {
    return true;
  }
  const heartbeat = recordHeartbeat(record);
  const suspendedAt = peers?.suspended.get(owner);
  if (
    peers &&
    suspendedAt === undefined &&
    record.ownerLock === owner &&
    (heartbeat === null || heartbeat < peers.askedAt)
  ) {
    return false;
  }
  if (heartbeat === null && suspendedAt === undefined) {
    return false; // owned but unheartbeated: cannot prove a live peer, so adopt
  }
  return context.now - Math.max(heartbeat ?? 0, suspendedAt ?? 0) <= context.staleAfterMs;
}

// Whether this tab may overwrite, delete, or clear a record outright: anything
// except a live peer's row, which must never be touched. That includes its own
// rows and legacy rows with no owner. Deliberately strict on ownership (no
// stored-half fallback): a duplicated tab shares the stored half by
// construction, and must never be able to overwrite, delete, or clear the
// original's rows just because of that. See isRestoreAdoptable for the
// read-only path's relaxed rule.
function isClaimable(record: Record<string, unknown>, context: OwnershipContext): boolean {
  return !isPeerLive(record, context);
}

// Restore-only relaxation of isClaimable: a foreign row is also adoptable here
// when its stored owner shares this tab's persisted (sessionStorage) half,
// even though the in-memory nonce differs. That covers a plain reload of this
// same tab, whose previous script evaluation minted a different nonce and
// whose heartbeat may still look fresh. An owner that still holds its lock is
// not a previous load but a duplicated tab's original, so it is excluded:
// adopting its rows would let this tab's next clear delete them. Never used by
// write, delete, or clear (rule: adoptable on restore only).
export function isRestoreAdoptable(
  record: Record<string, unknown>,
  context: OwnershipContext,
): boolean {
  if (isClaimable(record, context)) {
    return true;
  }
  const owner = recordOwnerId(record);
  return (
    owner !== null &&
    !context.peers?.held.has(owner) &&
    storedOwnerPart(owner) === storedOwnerPart(context.ownerId)
  );
}

export function stampOwnership<T extends Record<string, unknown>>(
  record: T,
  { ownerId, now, lockHeld }: OwnershipStamp,
): T & { ownerId: string; heartbeatMs: number; ownerLock: string | null } {
  return { ...record, ownerId, heartbeatMs: now, ownerLock: lockHeld ? ownerId : null };
}

export type LiveSessionStoreOperation = "open" | "read" | "write" | "delete" | "clear";
export type LiveSessionStoreProblemStatus = "unavailable" | "blocked" | "failed";

export interface LiveSessionStoreProblem<
  Operation extends LiveSessionStoreOperation = LiveSessionStoreOperation,
> {
  operation: Operation;
  status: LiveSessionStoreProblemStatus;
  message: string;
}

interface LiveSessionStoreOpenSuccess {
  operation: "open";
  status: "committed";
  database: IDBDatabase;
}

type LiveSessionStoreOpenOutcome =
  | LiveSessionStoreOpenSuccess
  | LiveSessionStoreProblem<"open">;

export type LiveSessionMutationOperation = "write" | "delete" | "clear";

export type LiveSessionMutationOutcome<
  Operation extends LiveSessionMutationOperation = LiveSessionMutationOperation,
> =
  | {
      operation: Operation;
      status: "committed";
      /** Number of requested records affected; clear uses zero. */
      count: number;
      /** Records left in place because another open tab owns them (delete and clear). */
      keptForPeersCount?: number;
    }
  | {
      operation: Operation;
      status: "empty";
      count: 0;
    }
  | LiveSessionStoreProblem<Operation>;

export type LiveSessionReadOutcome =
  | {
      operation: "read";
      status: "committed" | "empty";
      jobs: AnalysisJob[];
      /** Records present in the live store when the bounded restore began. */
      totalRecordCount: number;
      /**
       * Records that failed the shared untrusted-session normalizer and were
       * moved into the quarantine store during this restore (never deleted).
       */
      invalidRecordCount: number;
      /**
       * Records left untouched in the live store beyond the restore cap: the
       * cursor stops once the cap is filled and never visits or deletes them.
       */
      overflowRecordCount: number;
    }
  | LiveSessionStoreProblem<"read">;

export interface LiveSessionStore {
  read(): Promise<LiveSessionReadOutcome>;
  write(jobs: AnalysisJob[]): Promise<LiveSessionMutationOutcome<"write">>;
  delete(jobIds: string[]): Promise<LiveSessionMutationOutcome<"delete">>;
  clear(): Promise<LiveSessionMutationOutcome<"clear">>;
}

function describeError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === "string" && error) {
    return error;
  }
  return fallback;
}

function requestError(request: IDBRequest, fallback: string): string {
  try {
    return describeError(request.error, fallback);
  } catch {
    return fallback;
  }
}

function hasUsableCreatedAt(record: Record<string, unknown>): boolean {
  return typeof record.createdAt === "string" && record.createdAt.length > 0;
}

// A record that lacks a string createdAt is invisible to the createdAt index,
// which would leave it unreachable by the restore cursor: neither restorable nor
// quarantinable. Derive the most faithful timestamp available so the record
// keeps a sensible newest-first position, falling back to the epoch when nothing
// usable exists. Both branches return a canonical ISO string.
const EPOCH_ISO = new Date(0).toISOString();

function deriveCreatedAt(record: Record<string, unknown>): string {
  const result = record.result;
  if (result && typeof result === "object") {
    const analyzedAt = (result as Record<string, unknown>).analyzedAt;
    if (typeof analyzedAt === "string" && Number.isFinite(Date.parse(analyzedAt))) {
      return analyzedAt;
    }
  }
  return EPOCH_ISO;
}

// v1 -> v2 upgrade. Runs inside the open request's versionchange transaction, so
// all of it commits atomically before the connection resolves. It is
// deliberately non-destructive: existing records are preserved, records missing
// a usable createdAt are backfilled so the new index can see them, the createdAt
// index is created, and a quarantine store is added for the restore path. The
// backfill only runs when an existing store is being upgraded; a freshly created
// store has nothing to migrate.
function migrateLiveSessionDatabase(request: IDBOpenDBRequest): void {
  const database = request.result;
  const transaction = request.transaction;

  let store: IDBObjectStore;
  let hadExistingStore: boolean;
  if (database.objectStoreNames.contains(STORE_NAME)) {
    if (!transaction) {
      throw new Error(
        "Live-session upgrade is missing its versionchange transaction.",
      );
    }
    store = transaction.objectStore(STORE_NAME);
    hadExistingStore = true;
  } else {
    store = database.createObjectStore(STORE_NAME, { keyPath: "id" });
    hadExistingStore = false;
  }

  if (!store.indexNames.contains(CREATED_AT_INDEX)) {
    store.createIndex(CREATED_AT_INDEX, "createdAt", { unique: false });
  }

  if (hadExistingStore) {
    // Creating the index above only captures records that already have a
    // createdAt. Walk the existing records and backfill the rest so the update
    // adds them to the index too; no record is dropped as a migration side
    // effect.
    const cursorRequest = store.openCursor();
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;
      const record = cursor.value as Record<string, unknown> | null | undefined;
      if (record && typeof record === "object" && !hasUsableCreatedAt(record)) {
        cursor.update({ ...record, createdAt: deriveCreatedAt(record) });
      }
      cursor.continue();
    };
  }

  if (!database.objectStoreNames.contains(QUARANTINE_STORE_NAME)) {
    database.createObjectStore(QUARANTINE_STORE_NAME, { keyPath: "id" });
  }
}

// A blocked open request can later succeed after this promise has already
// reported `blocked`. Keep the success handler alive and close that late
// connection instead of leaking an unowned database handle. Every owned
// connection also closes itself when another tab requests a version upgrade.
function openDatabase(): Promise<LiveSessionStoreOpenOutcome> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve({
      operation: "open",
      status: "unavailable",
      message: "IndexedDB is not available in this environment.",
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let upgradeError: unknown;

    const finish = (outcome: LiveSessionStoreOpenOutcome) => {
      if (settled) {
        if (outcome.status === "committed") {
          outcome.database.close();
        }
        return;
      }

      settled = true;
      resolve(outcome);
    };

    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        try {
          migrateLiveSessionDatabase(request);
        } catch (error) {
          upgradeError = error;
          try {
            request.transaction?.abort();
          } catch {
            // The open request's error handler remains the authoritative result.
          }
        }
      };

      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => database.close();
        finish({ operation: "open", status: "committed", database });
      };

      request.onerror = () => {
        finish({
          operation: "open",
          status: "failed",
          message: describeError(
            upgradeError,
            requestError(request, "IndexedDB could not be opened."),
          ),
        });
      };

      request.onblocked = () => {
        finish({
          operation: "open",
          status: "blocked",
          message: "IndexedDB is blocked by another open TruePeak tab.",
        });
      };
    } catch (error) {
      finish({
        operation: "open",
        status: "failed",
        message: describeError(error, "IndexedDB could not be opened."),
      });
    }
  });
}

function mapOpenProblem<Operation extends Exclude<LiveSessionStoreOperation, "open">>(
  operation: Operation,
  outcome: LiveSessionStoreProblem<"open">,
): LiveSessionStoreProblem<Operation> {
  return {
    operation,
    status: outcome.status,
    message: outcome.message,
  };
}

async function withDatabase<
  Operation extends Exclude<LiveSessionStoreOperation, "open">,
  Outcome,
>(
  operation: Operation,
  run: (database: IDBDatabase) => Promise<Outcome>,
): Promise<Outcome | LiveSessionStoreProblem<Operation>> {
  const opened = await openDatabase();
  if (opened.status !== "committed") {
    return mapOpenProblem(operation, opened);
  }

  try {
    return await run(opened.database);
  } catch (error) {
    return {
      operation,
      status: "failed",
      message: describeError(error, `IndexedDB ${operation} failed.`),
    };
  } finally {
    opened.database.close();
  }
}

interface MutationTally {
  count: number;
  keptForPeers: number;
}

// A mutation is committed only when the transaction's complete event fires.
// Request success is intentionally insufficient: the transaction may still be
// aborted later (for example under quota pressure). `apply` drives the requests
// and reports how many records it actually mutated through the shared counter,
// because ownership scoping means the affected count is only known after the
// per-record ownership checks resolve, not up front.
function runMutation<Operation extends LiveSessionMutationOperation>(
  database: IDBDatabase,
  operation: Operation,
  apply: (store: IDBObjectStore, committed: MutationTally, transaction: IDBTransaction) => void,
  storeNames: string | string[] = STORE_NAME,
): Promise<LiveSessionMutationOutcome<Operation>> {
  return new Promise((resolve) => {
    let settled = false;
    const committed: MutationTally = { count: 0, keptForPeers: 0 };

    const finish = (outcome: LiveSessionMutationOutcome<Operation>) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    try {
      const transaction = database.transaction(storeNames, "readwrite");

      transaction.oncomplete = () => {
        finish({
          operation,
          status: "committed",
          count: committed.count,
          ...(committed.keptForPeers > 0 ? { keptForPeersCount: committed.keptForPeers } : {}),
        });
      };
      transaction.onerror = () => {
        finish({
          operation,
          status: "failed",
          message: describeError(transaction.error, `IndexedDB ${operation} failed.`),
        });
      };
      transaction.onabort = () => {
        finish({
          operation,
          status: "failed",
          message: describeError(transaction.error, `IndexedDB ${operation} was aborted.`),
        });
      };

      try {
        apply(transaction.objectStore(STORE_NAME), committed, transaction);
      } catch (error) {
        try {
          transaction.abort();
        } catch {
          // The explicit failed outcome below still settles the operation.
        }
        finish({
          operation,
          status: "failed",
          message: describeError(error, `IndexedDB ${operation} failed.`),
        });
      }
    } catch (error) {
      finish({
        operation,
        status: "failed",
        message: describeError(error, `IndexedDB ${operation} failed.`),
      });
    }
  });
}

export async function writeLiveSessionJobs(
  jobs: AnalysisJob[],
  options: LiveSessionOwnershipOptions = {},
): Promise<LiveSessionMutationOutcome<"write">> {
  const withResults = jobs.filter(
    (job): job is AnalysisJob & { result: NonNullable<AnalysisJob["result"]> } =>
      job.result != null,
  );
  if (!withResults.length) {
    return { operation: "write", status: "empty", count: 0 };
  }

  // Keep this tab's rows looking alive to peers for as long as it stays open.
  ensureHeartbeatTimer();

  return withDatabase("write", async (database) => {
    const ownership = await resolveOwnership(options);
    return runMutation(database, "write", (store, committed) => {
      withResults.forEach((job) => {
        const base = {
          id: job.id,
          fileName: job.fileName,
          mimeType: job.mimeType,
          createdAt: job.createdAt,
          ...(job.addedIndex ? { addedIndex: job.addedIndex } : {}),
          provenance: resolveAnalysisProvenance(job),
          result: job.result,
        };
        // A record whose createdAt is not a usable ISO string would be invisible
        // to the createdAt index: counted by count(), but never restored, never
        // quarantined, and reported as permanent phantom overflow. Every current
        // caller supplies a valid ISO string; this guard keeps that invariant if
        // a future job-creation path slips.
        const withCreatedAt = hasUsableCreatedAt(base)
          ? base
          : { ...base, createdAt: deriveCreatedAt(base) };
        const record = stampOwnership(withCreatedAt, ownership);

        // Read-before-write: never overwrite a live peer's row. Own, legacy, and
        // stale rows are claimable and receive this tab's fresh ownership stamp.
        const existingRequest = store.get(job.id);
        existingRequest.onsuccess = () => {
          const existing = existingRequest.result as Record<string, unknown> | undefined;
          if (!existing || isClaimable(existing, ownership)) {
            store.put(record);
            committed.count += 1;
          }
        };
      });
    });
  });
}

export async function deleteLiveSessionJobs(
  jobIds: string[],
  options: LiveSessionOwnershipOptions = {},
): Promise<LiveSessionMutationOutcome<"delete">> {
  const uniqueJobIds = [...new Set(jobIds.filter((jobId) => jobId.length > 0))];
  if (!uniqueJobIds.length) {
    return { operation: "delete", status: "empty", count: 0 };
  }

  return withDatabase("delete", async (database) => {
    const ownership = await resolveOwnership(options);
    return runMutation(database, "delete", (store, committed) => {
      uniqueJobIds.forEach((jobId) => {
        // Read-before-delete: only remove a row this tab owns or that a crashed
        // peer left behind. A live peer's recovery copy is left in place.
        const existingRequest = store.get(jobId);
        existingRequest.onsuccess = () => {
          const existing = existingRequest.result as Record<string, unknown> | undefined;
          if (!existing) {
            return;
          }
          if (isClaimable(existing, ownership)) {
            store.delete(jobId);
            committed.count += 1;
          } else {
            committed.keptForPeers += 1;
          }
        };
      });
    });
  });
}

export async function clearLiveSessionStore(
  options: LiveSessionOwnershipOptions = {},
): Promise<LiveSessionMutationOutcome<"clear">> {
  return withDatabase("clear", async (database) => {
    const ownership = await resolveOwnership(options);
    // Scoped clear: remove this tab's own rows plus adoptable stale/legacy rows
    // (opportunistic cleanup of crashed-tab and pre-ownership leftovers), but
    // leave live peers' rows intact. A blind store.clear() here would destroy
    // another open tab's only crash-recovery copy. Success is exclusively the
    // transaction's confirmed commit; the count reports rows actually removed.
    //
    // The transaction spans the quarantine store as well. Nothing else ever
    // deletes from it, so records set aside during a restore used to survive
    // every Clear Session and could only be removed by clearing site data. Both
    // stores are cleared under the same ownership rule, in one transaction, so a
    // failure rolls the whole thing back rather than half-clearing.
    return runMutation(
      database,
      "clear",
      (store, committed, transaction) => {
        const clearClaimable = (target: IDBObjectStore, counts: boolean) => {
          const cursorRequest = target.openCursor();
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) {
              return;
            }
            const record = cursor.value as Record<string, unknown> | null | undefined;
            if (!record || typeof record !== "object") {
              cursor.continue();
              return;
            }
            if (isPeerLive(record, ownership)) {
              committed.keptForPeers += 1;
            } else {
              cursor.delete();
              if (counts) {
                // Only live rows count towards the reported total: quarantined
                // rows were already removed from the visible session when they
                // were set aside, so counting them again would overstate what
                // the user just cleared.
                committed.count += 1;
              }
            }
            cursor.continue();
          };
        };

        clearClaimable(store, true);
        clearClaimable(transaction.objectStore(QUARANTINE_STORE_NAME), false);
      },
      [STORE_NAME, QUARANTINE_STORE_NAME],
    ).then((outcome) => {
      // Only retire the keep-alive once the clear has actually committed. Doing
      // it inside apply() would stop the heartbeat on a transaction that then
      // aborts, leaving the surviving rows unrefreshed and adoptable by a peer.
      if (outcome.status === "committed") {
        stopHeartbeatTimer();
      }
      return outcome;
    });
  });
}

export async function readLiveSessionJobs(
  options: LiveSessionOwnershipOptions = {},
): Promise<LiveSessionReadOutcome> {
  return withDatabase("read", async (database) => {
    const ownership = await resolveOwnership(options);
    return new Promise<LiveSessionReadOutcome>((resolve) => {
      let settled = false;
      const jobs: AnalysisJob[] = [];
      let totalRecordCount = 0;
      let quarantinedCount = 0;
      // Rows this restore claimed for the tab (own, legacy, or crashed-peer).
      // Local to the read rather than module state so a concurrent write cannot
      // race it, and so nothing outside this transaction can go stale on it.
      let claimedRecordCount = 0;
      // Invalid rows a live peer owns: left strictly in place (not restored,
      // quarantined, or deleted) and excluded from the overflow tally. VALID
      // live-peer rows are surfaced view-only rather than skipped, so they land
      // in `jobs`, not here.
      let skippedForeignCount = 0;

      const finish = (outcome: LiveSessionReadOutcome) => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };

      try {
        // readwrite: invalid records are *moved* into the quarantine store, so
        // the restore (surfaced jobs plus quarantine moves) commits or rolls
        // back as one atomic transaction.
        const transaction = database.transaction(
          [STORE_NAME, QUARANTINE_STORE_NAME],
          "readwrite",
        );
        const store = transaction.objectStore(STORE_NAME);
        const quarantine = transaction.objectStore(QUARANTINE_STORE_NAME);
        const index = store.index(CREATED_AT_INDEX);

        // count() is a key-only tally; it never deserializes record values, so
        // it stays cheap even for a store far larger than the restore cap. It is
        // issued before the cursor advances, so it reflects the pre-restore
        // total rather than the post-quarantine store size.
        const countRequest = store.count();
        countRequest.onsuccess = () => {
          totalRecordCount =
            typeof countRequest.result === "number" ? countRequest.result : 0;
        };

        // Newest-first, bounded restore. The cursor walks the createdAt index in
        // reverse and stops as soon as the cap is filled: overflow records are
        // never visited, loaded, or deleted, which avoids the whole-store scan
        // and the all-records-in-memory blow-up of the previous getAll().
        const cursorRequest = index.openCursor(null, "prev");
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor) return; // exhausted; oncomplete finalizes the outcome

          const record = cursor.value;
          // Restore is a VIEW-ONLY surface: showing a completed result never
          // mutates the stored row, so a live peer's row can be surfaced without
          // harming the peer. Claimability therefore gates only the two mutating
          // steps below (adopt-restamp and quarantine-delete), never whether a
          // valid row is restored. Withholding foreign-fresh rows here would
          // break single-tab recovery after an accidental close/crash: the
          // per-tab sessionStorage ownerId dies with the tab, so within the stale
          // window the just-closed tab's OWN rows look exactly like a live peer's
          // and would be silently dropped from the reopened tab's session. Uses
          // the restore-only isRestoreAdoptable (not isClaimable) so a plain
          // reload -- new in-memory nonce, same sessionStorage -- also adopts its
          // own rows immediately rather than waiting out the stale window.
          const claimable =
            record && typeof record === "object"
              ? isRestoreAdoptable(record as Record<string, unknown>, ownership)
              : true;

          const job = normalizeSessionJob(record);
          if (job) {
            const addedIndex = (record as Record<string, unknown>).addedIndex;
            jobs.push({
              ...job,
              ...(Number.isSafeInteger(addedIndex) ? { addedIndex: addedIndex as number } : {}),
              progressLabel: "Restored",
              restored: true,
              ...(claimable ? {} : { ownedByOtherTab: true }),
              ...(job.provenance?.kind === "unverified-import"
                ? { imported: true }
                : {}),
            });
            // Adopt legacy, crashed-peer, and own rows by claiming ownership, so
            // a second tab cannot also adopt the same row; rows we already own are
            // effectively re-stamped fresh too. A live peer's fresh row is
            // surfaced above but deliberately NOT re-stamped -- leaving the peer
            // its ownership and thus its delete/clear authority over the row.
            if (claimable) {
              if (recordOwnerId(record as Record<string, unknown>) !== ownership.ownerId) {
                cursor.update(stampOwnership(record as Record<string, unknown>, ownership));
              }
              // Rows this tab already owns are not re-stamped here (that would
              // rewrite every restored record inside the restore transaction),
              // but they still belong to this tab, so the refresh that follows
              // the restore has to cover them.
              claimedRecordCount += 1;
            }
            if (jobs.length >= RESTORE_LIMIT) {
              return; // cap filled: leave the remaining overflow untouched
            }
            cursor.continue();
            return;
          }

          // Invalid record. Quarantine (copy out, then delete from the live
          // store) only when this tab may claim it; a live peer's invalid row is
          // left strictly in place so quarantine never touches another tab's
          // data. Peer rows left in place are tallied so the overflow accounting
          // below stays exact.
          if (claimable) {
            // Stamped like an adopted row: without that it keeps the previous
            // page's owner id, and this tab's own Clear Session can skip it.
            quarantine.put(stampOwnership(record as Record<string, unknown>, ownership));
            cursor.delete();
            quarantinedCount += 1;
          } else {
            skippedForeignCount += 1;
          }
          cursor.continue();
        };
        cursorRequest.onerror = () => {
          // The transaction abort/error handler provides the final outcome.
        };

        transaction.onerror = () => {
          finish({
            operation: "read",
            status: "failed",
            message: describeError(transaction.error, "IndexedDB read failed."),
          });
        };
        transaction.onabort = () => {
          finish({
            operation: "read",
            status: "failed",
            message: describeError(transaction.error, "IndexedDB read was aborted."),
          });
        };
        transaction.oncomplete = () => {
          // The rows this restore claimed are now this tab's responsibility, so
          // start the keep-alive here rather than waiting for a write that a
          // pure recovery never issues. The immediate refresh covers rows this
          // page already owned, which the restore does not re-stamp: they may
          // carry an expired heartbeat, and the next tick is 45 s away (or, once
          // the page holds its lock, writes nothing).
          if (claimedRecordCount > 0) {
            ensureHeartbeatTimer();
            void refreshLiveSessionHeartbeat(options);
          }

          // Overflow is what the cursor never touched: total minus surfaced,
          // minus quarantined, minus live peers' invalid rows left in place. When
          // the cursor ran to the end this is 0; when it stopped at the cap it is
          // the untouched tail left in the store.
          const overflowRecordCount = Math.max(
            0,
            totalRecordCount - jobs.length - quarantinedCount - skippedForeignCount,
          );
          // Files added together share one createdAt, and the index orders ties by
          // their random ids, so put them back in the order they were added.
          jobs.sort((left, right) =>
            left.createdAt === right.createdAt
              ? (left.addedIndex ?? 0) - (right.addedIndex ?? 0)
              : left.createdAt < right.createdAt ? 1 : -1,
          );
          finish({
            operation: "read",
            status: jobs.length > 0 ? "committed" : "empty",
            jobs,
            totalRecordCount,
            invalidRecordCount: quarantinedCount,
            overflowRecordCount,
          });
        };
      } catch (error) {
        finish({
          operation: "read",
          status: "failed",
          message: describeError(error, "IndexedDB read failed."),
        });
      }
    });
  });
}

let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

function stopHeartbeatTimer(): void {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

// While the tab is open without a lock, refresh its own rows' heartbeats so a
// peer never mistakes an idle-but-live tab for a crashed one. Started lazily on
// the first write or restore, and only in a browser, so a Node test never starts
// a timer. Restore has to start it too: a tab that recovers a session and then
// never writes (the ordinary same-tab refresh, where the autosave diff is empty
// because every restored row is already persisted) otherwise keeps a frozen
// heartbeat, and two minutes later a peer's Clear Session deletes the live tab's
// only recovery copy.
function ensureHeartbeatTimer(): void {
  if (heartbeatTimer !== null || typeof window === "undefined") {
    return;
  }
  // Deliberately not self-retiring on an empty tick. A write can claim rows in
  // the window between the refresh transaction reading the store and its promise
  // resolving, so "this tick updated nothing" is not proof the tab owns nothing,
  // and acting on it would silently stop the keep-alive for rows that had just
  // been written. Clear Session stops the timer explicitly instead, on its
  // confirmed commit, which is the only point where the tab provably owns no
  // rows.
  //
  // A tick does nothing while the lock vouches for every row. A refresh rewrites
  // each record in full, about 450 MB a minute for an idle session of 1,000
  // files. The timer itself keeps running, so the heartbeat resumes if the page
  // ever loses its lock.
  heartbeatTimer = setInterval(() => {
    if (releaseOwnerLock !== null && !hasStampsWithoutLock) {
      return;
    }
    void refreshLiveSessionHeartbeat();
  }, HEARTBEAT_INTERVAL_MS);
}

// Re-stamp every row this tab owns (heartbeat and lock claim), in a single
// transaction; a no-op when the tab owns nothing. The store is the authority on ownership, so
// this cursors it rather than trusting any in-memory bookkeeping: rows past the
// restore cap are owned by this tab too and must not be allowed to go stale.
// Only own rows are touched, so it can never resurrect a cleared row or disturb
// a peer's data. Exported so tests can drive it deterministically; production
// calls it from the periodic timer above.
export async function refreshLiveSessionHeartbeat(
  options: LiveSessionOwnershipOptions = {},
): Promise<LiveSessionMutationOutcome<"write">> {
  const outcome = await withDatabase("write", async (database) => {
    const ownership = await resolveOwnership(options);
    if (ownership.lockHeld) {
      // Cleared before the transaction, so a stamp made meanwhile sets it again.
      hasStampsWithoutLock = false;
    }
    return runMutation(database, "write", (store, committed) => {
      const cursorRequest = store.openCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) {
          return;
        }
        const record = cursor.value as Record<string, unknown> | null | undefined;
        if (record && typeof record === "object" && recordOwnerId(record) === ownership.ownerId) {
          cursor.update(stampOwnership(record, ownership));
          committed.count += 1;
        }
        cursor.continue();
      };
    });
  });
  if (outcome.status !== "committed") {
    hasStampsWithoutLock = true; // nothing was re-stamped; the next tick retries
  }
  return outcome;
}

export const indexedDbLiveSessionStore: LiveSessionStore = {
  read: readLiveSessionJobs,
  write: writeLiveSessionJobs,
  delete: deleteLiveSessionJobs,
  clear: clearLiveSessionStore,
};
