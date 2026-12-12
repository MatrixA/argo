import type { DatabaseSync } from "node:sqlite";

// Each connection owns its outbox. SQLite can reuse rowids when the tail is
// acknowledged, so allocate monotonically for the lifetime of this writer.
export class Outbox {
  private readonly pending = new Set<string>();
  private through = 0;
  private tail: number;
  private count: number;
  private readonly insert;
  private readonly remove;
  private readonly page;

  constructor(db: DatabaseSync) {
    const initial = db
      .prepare(
        "SELECT count(*) AS n, coalesce(max(rowid),0) AS tail FROM outbox",
      )
      .get()!;
    this.tail = Number(initial.tail);
    this.count = Number(initial.n);
    this.insert = db.prepare(
      "INSERT INTO outbox(rowid,id,data) VALUES (?,?,?)",
    );
    this.remove = db.prepare("DELETE FROM outbox WHERE id=?");
    this.page = db.prepare(
      "SELECT rowid,id,data FROM outbox WHERE rowid>? ORDER BY rowid LIMIT ?",
    );
  }

  get full() {
    return this.count >= 10_000;
  }

  append(id: string, data: string) {
    if (this.full)
      throw new Error(
        "Offline event outbox is full; reconnect before continuing",
      );
    this.insert.run(++this.tail, id, data);
    this.count++;
  }

  reset() {
    this.pending.clear();
    this.through = 0;
  }

  acknowledge(id: string) {
    if (!this.pending.has(id)) return;
    this.remove.run(id);
    this.pending.delete(id);
    this.count--;
  }

  flush(send: (id: string, data: string) => void) {
    if (this.pending.size >= 32 || this.pending.size === this.count) return;
    for (const row of this.page.all(this.through, 32 - this.pending.size)) {
      const id = String(row.id);
      send(id, String(row.data));
      this.through = Number(row.rowid);
      this.pending.add(id);
    }
  }
}
