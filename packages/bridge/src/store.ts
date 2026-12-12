import { acceptReceipt, queueState } from "./delivery.js";
import { DatabaseSync } from "node:sqlite";
import { randomBytes, randomUUID, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { imageMime, imageUploadSchema, type ImageUpload } from "../../shared/src/protocol.js";
import type { AgentEvent, BridgeEvent, InteractionPage, Capabilities, Command, ConnectorFrame, Interaction, Message, Session, Snapshot, Status } from "../../shared/src/protocol.js";

export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const secret = () => randomBytes(32).toString("hex");
// Read public pinning metadata only: constructing Store would recover/mutate live sessions.
export function readBridgeId(database: string): string | undefined {
  if (!existsSync(database)) return undefined;
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata'").get()) return undefined;
    const row = db.prepare("SELECT value FROM metadata WHERE key='bridge_public_key'").get();
    if (!row) return undefined;
    try {
      const der = Buffer.from(String(row.value), "base64");
      const key = createPublicKey({ key: der, type: "spki", format: "der" });
      if (key.asymmetricKeyType !== "ed25519" || key.export({ type: "spki", format: "der" }).toString("base64") !== row.value) throw new Error();
      return createHash("sha256").update(der).digest("hex");
    } catch { throw new Error("Invalid persisted bridge public identity"); }
  } finally { db.close(); }
}
const noCapabilities: Capabilities = { send: false, streaming: false, interrupt: false, approvals: false, questions: false };
interface StoredSession extends Session { tokenHash: string; runtimeId: string | null; inFlight: string | null; runtimeStatus?: Status }
export class Store {
  readonly db: DatabaseSync;
  readonly bridgeId: string;
  readonly publicKey: string;
  readonly #identityKey: KeyObject;
  onEvent: (event: BridgeEvent) => void = () => {};
  // Only static SQL templates go into this per-database cache. Bind all inputs.
  private readonly statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  private statement(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS client_pairings (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS clients (hash TEXT PRIMARY KEY, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (binding TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(binding,id));
      CREATE TABLE IF NOT EXISTS images (binding TEXT NOT NULL, id TEXT NOT NULL, data BLOB NOT NULL, completed INTEGER, PRIMARY KEY(binding,id));
      CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, binding TEXT NOT NULL, data TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS interactions (binding TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(binding,id));
      CREATE TABLE IF NOT EXISTS receipts (binding TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(binding,id));
      CREATE TABLE IF NOT EXISTS pairings (hash TEXT PRIMARY KEY, name TEXT NOT NULL, adapter TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS events (cursor INTEGER PRIMARY KEY AUTOINCREMENT, binding TEXT NOT NULL, type TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS image_expiration ON images(completed) WHERE completed IS NOT NULL;
      CREATE INDEX IF NOT EXISTS interaction_state ON interactions(binding,json_extract(data,'$.state'),json_extract(data,'$.expiresAt'));
      CREATE INDEX IF NOT EXISTS message_history ON messages(binding,created);
      CREATE INDEX IF NOT EXISTS control_queue ON commands(binding,created) WHERE state='queued' AND json_extract(data,'$.type')!='send';
      CREATE INDEX IF NOT EXISTS command_queue ON commands(binding,state,created);`);
    let identity = this.statement("SELECT value FROM metadata WHERE key='bridge_identity'").get();
    if (!identity) {
      const key = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
      this.statement("INSERT OR IGNORE INTO metadata VALUES ('bridge_identity',?)").run(key);
      identity = this.statement("SELECT value FROM metadata WHERE key='bridge_identity'").get();
    }
    this.#identityKey = createPrivateKey({ key: Buffer.from(String(identity!.value), "base64"), type: "pkcs8", format: "der" });
    const publicKey = createPublicKey(this.#identityKey).export({ type: "spki", format: "der" });
    this.publicKey = publicKey.toString("base64");
    this.statement("INSERT OR REPLACE INTO metadata VALUES ('bridge_public_key',?)").run(this.publicKey);
    this.bridgeId = createHash("sha256").update(publicKey).digest("hex");
    for (const session of this.allStored()) {
      session.online = false;
      session.runtimeStatus = "offline";
      session.status = "offline";
      if (session.inFlight) {
        const message = this.message(session.id, session.inFlight);
        if (message && !["completed","failed"].includes(message.state)) { message.state = "unknown"; message.detail = "Bridge restarted before a confirmed turn result. Do not resend automatically."; this.saveMessage(session.id, message); }
      }
      this.saveSession(session);
    }
    this.db.exec("UPDATE commands SET state='unknown' WHERE state='dispatched'");
    // Pending UI decisions never survive a service restart.
    for (const row of this.statement("SELECT binding,data FROM interactions WHERE json_extract(data,'$.state') IN ('pending','submitted')").all() as unknown as {binding:string;data:string}[]) {
      const interaction = JSON.parse(row.data) as Interaction;
      if (["pending", "submitted"].includes(interaction.state)) { interaction.state = "expired"; this.saveInteraction(row.binding, interaction); }
    }
    // Recovery mutates snapshots too. Persist invalidations for clients resuming an old SSE cursor.
    for (const session of this.allStored()) this.publish(session.id, "recovery");
  }
  discovery(challenge: string) {
    if (challenge.length !== 32 || !/^[a-f0-9]{32}$/.test(challenge)) throw new Error("Invalid discovery challenge");
    const signature = sign(null, Buffer.from(`argo-discovery-v1\n${challenge}\n${this.bridgeId}`, "utf8"), this.#identityKey).toString("base64");
    return { service: "argo" as const, protocol: 1 as const, bridgeId: this.bridgeId, publicKey: this.publicKey, challenge, signature };
  }
  createClientPairing() {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.statement("DELETE FROM client_pairings WHERE expires<=?").run(Date.now());
      if (Number(this.statement("SELECT count(*) AS n FROM client_pairings").get()?.n) >= 20) throw new Error("Too many pending client pairing codes; wait for expiry");
      const code = `ARGO-CLIENT-${this.bridgeId}-${randomBytes(16).toString("hex")}`;
      const expiresAt = Date.now() + 10 * 60_000;
      this.statement("INSERT INTO client_pairings VALUES (?,?)").run(hash(code), expiresAt);
      this.db.exec("COMMIT");
      return { code, expiresAt, bridgeId: this.bridgeId };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  claimClientPairing(code: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const pairing = this.statement("SELECT expires FROM client_pairings WHERE hash=?").get(hash(code));
      if (!pairing || Number(pairing.expires) <= Date.now()) throw new Error("Client pairing code is invalid, expired, or already used");
      const token = secret();
      this.statement("DELETE FROM client_pairings WHERE hash=?").run(hash(code));
      this.statement("INSERT INTO clients VALUES (?,?)").run(hash(token), Date.now());
      this.db.exec("COMMIT");
      return { token, bridgeId: this.bridgeId };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  authenticateClient(token: string): boolean { return Boolean(this.statement("SELECT 1 FROM clients WHERE hash=?").get(hash(token))); }
  revokeClients() { this.db.exec("DELETE FROM clients"); }
  private allStored(): StoredSession[] { return this.statement("SELECT data FROM sessions").all().map(r => JSON.parse(String(r.data)) as StoredSession); }
  get(binding: string): StoredSession {
    const row = this.statement("SELECT data FROM sessions WHERE id=?").get(binding);
    if (!row) throw new Error("Unknown binding");
    return JSON.parse(String(row.data)) as StoredSession;
  }
  private saveSession(session: StoredSession) { this.statement("INSERT OR REPLACE INTO sessions VALUES (?,?)").run(session.id, JSON.stringify(session)); }
  private publicSession(session: StoredSession): Session {
    const { tokenHash: _token, runtimeId: _runtime, inFlight, runtimeStatus: _status, ...publicData } = session;
    return {...publicData,...(inFlight && this.message(session.id,inFlight)?.state==="unknown" ? {uncertainMessageId:inFlight} : {})};
  }
  list(): Session[] {
    this.sweepImages();
    return this.allStored().filter(s => !s.revoked).map(s => this.publicSession(s));
  }
  private lastSweep = 0;
  private sweepImages() {
    const now = Date.now();
    if (now - this.lastSweep < 60_000) return;
    this.statement("DELETE FROM images WHERE completed<=?").run(now - 7 * 86400_000);
    this.lastSweep = now;
  }
  private queue(session: StoredSession) {
    const inFlight = session.inFlight ? this.message(session.id, session.inFlight) : undefined;
    if (session.inFlight && !inFlight) throw new Error("Missing in-flight message");
    return queueState(session.online, session.status, session.runtimeStatus, inFlight);
  }
  createGrant(name: string, adapter: Session["adapter"]): {bindingId:string;token:string} {
    const token = secret();
    const session: StoredSession = {
      id: randomUUID(), name, adapter, generation: randomUUID(), nativeSessionId: null,
      machine: "", cwd: "", online: false, status: "offline", capabilities: noCapabilities,
      updatedAt: Date.now(), revoked: false, tokenHash: hash(token), runtimeId: null, inFlight: null,
    };
    this.saveSession(session); this.publish(session.id, "session");
    return { bindingId: session.id, token };
  }
  createPairing(name: string, adapter: Session["adapter"]) {
    this.statement("DELETE FROM pairings WHERE expires<=?").run(Date.now());
    if (Number(this.statement("SELECT count(*) AS n FROM pairings").get()?.n) >= 20) throw new Error("Too many pending pairing codes; cancel one or wait for expiry");
    const code = "ARGO-" + randomBytes(16).toString("hex");
    const expiresAt = Date.now() + 10 * 60_000;
    this.statement("INSERT INTO pairings VALUES (?,?,?,?)").run(hash(code), name, adapter, expiresAt);
    return { code, expiresAt };
  }
  cancelPairing(code: string) { this.statement("DELETE FROM pairings WHERE hash=?").run(hash(code)); }
  claimPairing(code: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const pairing = this.statement("SELECT name,adapter,expires FROM pairings WHERE hash=?").get(hash(code));
      if (!pairing || Number(pairing.expires) <= Date.now()) throw new Error("Pairing code is invalid, expired, or already used");
      this.statement("DELETE FROM pairings WHERE hash=?").run(hash(code));
      const grant = this.createGrant(String(pairing.name), pairing.adapter as Session["adapter"]);
      this.db.exec("COMMIT");
      return { version: 1 as const, adapter: pairing.adapter as Session["adapter"], ...grant };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  authenticate(binding: string, token: string): boolean {
    try { const session = this.get(binding); return !session.revoked && session.tokenHash === hash(token); } catch { return false; }
  }
  register(binding: string, frame: Extract<ConnectorFrame,{type:"register"}>) {
    const session = this.get(binding);
    if (session.revoked) throw new Error("Binding was revoked");
    if (session.nativeSessionId && session.nativeSessionId !== frame.nativeSessionId) throw new Error("Native session changed; pair a new binding");
    if (session.runtimeId && session.runtimeId !== frame.runtimeId) throw new Error("Runtime changed; pair a new binding explicitly");
    if(frame.name)session.name=frame.name;
    Object.assign(session, { nativeSessionId: frame.nativeSessionId, runtimeId: frame.runtimeId,
      machine: frame.machine, cwd: frame.cwd, capabilities: frame.capabilities,
      online: true, status: "connecting", runtimeStatus: "connecting", updatedAt: Date.now() });
    this.saveSession(session); this.publish(binding, "session");
    return session.generation;
  }
  disconnect(binding: string) {
    const session = this.get(binding); session.online = false; session.status = "offline"; session.runtimeStatus="offline"; session.updatedAt = Date.now();
    if(session.inFlight) {
      const message=this.message(binding,session.inFlight);
      if(message && !["completed","failed"].includes(message.state)) {
        message.state="unknown";message.detail="Connection lost before a confirmed result. Check the original session; this prompt is not replayed.";
        this.saveMessage(binding,message);
      }
    }
    this.statement("UPDATE commands SET state='unknown' WHERE binding=? AND state='dispatched'").run(binding);
    this.saveSession(session); this.publish(binding, "session",session.inFlight ?? undefined);
  }
  revoke(binding: string) {
    const session = this.get(binding); session.revoked = true; session.online = false; session.status = "offline";
    this.saveSession(session);
    this.statement("UPDATE commands SET state='cancelled' WHERE binding=? AND state='queued'").run(binding);
    this.statement("DELETE FROM images WHERE binding=?").run(binding);
    this.publish(binding, "revoked");
  }
  private checked(binding: string, generation: string) {
    const session = this.get(binding);
    if (session.revoked || session.generation !== generation) throw new Error("Stale or revoked binding");
    if (!session.online) throw new Error("Agent is offline");
    return session;
  }
  private cleanImages(binding: string) {
    this.statement("DELETE FROM images WHERE binding=? AND completed<=?").run(binding, Date.now() - 7 * 24 * 60 * 60_000);
  }
  image(binding: string, messageId: string): Uint8Array | undefined {
    if (this.get(binding).revoked) throw new Error("Binding revoked");
    this.cleanImages(binding);
    return this.statement("SELECT data FROM images WHERE binding=? AND id=?").get(binding, messageId)?.data as Uint8Array | undefined;
  }
  enqueue(binding: string, generation: string, messageId: string, text: string, upload?: ImageUpload): Message {
    const session = this.checked(binding, generation);
    if (upload) this.cleanImages(binding);
    let image: Message["image"], bytes: Buffer | undefined;
    if (upload !== undefined) {
      const { data, ...metadata } = imageUploadSchema.parse(upload);
      bytes = Buffer.from(data, "base64");
      if (bytes.toString("base64") !== data || bytes.length !== metadata.size || createHash("sha256").update(bytes).digest("hex") !== metadata.sha256 || imageMime(bytes) !== metadata.mimeType) throw new Error("Image bytes do not match metadata");
      image = metadata;
    }
    const existing = this.message(binding, messageId);
    if (existing) {
      if (existing.text !== text || existing.role !== "user" || JSON.stringify(existing.image) !== JSON.stringify(image)) throw new Error("Message ID already used for different content");
      return existing;
    }
    if (!session.capabilities.send || this.queue(session).kind === "blocked") throw new Error("Session is not ready for input");
    if (image && !session.capabilities.images) throw new Error("Update the bridge and connector to send images");
    const count = this.statement("SELECT count(*) AS n FROM commands WHERE binding=? AND state='queued'").get(binding);
    if (Number(count?.n) >= 100) throw new Error("Queue is full; no messages were discarded");
    const message: Message = { id: messageId, role: "user", text, state: "queued", createdAt: this.nextMessageTime(binding), ...(image ? { image } : {}) };
    const command: Command = { type: "send", commandId: randomUUID(), messageId, text, ...(image ? { image } : {}) };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (bytes) {
        const used = Number(this.statement("SELECT COALESCE(sum(length(data)),0) AS n FROM images WHERE binding=?").get(binding)?.n);
        if (used + bytes.length > 100 * 1024 * 1024) throw new Error("Binding image quota is full (100 MiB)");
        this.statement("INSERT INTO images VALUES (?,?,?,NULL)").run(binding, messageId, bytes);
      }
      this.saveMessage(binding, message); this.addCommand(binding, command); this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    this.publish(binding, "message",messageId); return message;
  }
  answer(binding: string, generation: string, requestId: string, answer: Extract<Command,{type:"answer"}>["answer"]) {
    const session = this.checked(binding, generation);
    const row = this.statement("SELECT data FROM interactions WHERE binding=? AND id=?").get(binding, requestId);
    if (!row) throw new Error("Unknown interaction");
    const interaction = JSON.parse(String(row.data)) as Interaction;
    if (interaction.state !== "pending" || interaction.expiresAt <= Date.now()) throw new Error("Interaction already answered or expired");
    if (interaction.kind === "approval" ? !session.capabilities.approvals || !answer.decision : !session.capabilities.questions || !answer.answers) throw new Error("Unsupported answer");
    if (answer.answers && interaction.questions?.some(q => !answer.answers?.[q.id]?.length)) throw new Error("Answer every question");
    const command: Command = { type:"answer", commandId:randomUUID(), requestId, answer };
    interaction.state = "submitted"; interaction.commandId = command.commandId;
    this.db.exec("BEGIN IMMEDIATE");
    try { this.saveInteraction(binding, interaction); this.addCommand(binding, command); this.db.exec("COMMIT"); }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
    this.publish(binding, "interaction", undefined, requestId); return command.commandId;
  }
  reconcile(binding:string,generation:string,messageId:string) {
    const session=this.checked(binding,generation);
    if(session.inFlight!==messageId || this.message(binding,messageId)?.state!=="unknown") throw new Error("Uncertain message changed; refresh before confirming");
    if(session.runtimeStatus!=="ready") throw new Error("Original Agent must report ready before reconciliation");
    // Explicit user confirmation only releases the queue. Never replay or fabricate the old result.
    session.inFlight=null;session.status="ready";session.detail=undefined;
    this.saveSession(session);this.publish(binding,"reconciled");
  }
  interrupt(binding: string, generation: string) {
    const session = this.checked(binding, generation);
    if (!session.capabilities.interrupt || !["busy", "waiting"].includes(session.status)) throw new Error("No interruptible turn");
    const command: Command = { type: "interrupt", commandId: randomUUID() };
    this.addCommand(binding, command); return command.commandId;
  }
  private addCommand(binding: string, command: Command) { this.statement("INSERT INTO commands VALUES (?,?,?,?,?)").run(command.commandId,binding,JSON.stringify(command),"queued",Date.now()); }
  nextCommand(binding: string): Command | undefined {
    const session = this.get(binding);
    if (!session.online || session.revoked || ["connecting", "error", "offline"].includes(session.status)) return;
    const ready = this.queue(session).kind === "dispatch";
    const rows = ready
      ? this.statement("SELECT id,data FROM commands WHERE binding=? AND state='queued' ORDER BY created,rowid").all(binding)
      : this.statement("SELECT id,data FROM commands WHERE binding=? AND state='queued' AND json_extract(data,'$.type')!='send' ORDER BY created,rowid").all(binding);
    for (const row of rows) {
      const command = JSON.parse(String(row.data)) as Command;
      if (command.type === "answer") {
        const current = this.statement("SELECT data FROM interactions WHERE binding=? AND id=?").get(binding, command.requestId);
        const interaction = current ? JSON.parse(String(current.data)) as Interaction : undefined;
        if (!interaction || interaction.state !== "submitted" || interaction.expiresAt <= Date.now()) {
          this.statement("UPDATE commands SET state='cancelled' WHERE id=?").run(command.commandId); continue;
        }
      }
      // Persist before writing: a crash leaves an unknown operation, never an automatic replay.
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.statement("UPDATE commands SET state='dispatched' WHERE id=?").run(command.commandId);
        if (command.type === "send") {
          session.inFlight = command.messageId; session.status = "busy"; this.saveSession(session);
        }
        this.db.exec("COMMIT");
      } catch (error) { this.db.exec("ROLLBACK"); throw error; }
      if (command.type === "send") this.publish(binding, "dispatch");
      return command;
    }
  }
  acceptEvent(binding: string, eventId: string, event: AgentEvent): boolean {
    if (this.statement("SELECT 1 FROM receipts WHERE binding=? AND id=?").get(binding,eventId)) return false;
    const session = this.get(binding);
    if (session.revoked) throw new Error("Binding revoked");
    const messageId = event.type === "message" || event.type === "completed" ? event.messageId :
      event.type === "status" || event.type === "receipt" ? session.inFlight ?? undefined : undefined;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.applyEvent(session, event);
      this.statement("INSERT INTO receipts VALUES (?,?)").run(binding,eventId);
      this.db.exec("COMMIT");
    } catch(e) { this.db.exec("ROLLBACK"); throw e; }
    const requestId = event.type === "interaction" ? event.interaction.requestId :
      event.type === "interactionResolved" ? event.requestId : undefined;
    this.publish(binding,event.type,messageId,requestId); return true;
  }
  private applyEvent(session: StoredSession, event: AgentEvent) {
    const binding = session.id;
    if (event.type === "status") {
      session.runtimeStatus=event.status;session.status=event.status;session.detail=event.detail;
      if(event.status==="ready" && session.inFlight) {
        const message=this.message(binding,session.inFlight);
        if(message && !["completed","failed"].includes(message.state)) {
          message.state="unknown";message.detail="Agent reported ready without a correlated completion. Inspect its original session before releasing the queue.";
          this.saveMessage(binding,message);
        }
        session.status="unknown";session.detail="A previous prompt has an uncertain result. Inspect the original Agent, then explicitly resume the queue.";
      }
    }
    if (event.type === "receipt") {
      const row = this.statement("SELECT data FROM commands WHERE id=? AND binding=?").get(event.commandId,binding);
      if (row) {
        const command = JSON.parse(String(row.data)) as Command;
        if (command.type === "send") {
          if (session.inFlight !== command.messageId || (event.messageId && event.messageId !== command.messageId)) return;
          const message = this.message(binding,command.messageId);
          if (!message || !acceptReceipt(message.state, event.state)) return;
          message.state=event.state; message.detail=event.detail; this.saveMessage(binding,message);
          if (event.state === "failed") {
            this.statement("UPDATE images SET completed=COALESCE(completed,?) WHERE binding=? AND id=?").run(Date.now(),binding,command.messageId);
            if (session.inFlight === command.messageId) {
              session.inFlight = null; session.status = session.runtimeStatus === "ready" ? "ready" : "error";
            }
          } else if (event.state === "unknown") session.status = "unknown";
        }
        this.statement("UPDATE commands SET state=? WHERE id=?").run(event.state,event.commandId);
      }
    }
    if (event.type === "message") {
      const old = this.message(binding,event.messageId);
      if (old?.role === "user") throw new Error("Cannot overwrite a user message");
      if (old?.state === "completed" || (old?.turnId && event.turnId && old.turnId !== event.turnId) ||
          (old?.replyTo && event.replyTo && old.replyTo !== event.replyTo)) return;
      const message:Message = {id:event.messageId,role:"assistant",text:event.text,state:event.final?"completed":"accepted",createdAt:old?.createdAt ?? this.nextMessageTime(binding),replyTo:event.replyTo ?? old?.replyTo,turnId:event.turnId ?? old?.turnId};
      this.saveMessage(binding,message);
    }
    if (event.type === "completed") {
      if (event.messageId) {
        const message = this.message(binding,event.messageId);
        if (!message || message.role !== "user" || ["completed","failed"].includes(message.state) ||
            (session.inFlight !== event.messageId && message.state !== "unknown")) return;
        { this.statement("UPDATE images SET completed=COALESCE(completed,?) WHERE binding=? AND id=?").run(Date.now(),binding,event.messageId); message.state=event.error?"failed":"completed"; message.detail=event.error; message.turnId=event.turnId; this.saveMessage(binding,message); }
        if (session.inFlight === event.messageId) { session.inFlight=null;
          session.status=event.error?"error":session.runtimeStatus ?? "connecting";
          if (session.status==="ready") session.detail=undefined; }
      }
    }
    if (event.type === "interaction") {
      const old = this.statement("SELECT data FROM interactions WHERE binding=? AND id=?").get(binding,event.interaction.requestId);
      // Never reopen a resolved request, even if a connector repeats a notification.
      if (!old) this.saveInteraction(binding,{...event.interaction,state:"pending"});
    }
    if (event.type === "interactionResolved") {
      const row = this.statement("SELECT data FROM interactions WHERE binding=? AND id=?").get(binding,event.requestId);
      if (row) this.saveInteraction(binding,{...JSON.parse(String(row.data)),state:"resolved"});
    }
    session.updatedAt=Date.now(); this.saveSession(session);
  }
  private readonly interactionCounts = new Map<string,number>();
  private saveInteraction(binding:string, interaction:Interaction) {
    this.interactionCounts.delete(binding);
    this.statement("INSERT OR REPLACE INTO interactions VALUES (?,?,?)").run(binding,interaction.requestId,JSON.stringify(interaction)); }
  private nextMessageTime(binding:string):number { return Math.max(Date.now(),Number(this.statement("SELECT COALESCE(max(created),0)+1 AS next FROM messages WHERE binding=?").get(binding)?.next)); }
  private saveMessage(binding:string,message:Message) { this.statement("INSERT OR REPLACE INTO messages VALUES (?,?,?,?)").run(binding,message.id,JSON.stringify(message),message.createdAt); }
  message(binding:string,id:string):Message|undefined { const row=this.statement("SELECT data FROM messages WHERE binding=? AND id=?").get(binding,id); return row?JSON.parse(String(row.data)) as Message:undefined; }
  private page(binding: string, before: number) {
    const rows=this.statement("SELECT data FROM messages WHERE binding=? AND created<? ORDER BY created DESC,rowid DESC LIMIT 201").all(binding,before);
    const messages=rows.slice(0,200).map(r=>JSON.parse(String(r.data)) as Message).reverse();
    return { messages, hasMore: rows.length > 200 };
  }
  snapshot(binding:string,before=Number.MAX_SAFE_INTEGER):Snapshot {
    const session=this.get(binding); if(session.revoked) throw new Error("Binding revoked");
    this.sweepImages();
    const interactions=this.statement("SELECT data FROM interactions WHERE binding=?").all(binding).map(r=>JSON.parse(String(r.data)) as Interaction).map(i=>i.state==="pending"&&i.expiresAt<=Date.now()?{...i,state:"expired" as const}:i);
    return {session:this.publicSession(session),...this.page(binding,before),interactions,cursor:this.cursor()};
  }

  // A bounded index of identifiers only. Lost state (including a restart) forces
  // a replacement page. The durable /events representation stays unchanged.
  private readonly epoch = randomUUID();
  private readonly changes = new Map<number, { bindingId: string; messageId?: string; requestId?: string }>();
  live(binding: string, before?: number, since?: number, epoch?: string): Snapshot {
    const session = this.get(binding);
    if (session.revoked) throw new Error("Binding revoked");
    this.sweepImages();
    const cursor = this.cursor();
    const activeIds = this.statement(`SELECT id,rowid AS position FROM interactions WHERE binding=?
      AND json_extract(data,'$.state')='submitted'
      UNION ALL SELECT id,rowid AS position FROM interactions WHERE binding=?
      AND json_extract(data,'$.state')='pending' AND json_extract(data,'$.expiresAt')>?
      ORDER BY position`)
      .all(binding, binding, Date.now()).map(r => String(r.id));
    let total = this.interactionCounts.get(binding);
    if (total === undefined) {
      total = Number(this.statement("SELECT count(*) AS n FROM interactions WHERE binding=?").get(binding)?.n);
      this.interactionCounts.set(binding, total);
    }
    const requests = (ids: string[]) => ids.map(id => {
      const row = this.statement("SELECT data FROM interactions WHERE binding=? AND id=?").get(binding,id);
      return JSON.parse(String(row!.data)) as Interaction;
    });
    const base = {session:this.publicSession(session), cursor,
      sync:{version:1 as const, epoch:this.epoch, historyCount:total-activeIds.length}};
    const replace = () => ({...base, interactions:requests(activeIds),
      ...this.page(binding, before ?? Number.MAX_SAFE_INTEGER)});
    if (before !== undefined || epoch !== this.epoch || since === undefined || since > cursor || cursor-since > 1000)
      return replace();

    const ids = new Set<string>();
    const changedRequests = new Set<string>();
    for (let i = since + 1; i <= cursor; i++) {
      const change = this.changes.get(i);
      if (!change) return replace();
      if (change.bindingId !== binding) continue;
      if (change.messageId) ids.add(change.messageId);
      if (change.requestId) changedRequests.add(change.requestId);
    }
    if (ids.size >= 200) return replace();
    const messages = [...ids].map(id => this.message(binding,id)).filter(m=>m!==undefined).sort((a,b)=>a.createdAt-b.createdAt);
    const interactions = requests(activeIds.filter(id=>changedRequests.has(id)));
    return {...base, messages, interactions, hasMore:false, sync:{...base.sync,from:since,activeIds}};
  }

  history(binding:string, before:number, search:string): InteractionPage {
    const session=this.get(binding);
    if (session.revoked) throw new Error("Binding revoked");
    const rows=this.statement(`SELECT rowid,data FROM interactions WHERE binding=? AND rowid<?
      AND (json_extract(data,'$.state') IN ('resolved','expired') OR
        (json_extract(data,'$.state')='pending' AND json_extract(data,'$.expiresAt')<=?))
      AND (?='' OR instr(lower(json_extract(data,'$.title')||' '||json_extract(data,'$.detail')),lower(?))>0)
      ORDER BY rowid DESC LIMIT 21`).all(binding,before,Date.now(),search,search);
    const interactions=rows.slice(0,20).map(row=>{
      const request=JSON.parse(String(row.data)) as Interaction;
      if (request.state==="pending") request.state="expired";
      return request;
    });
    return { generation:session.generation,interactions,...(rows.length>20?{next:Number(rows[19]!.rowid)}:{}) };
  }
  lookup(binding:string, messageId:string) {
    const session=this.get(binding);
    if (session.revoked) throw new Error("Binding revoked");
    return {generation:session.generation,message:this.message(binding,messageId) ?? null};
  }
  cursor():number { return Number(this.statement("SELECT COALESCE(max(cursor),0) as n FROM events").get()?.n); }
  events(after:number):BridgeEvent[] { return this.statement("SELECT cursor,binding AS bindingId,type,created AS createdAt FROM events WHERE cursor>? ORDER BY cursor LIMIT 1001").all(after) as unknown as BridgeEvent[]; }
  private publish(bindingId:string,type:string,messageId?:string,requestId?:string) {
    const createdAt=Date.now(); const result=this.statement("INSERT INTO events(binding,type,created) VALUES (?,?,?)").run(bindingId,type,createdAt);
    const cursor=Number(result.lastInsertRowid);
    this.changes.set(cursor,{bindingId,messageId,requestId});
    if (this.changes.size>1000) this.changes.delete(this.changes.keys().next().value!);
    this.onEvent({cursor,bindingId,type,createdAt});
  }
  close() { this.db.close(); }
}
