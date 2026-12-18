import { executionKey } from '../utils/ExecutionKey';
import fs from 'fs/promises';
import path from 'path';
import { createHash, randomBytes } from 'crypto';
import { PrivateOutputRoot } from './PrivateOutputRoot';
import { durableJson } from './Durable';
import { formatOutputFileSize, formatOutputExpiry } from './OutputFileCards';

export interface InlineIdentity { messageId: string; openId: string; deviceId: string; epoch: string; threadId: string; generation?: number }
export interface InlineOwner extends InlineIdentity { rootId: string }
export interface InlineFileRow extends InlineIdentity { size?: number; expiresAt?: number; id: string; name: string; generation: number; status: string; op?: 'get' | 'retry'; revision?: number }
export type HintStatus = 'disabled' | 'approval' | 'upgrade' | 'unavailable' | 'ready';
interface Parent extends InlineOwner {
  token: string; expiresAt: number; generation?: number; cardId?: string; base?: string;
  verified?: boolean;
  display?: { hash: string; attempts: number; confirmed: boolean };
  names: string[]; status: HintStatus; page: number;
}
interface Dependencies {
  owns(owner: InlineOwner): Promise<boolean>;
  rows(identity: InlineIdentity): InlineFileRow[];
  status?(owner: InlineOwner): HintStatus | undefined;
  approvalAvailable?(owner: InlineOwner): boolean;
  requestApproval?(owner: InlineOwner): Promise<string>;
  patch(cardId: string, content: string): Promise<void>;
}
const TTL = 86_400_000, MAX_BYTES = 8 * 1024 * 1024, PANEL = 'output_files_inline';
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
export const ASSISTANT_FOOTER_ID = 'assistant_footer';
export const THREAD_CONTROLS_ID = 'assistant_threads';

