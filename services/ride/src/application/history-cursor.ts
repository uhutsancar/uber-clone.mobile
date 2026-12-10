import { z } from "zod";

/*
 * Opaque keyset cursor for GET /v1/me/rides. It is validated, not trusted: the
 * query is always limited to the caller's own rides, so an edited cursor can
 * only move within that user's history.
 */
const CursorSchema = z.strictObject({
  p: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
  i: z.uuid(),
});

export interface HistoryPosition {
  position: string;
  id: string;
}

export function encodeCursor(at: HistoryPosition): string {
  return Buffer.from(JSON.stringify({ p: at.position, i: at.id })).toString("base64url");
}

export function decodeCursor(cursor: string): HistoryPosition | null {
  try {
    const parsed = CursorSchema.safeParse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
    return parsed.success ? { position: parsed.data.p, id: parsed.data.i } : null;
  } catch {
    return null;
  }
}
