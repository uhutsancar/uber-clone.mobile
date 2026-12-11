import type { GpsPoint, LocationBatch, LocationBatchResult } from "@uber-clone/contracts";

/** One position from the device (expo-location's LocationObject, reduced to what is sent). */
export interface DeviceFix {
  timestamp: number;
  latitude: number;
  longitude: number;
  accuracy: number | null;
  speed: number | null;
  heading: number | null;
  mocked?: boolean;
}

export interface UploaderStatus {
  pending: number;
  lastAcceptedAt: number | null;
  lastError: string | null;
}

export interface UploaderDeps {
  sessionId: string;
  send: (batch: LocationBatch) => Promise<LocationBatchResult>;
  /** The online session ended on the server (session_mismatch, driver_offline): stop and reload the profile. */
  onSessionLost: (code: string) => void;
  onStatus?: (status: UploaderStatus) => void;
  newId: () => string;
  now?: () => number;
}

/** ~15 minutes of fixes at one per 3 s; the oldest are dropped first (the server rejects them as too old anyway). */
export const MAX_BUFFERED = 300;
/** Contract limit of one batch. */
export const MAX_BATCH = 50;

const SESSION_LOST = new Set(["session_mismatch", "driver_offline"]);

const errorCode = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
};

/**
 * Buffers GPS fixes and uploads them in order, one batch in flight at a time.
 *
 * - Sequences only grow: max(previous + 1, fix time in ms), so they stay
 *   increasing after an app restart within the same online session (the
 *   server drops a sequence at or below the last accepted one as a duplicate).
 * - A batch is removed from the buffer only after the server answered it
 *   (accepted or rejected per point); a failed send keeps it and retries with
 *   backoff, so a network drop loses nothing but what overflows the buffer.
 * - A resent fix keeps its eventId and sequence: the server deduplicates it.
 */
export class GpsUploader {
  private buffer: GpsPoint[] = [];
  private lastSequence = 0;
  private sending = false;
  private failures = 0;
  private retryAt = 0;
  private stopped = false;
  private status: UploaderStatus = { pending: 0, lastAcceptedAt: null, lastError: null };
  private readonly deps: UploaderDeps;

  constructor(deps: UploaderDeps) {
    this.deps = deps;
  }

  push(fix: DeviceFix) {
    if (this.stopped) return;
    const sequence = Math.max(this.lastSequence + 1, Math.floor(fix.timestamp));
    this.lastSequence = sequence;
    this.buffer.push({
      eventId: this.deps.newId(),
      sequence,
      observedAt: new Date(fix.timestamp).toISOString(),
      latitude: fix.latitude,
      longitude: fix.longitude,
      // No accuracy reported: send a value the server treats as unusable for matching.
      accuracyM: fix.accuracy ?? 9_999,
      speedMps: fix.speed !== null && fix.speed >= 0 ? fix.speed : null,
      headingDeg: fix.heading !== null && fix.heading >= 0 && fix.heading < 360 ? fix.heading : null,
      ...(fix.mocked ? { mocked: true } : {}),
    });
    if (this.buffer.length > MAX_BUFFERED) this.buffer.splice(0, this.buffer.length - MAX_BUFFERED);
    this.publish({});
    void this.flush();
  }

  /** Sends what is buffered, unless a send is in flight or the retry backoff has not passed. */
  async flush(): Promise<void> {
    const now = this.deps.now?.() ?? Date.now();
    if (this.stopped || this.sending || this.buffer.length === 0 || now < this.retryAt) return;
    this.sending = true;
    const batch = this.buffer.slice(0, MAX_BATCH);
    let again = false;
    try {
      await this.deps.send({ sessionId: this.deps.sessionId, points: batch });
      const answered = new Set(batch.map((point) => point.sequence));
      this.buffer = this.buffer.filter((point) => !answered.has(point.sequence));
      this.failures = 0;
      this.retryAt = 0;
      this.publish({ lastAcceptedAt: now, lastError: null });
      again = this.buffer.length > 0;
    } catch (error) {
      const code = errorCode(error);
      if (code && SESSION_LOST.has(code)) {
        this.stop();
        this.publish({ lastError: code });
        this.deps.onSessionLost(code);
        return;
      }
      this.failures += 1;
      this.retryAt = now + Math.min(30_000, 1_000 * 2 ** this.failures);
      this.publish({ lastError: code ?? "network" });
    } finally {
      this.sending = false;
    }
    if (again) await this.flush();
  }

  stop() {
    this.stopped = true;
    this.buffer = [];
  }

  get pending() {
    return this.buffer.length;
  }

  private publish(change: Partial<UploaderStatus>) {
    this.status = { ...this.status, ...change, pending: this.buffer.length };
    this.deps.onStatus?.(this.status);
  }
}