/** Locate presentation boundaries only; ownership always comes from the parent journal. */
function footerIndex(elements: any[]): number {
  const marked = elements.findIndex(e => e.element_id === ASSISTANT_FOOTER_ID || e.element_id === THREAD_CONTROLS_ID);
  if (marked >= 0) return marked;
  // Journals written before the anchors existed retain the complete old card.
  // Recognize only its trailing generated control rows and completion block.
  let index = elements.length;
  const threadRow = (e: any) => e?.tag === 'column_set' && Array.isArray(e.columns) && e.columns.length > 0
    && e.columns.every((c: any) => c.tag === 'column' && Array.isArray(c.elements) && c.elements.length === 1
      && c.elements[0].tag === 'button' && c.elements[0].behaviors?.length === 1
      && c.elements[0].behaviors[0].type === 'callback'
      && ['switch_thread', 'new_thread'].includes(c.elements[0].behaviors[0].value?.action));
  while (index > 0 && threadRow(elements[index - 1])) index--;
  if (index < elements.length) {
    if (elements[index - 1]?.tag === 'markdown' && elements[index - 1].content?.startsWith('📍 **Reply from:** ')) index--;
    if (elements[index - 1]?.tag === 'hr') index--;
  }
  const completion = (e: any) => e?.tag === 'markdown' && typeof e.content === 'string'
    && /^(?:✅ Completed|❌ Failed|⏳ Awaiting queue confirmation)(?: · Session: [^\r\n]+)?$/.test(e.content);
  const metadata = elements[index - 1];
  if (metadata?.tag === 'markdown' && metadata.text_size === 'notation'
    && typeof metadata.content === 'string' && metadata.content.startsWith("<font color='grey'>Model: ")
    && metadata.content.endsWith('</font>') && completion(elements[index - 2])) index--;
  if (completion(elements[index - 1])) index--;
  return index;
}
const label = (v: unknown, max = 200): v is string => typeof v === 'string' && !!v && v.length <= max;
const clean = (v: string) => v.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 120);
const metadataLiteral = (v: string) => v.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/[\\`*_{}\[\]()#+\-.!|~]/g, '\\$&');
export const sameInlineIdentity = (a: InlineIdentity, b: InlineIdentity): boolean =>
  ['messageId', 'openId', 'deviceId', 'epoch', 'threadId'].every(k => a[k as keyof InlineIdentity] === b[k as keyof InlineIdentity])
  && (a.generation === undefined || b.generation === undefined || a.generation === b.generation);
const same = (a: InlineOwner, b: InlineOwner) => a.rootId === b.rootId && sameInlineIdentity(a, b);
const nodes = (v: any): number => !v || typeof v !== 'object' ? 0 : (typeof v.tag === 'string' ? 1 : 0)
  + Object.values(v).reduce<number>((sum, child) => sum + (Array.isArray(child) ? child.reduce((n, c) => n + nodes(c), 0) : nodes(child)), 0);
function baseCard(content: string): string {
  const card = JSON.parse(content);
  if (card.schema !== '2.0' || !Array.isArray(card.body?.elements)) throw new Error('Invalid assistant card body.');
  card.body.elements = card.body.elements.filter((e: any) => e.element_id !== PANEL);
  const text = JSON.stringify(card);
  if (Buffer.byteLength(text) > 2_850_000 || nodes(card) > 168) throw new Error('Assistant card body exceeds reserved capacity.');
  return text;
}
const valid = (p: Parent) => p && ['messageId', 'openId', 'deviceId', 'epoch', 'threadId'].every(k => label(p[k as keyof Parent]))
  && label(p.rootId, 512) && /^[a-f0-9]{64}$/.test(p.token) && Number.isSafeInteger(p.expiresAt)
  && (p.generation === undefined || Number.isSafeInteger(p.generation) && p.generation >= 0)
  && Array.isArray(p.names) && p.names.length <= 16 && p.names.every(n => label(n, 120) && clean(n) === n && !/[\\/]/.test(n))
  && ['disabled', 'approval', 'upgrade', 'unavailable', 'ready'].includes(p.status)
  && (p.verified === undefined || typeof p.verified === 'boolean')
  && (p.display === undefined || /^[a-f0-9]{64}$/.test(p.display.hash) && Number.isInteger(p.display.attempts) && p.display.attempts >= 0 && p.display.attempts <= 3 && typeof p.display.confirmed === 'boolean')
  && Number.isInteger(p.page) && p.page >= 0 && p.page < 30
  && (p.cardId === undefined && p.base === undefined || label(p.cardId, 512) && typeof p.base === 'string' && baseCard(p.base) === p.base);

/** A bounded private body journal. Routing identities alone never authorize replacing a card. */
export class InlineFileCards {
  private readonly storage: PrivateOutputRoot;
  private parents = new Map<string, Parent>();
  private bodies = new Map<string, { rootId: string; base: string; at: number }>();
  private tails = new Map<string, Promise<unknown>>();
  private saveTail: Promise<void> = Promise.resolve();
  private pendingGrowth = 0;
  private loading?: Promise<void>;
  private stopped = false;
  private healthy = true;
  private hashes = new Map<string, string>();
  constructor(root: string, private readonly deps: Dependencies) { this.storage = new PrivateOutputRoot(root); }
  initialize(): Promise<void> {
    return this.loading ??= (async () => {
      await this.storage.initialize();
      try {
        const file = path.join(this.storage.path, 'parents.json'), s = await fs.lstat(file);
        if (!s.isFile() || s.isSymbolicLink() || s.size > MAX_BYTES) throw new Error('Invalid inline card journal.');
        const data = JSON.parse(await fs.readFile(file, 'utf8'));
        if (data.version !== 1 || !Array.isArray(data.parents) || data.parents.length > 100 || !data.parents.every(valid)
          || new Set(data.parents.map((p: Parent) => executionKey(p.deviceId, p.messageId))).size !== data.parents.length
          || new Set(data.parents.map((p: Parent) => p.rootId)).size !== data.parents.length
          || new Set(data.parents.filter((p: Parent) => p.cardId).map((p: Parent) => p.cardId)).size !== data.parents.filter((p: Parent) => p.cardId).length) throw new Error('Invalid inline card journal.');
        for (const parent of data.parents) this.retain(parent);
        this.parents = new Map(data.parents.filter((p: Parent) => p.expiresAt > Date.now()).map((p: Parent) => [executionKey(p.deviceId, p.messageId), p]));
      } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
    })();
  }
  private rows(owner: InlineIdentity): InlineFileRow[] {
    const rows = this.deps.rows(owner).filter(row => sameInlineIdentity(owner, row));
    return owner.generation === undefined && new Set(rows.map(row => row.generation)).size > 1 ? [] : rows;
  }
  private retain(parent: Parent): void {
    // Receipt expiry is fixed at capture. Never renew from a click or restart clock.
    const rows = this.rows(parent).filter(row => Number.isSafeInteger(row.expiresAt)
      && row.expiresAt! > Date.now() && row.expiresAt! <= Date.now() + TTL + 5000);
    if (!rows.length) return;
    parent.generation ??= rows[0].generation; parent.verified = true;
    parent.expiresAt = Math.max(parent.expiresAt, ...rows.map(row => row.expiresAt!));
  }
  async identityStatus(owner: InlineIdentity): Promise<'match' | 'conflict' | 'unknown'> {
    await this.initialize(); const parent = this.parents.get(executionKey(owner.deviceId, owner.messageId));
    if (!parent) return 'unknown';
    return sameInlineIdentity(parent, owner) ? 'match' : 'conflict';
  }
  private dormant(p: Parent): boolean {
    return !p.verified && !this.tails.has(p.rootId) && !this.rows(p).length;
  }
  private evictDormant(): boolean {
    const entry = [...this.parents].find(([, p]) => this.dormant(p));
    if (!entry) return false;
    this.parents.delete(entry[0]); if (entry[1].cardId) this.hashes.delete(entry[1].cardId);
    return true;
  }
  private snapshot() {
    return { version: 1, parents: [...this.parents.values()].filter(p => p.expiresAt > Date.now()) };
  }
  private checkCapacity(data: { version: number; parents: Parent[] }): void {
    // Never evict a parent just to make room for an unconfirmed update.
    const limit = MAX_BYTES - this.pendingGrowth;
    if (jsonBytes(data) > limit && jsonBytes({ ...data, parents: data.parents.filter(p => !this.dormant(p)) }) > limit) {
      throw new Error('Inline card journal quota reached.');
    }
  }
  private reserveReplacement(current: Parent, draft: Parent): number {
    const data = this.snapshot();
    data.parents = data.parents.map(p => p === current ? draft : p);
    this.checkCapacity(data);
    // Different roots can send concurrently. A pending shrink cannot fund a different write.
    const growth = Math.max(0, jsonBytes(draft) - jsonBytes(current));
    this.pendingGrowth += growth;
    return growth;
  }
  private save(): Promise<void> {
    const work = this.saveTail.then(async () => {
      if (!this.healthy) throw new Error('Inline card journal unavailable.');
      this.storage.check();
      let data = this.snapshot();
      if (this.pendingGrowth) this.checkCapacity(data);
      while (jsonBytes(data) > MAX_BYTES) {
        if (!this.evictDormant()) throw new Error('Inline card journal quota reached.');
        data = this.snapshot();
      }
      // Keep the checked snapshot stable across the asynchronous durable write.
      data.parents = data.parents.map(p => ({ ...p, display: p.display && { ...p.display } }));
      await durableJson(path.join(this.storage.path, 'parents.json'), data, this.storage.check);
    }).catch(error => { if (error.message !== 'Inline card journal quota reached.') this.healthy = false; throw error; });
    this.saveTail = work.catch(() => {}); return work;
  }
  private serial<T>(root: string, operation: () => Promise<T>): Promise<T> {
    if (this.stopped || this.tails.size >= 100 && !this.tails.has(root)) return Promise.reject(new Error('Inline card admission closed.'));
    const next = (this.tails.get(root) ?? Promise.resolve()).then(operation, operation);
    this.tails.set(root, next);
    void next.finally(() => { if (this.tails.get(root) === next) this.tails.delete(root); }).catch(() => {});
    return next;
  }
  async admit(owner: InlineOwner, replacePending = false): Promise<void> {
    await this.initialize();
    if (!await this.deps.owns(owner)) return;
    await this.serial(owner.rootId, async () => {
      if (!await this.deps.owns(owner)) return;
      const prior = this.parents.get(executionKey(owner.deviceId, owner.messageId));
      if (prior) {
        this.retain(prior);
        if (!same(prior, owner)) {
          if (!replacePending || prior.cardId || prior.base || !same(prior, { ...owner, rootId: prior.rootId })
            || [...this.parents.values()].some(p => p !== prior && (p.rootId === owner.rootId || p.cardId === owner.rootId))) throw new Error('Inline parent identity changed.');
          const rootId = prior.rootId;
          prior.rootId = owner.rootId;
          try { await this.save(); } catch (error) { prior.rootId = rootId; throw error; }
        }
        return;
      }
      for (const [id, p] of this.parents) if (p.expiresAt <= Date.now()) this.parents.delete(id);
      while (this.parents.size >= 100 && this.evictDormant()) { /* Prefer verified file parents over dormant reply bodies. */ }
      if (this.parents.size >= 100 || [...this.parents.values()].some(p => p.rootId === owner.rootId || p.cardId === owner.rootId)) return;
      const p = { ...owner, token: randomBytes(32).toString('hex'), names: [], status: 'unavailable' as const, page: 0, expiresAt: Date.now() + TTL };
      if (!valid(p)) return;
      this.retain(p);
      this.parents.set(executionKey(owner.deviceId, owner.messageId), p);
      try { await this.save(); } catch (error) { this.parents.delete(executionKey(owner.deviceId, owner.messageId)); throw error; }
    });
  }
  ownerFor(deviceId: string, messageId: string): InlineOwner | undefined {
    const p = this.parents.get(executionKey(deviceId, messageId));
    return p && p.expiresAt > Date.now() && p.cardId && p.base ? { messageId: p.messageId, openId: p.openId,
      deviceId: p.deviceId, epoch: p.epoch, threadId: p.threadId, generation: p.generation, rootId: p.rootId } : undefined;
  }
  rootFor(cardId: string): string | undefined { return [...this.parents.values()].find(p => p.cardId === cardId && p.expiresAt > Date.now())?.rootId; }
  hasRoot(rootId: string): boolean { return [...this.parents.values()].some(p => p.rootId === rootId && p.expiresAt > Date.now()); }
  remember(cardId: string, rootId: string, content: string): void {
    if (!this.hasRoot(rootId)) return;
    try {
      const base = baseCard(content); this.hashes.set(cardId, this.hash(content)); this.bodies.delete(cardId); this.bodies.set(cardId, { rootId, base, at: Date.now() });
      let bytes = [...this.bodies.values()].reduce((sum, v) => sum + Buffer.byteLength(v.base), 0);
      while (bytes > MAX_BYTES || this.bodies.size > 100) {
        const first = this.bodies.entries().next().value!; bytes -= Buffer.byteLength(first[1].base); this.bodies.delete(first[0]); this.hashes.delete(first[0]);
      }
    } catch { /* Missing complete bodies hold inline updates; no guessed replacement. */ }
  }
  async write(cardId: string, rootId: string, content: string, send: (body: string) => Promise<any>): Promise<any> {
    return this.serial(rootId, async () => {
      const p = [...this.parents.values()].find(p => p.cardId === cardId);
      if (p) this.retain(p);
      if (p && p.rootId !== rootId || this.bodies.has(cardId) && this.bodies.get(cardId)!.rootId !== rootId) throw new Error('Inline card ownership changed.');
      if (!p) { const result = await send(content); if (result?.code === 0) this.remember(cardId, rootId, content); return result; }
      if (p.expiresAt <= Date.now() || !await this.deps.owns(p)) throw new Error('Inline card ownership changed.');
      // A later file transfer must never replay a rejected controls update.
      // Compose privately until the card API confirms the replacement.
      if (!this.healthy) throw new Error('Inline card journal unavailable.');
      this.storage.check();
      const draft = { ...p, base: baseCard(content) };
      const body = this.compose(draft);
      const growth = this.reserveReplacement(p, draft);
      let result;
      try {
        if (p.expiresAt <= Date.now() || !await this.deps.owns(p)) throw new Error('Inline card ownership changed.');
        result = await send(body);
      } finally {
        this.pendingGrowth -= growth;
      }
      if (result?.code === 0) {
        p.base = draft.base; p.page = draft.page; p.generation = draft.generation; p.verified = draft.verified;
        this.remember(cardId, rootId, draft.base);
        this.hashes.set(cardId, this.hash(body));
        // Once the API has acknowledged the patch, a persistence failure cannot
        // invalidate the selectors already shown or justify a second delivery.
        await this.save().catch(() => {
          console.error('Could not retain the confirmed inline card update.');
        });
      }
      return result;
    });
  }
  async bind(rootId: string, cardId: string): Promise<void> {
    await this.serial(rootId, async () => {
      const p = [...this.parents.values()].find(p => p.rootId === rootId);
      if (p) this.retain(p);
      const body = this.bodies.get(cardId);
      if (!p || p.expiresAt <= Date.now() || !body || body.rootId !== rootId || body.at < Date.now() - TTL || !await this.deps.owns(p)) return;
      if (p.cardId && p.cardId !== cardId || [...this.parents.values()].some(q => q !== p && (q.cardId === cardId || q.rootId === cardId))) return;
      const previous = { cardId: p.cardId, base: p.base, verified: p.verified };
      p.cardId = cardId; p.base = body.base; p.verified = this.rows(p).length > 0;
      try { await this.save(); } catch { Object.assign(p, previous); return; }
      await this.patch(p);
    });
  }
  async hints(deviceId: string, value: any, status: HintStatus): Promise<void> {
    await this.initialize();
    const p = this.parents.get(executionKey(deviceId, value?.messageId));
    if (!p || p.deviceId !== deviceId || p.threadId !== value.threadId || !Number.isSafeInteger(value.generation) || value.generation < 0
      || !Array.isArray(value.names) || !value.names.length || value.names.length > 16
      || value.names.some((n: unknown) => !label(n, 120) || clean(n) !== n || /[\\/]/.test(n as string))) return;
    await this.serial(p.rootId, async () => {
      const generation = p.generation ?? this.rows(p)[0]?.generation;
      if (p.expiresAt <= Date.now() || !await this.deps.owns(p) || generation !== undefined && generation !== value.generation) return;
      const previous = { generation: p.generation, names: p.names, status: p.status };
      p.generation = value.generation; p.names = [...new Set<string>(value.names)]; p.status = status;
      try { await this.save(); } catch (error) { Object.assign(p, previous); throw error; }
      await this.patch(p);
    });
  }
  async refresh(deviceId: string, messageId: string): Promise<void> {
    await this.initialize(); const p = this.parents.get(executionKey(deviceId, messageId)); if (!p) return;
    await this.serial(p.rootId, () => { this.retain(p); return this.patch(p); });
  }
  async allows(identity: InlineIdentity, cardId: string): Promise<boolean> {
    await this.initialize(); const p = this.parents.get(executionKey(identity.deviceId, identity.messageId));
    if (!Number.isSafeInteger(identity.generation) || identity.generation! < 0
      || !p || !sameInlineIdentity(p, identity) || p.generation !== identity.generation) return false;
    return this.healthy && p.cardId === cardId && !!p.base && p.expiresAt > Date.now() && await this.deps.owns(p);
  }
  async requestApproval(openId: string, cardId: string, action: any): Promise<string> {
    await this.initialize();
    const p = [...this.parents.values()].find(p => p.token === action?.id);
    if (!p || p.openId !== openId || p.cardId !== cardId || p.generation !== action.generation
      || !Number.isSafeInteger(action.generation)) return 'File approval is unavailable.';
    return this.serial(p.rootId, async () => {
      if (!this.healthy || p.expiresAt <= Date.now() || !p.base || !await this.deps.owns(p)
        || (this.deps.status?.(p) ?? p.status) !== 'approval' || !this.deps.approvalAvailable?.(p)
        || !this.deps.requestApproval) return 'File approval is unavailable. Use remote-cli files enable.';
      return this.deps.requestApproval(this.ownerFor(p.deviceId, p.messageId)!);
    });
  }

  /** The first-key approval may carry only the exact clicked, still-unverified parent across its epoch change. */
  async migrateApproval(owner: InlineOwner, epoch: string): Promise<boolean> {
    await this.initialize();
    return this.serial(owner.rootId, async () => {
      const p = this.parents.get(executionKey(owner.deviceId, owner.messageId));
      if (!p || !same(p, owner) || p.generation !== owner.generation || p.verified || p.expiresAt <= Date.now()
        || !p.base || !p.cardId || this.rows(p).length || !await this.deps.owns({ ...p, epoch })) return false;
      const old = p.epoch; p.epoch = epoch; p.status = 'ready';
      try { await this.save(); } catch (error) { p.epoch = old; throw error; }
      // Presentation updates must not determine whether durable migration succeeded.
      return true;
    });
  }

  async page(openId: string, cardId: string, action: any): Promise<string> {
    await this.initialize(); const p = [...this.parents.values()].find(p => p.token === action?.id);
    if (!p || p.openId !== openId || p.cardId !== cardId || p.expiresAt <= Date.now() || !Number.isInteger(action.page) || action.page < 0 || action.page >= 30 || !await this.deps.owns(p)) return 'File controls are unavailable.';
    return this.serial(p.rootId, async () => {
      if (p.expiresAt <= Date.now() || !await this.deps.owns(p)) return 'File controls are unavailable.';
      const previous = p.page; p.page = action.page;
      try { await this.save(); } catch (error) { p.page = previous; throw error; }
      await this.patch(p); return 'File list updated.';
    });
  }
  private hash(content: string): string { return createHash('sha256').update(content).digest('hex'); }
  private compose(p: Parent): string {
    const card = JSON.parse(p.base!); const ready = this.rows(p).filter(r => p.generation === undefined || r.generation === p.generation);
    p.generation ??= ready[0]?.generation; p.verified ||= ready.length > 0;
    const names = new Set(ready.map(r => clean(r.name)));
    const statuses = { disabled: 'File retrieval disabled', approval: 'File approval required', upgrade: 'CLI file support required', unavailable: 'Attachment unavailable', ready: 'Attachment not prepared' };
    const status = this.deps.status?.(p) ?? p.status;
    const available = status !== 'disabled' && status !== 'approval';
    const rows: Array<InlineFileRow | { name: string; status: string }> = [...ready.map(r => available ? r : { ...r, op: undefined, status: statuses[status] }), ...p.names.filter(n => !names.has(n)).map(name => ({ name, status: statuses[status] }))];
    if (!rows.length) return p.base!;
    // Reserve panel/title (2), page notation (1), and two navigation buttons/texts (4).
    // Each row adds filename div/text (2), metadata (1), and action button/text (2).
    const pageSize = Math.max(1, Math.min(4, Math.floor((180 - nodes(card) - 7) / 5)));
    const pages = Math.ceil(rows.length / pageSize); p.page = Math.min(p.page, pages - 1);
    const elements: any[] = pages > 1 ? [{ tag: 'markdown', text_size: 'notation', content: `Page ${p.page + 1} of ${pages}` }] : [];
    for (const row of rows.slice(p.page * pageSize, p.page * pageSize + pageSize)) {
      const size = 'size' in row && typeof row.size === 'number' ? `${formatOutputFileSize(row.size)} · ` : '';
      const displayStatus = status === 'approval' && this.deps.approvalAvailable && !this.deps.approvalAvailable(p)
        ? 'File approval required. Run remote-cli files enable, then request this attachment again.' : row.status;
      const expiry = 'expiresAt' in row && typeof row.expiresAt === 'number' ? `\nExpires ${formatOutputExpiry(row.expiresAt)}` : '';
      elements.push({ tag: 'div', text: { tag: 'plain_text', content: clean(row.name) } },
        { tag: 'markdown', text_size: 'notation', content: `<font color='grey'>${size}${metadataLiteral(displayStatus)}${expiry}</font>` });
      const op = 'op' in row ? row.op : undefined;
      const approval = status === 'approval' && !!this.deps.approvalAvailable?.(p);
      elements.push({ tag: 'button', type: op ? 'primary' : 'default', disabled: !op && !approval,
        text: { tag: 'plain_text', content: op === 'retry' ? 'Retry' : 'Get file' },
        ...(approval ? { behaviors: [{ type: 'callback', value: { action: 'output_file_approval', id: p.token, generation: p.generation } }] } : op && 'id' in row ? { behaviors: [{ type: 'callback', value: { action: 'output_file', id: row.id, op, ...(op === 'retry' ? { rev: row.revision } : {}) } }] } : {}) });
    }
    for (const [name, page] of [['Previous', p.page - 1], ['Next', p.page + 1]] as const) if (page >= 0 && page < pages) {
      elements.push({ tag: 'button', type: 'default', text: { tag: 'plain_text', content: name },
        behaviors: [{ type: 'callback', value: { action: 'output_page', id: p.token, page } }] });
    }
    card.body.elements.splice(footerIndex(card.body.elements), 0, { tag: 'collapsible_panel', element_id: PANEL, expanded: true,
      header: { title: { tag: 'plain_text', content: `Files (${rows.length})` } }, elements });
    const result = JSON.stringify(card);
    if (nodes(card) > 180 || Buffer.byteLength(result) > 2_900_000) throw new Error('Inline file panel exceeds card capacity.');
    return result;
  }
  private async patch(p: Parent): Promise<void> {
    if (!this.healthy || !p.cardId || !p.base || p.expiresAt <= Date.now() || !await this.deps.owns(p)) return;
    const body = this.compose(p), hash = this.hash(body);
    if (this.hashes.get(p.cardId) === hash || p.display?.hash === hash && (p.display.confirmed || p.display.attempts >= 3)) return;
    const previous = p.display;
    p.display = { hash, attempts: p.display?.hash === hash ? p.display.attempts + 1 : 1, confirmed: false };
    try { await this.save(); } catch (error) { p.display = previous; throw error; }
    if (!await this.deps.owns(p)) return;
    await this.deps.patch(p.cardId, body); this.hashes.set(p.cardId, hash);
    p.display.confirmed = true; await this.save();
  }
  async destroy(): Promise<void> { this.stopped = true; await Promise.allSettled([...this.tails.values(), this.saveTail]); this.bodies.clear(); }
}
