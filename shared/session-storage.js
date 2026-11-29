/**
 * Durable session state in watch files.
 *
 * A session is only recoverable if the plan is stored with the journal: the journal alone is
 * a list of taps with no exercises to replay them against. The plan (about 19 KB) changes only
 * when a workout is loaded, started or adopted, while a tap changes about a hundred bytes:
 *
 * - `<prefix>-plan-a` / `-b`: a whole state with its plan, written when the plan changes;
 * - `<prefix>-a` / `-b`: a whole state without the plan, naming the plan copy it uses by
 *   sequence number and checksum, written when the log is folded;
 * - `<prefix>-log`: one appended line per other save, naming the state it extends and its index
 *   after it: how many journal events survive, the events after them, and the parts of the sync
 *   state or the start time that changed.
 *
 * The platform has no fsync and no documented atomic rename, and LocalStorage rewrites every key
 * on each save. So nothing is ever written over the newest restorable copy: a new one goes into
 * the other slot of its pair with a higher sequence number, and the newest valid copy wins.
 * Every stored text carries its length and FNV-1a checksum, and is ASCII so a byte cut is a
 * character cut. A copy or line whose length or checksum does not match is ignored, so a watch
 * dying at any byte of any write leaves either the state before that save or the one it was
 * writing. A clear first writes a newer copy that says the session is gone, so no older copy can
 * come back while the files are removed, and that marker goes last, once every other file reads
 * as missing.
 *
 * A file that exists but cannot be read may hold the newest state. Then load() throws an error
 * with code SESSION_UNREADABLE, and until a read shows no session this run has not handed out,
 * no file is written over or removed: saves stay in memory and report failure.
 *
 * Up to 0.5.15 the whole snapshot was one LocalStorage value. When the files also hold a session,
 * the value wins unless the files say they replaced it or extend its journal (a build that wrote
 * it after the files did can only be 0.5.15 after a downgrade). It is removed only when it is the
 * value this run read, once a file save holding its journal was read back.
 */

export const SESSION_UNREADABLE = 'SESSION_UNREADABLE';

const LEGACY_VERSION = 2;
const FORMAT = 3;
// The log is folded into a new state copy once it outgrows the journal of the copy it extends,
// so a fold, about one journal, comes ever less often and every save costs the same over a long
// workout. A launch replays at most about one journal of lines.
const LOG_MIN = 6_000;
const LOG_LOW_CAP = LOG_MIN * 3;
const HEADER = /^([A-Z])(\d{1,9}):([0-9a-f]{8}):/;

function hash32Step(hash, text) {
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return hash;
}

function hash32(text) {
  return hash32Step(0x811c9dc5, text) >>> 0;
}

function checksum(text) {
  return hash32(text).toString(16).padStart(8, '0');
}

const eventHash = (event) => hash32(JSON.stringify(event)) | 0;

const HAS_NON_ASCII = /[^\x00-\x7f]/;
const NON_ASCII = /[^\x00-\x7f]/g;
const ascii = (json) => (HAS_NON_ASCII.test(json)
  ? json.replace(NON_ASCII, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
  : json);

function encode(tag, body, sum = checksum(body)) {
  return `${tag}${body.length}:${sum}:${body}`;
}

function bufferedEmitter(emit, limit = 2048) {
  let buf = '';
  const push = (piece) => {
    if (!piece) return;
    if (buf.length + piece.length > limit && buf.length > 0) {
      emit(buf);
      buf = '';
    }
    if (piece.length >= limit) emit(piece);
    else buf += piece;
  };
  push.flush = () => {
    if (buf.length > 0) {
      emit(buf);
      buf = '';
    }
  };
  return push;
}

function resolveJson(value, key) {
  return value !== null && typeof value === 'object' && typeof value.toJSON === 'function'
    ? value.toJSON(key)
    : value;
}

// Serializes a value in bounded ASCII pieces so large plans never allocate a whole-plan string.
function emitJsonValue(value, emit, maxChunk) {
  if (value === null || typeof value === 'boolean') {
    emit(String(value));
    return;
  }
  if (typeof value === 'number') {
    emit(Number.isFinite(value) ? String(value) : 'null');
    return;
  }
  if (typeof value === 'string') {
    if (value.length <= maxChunk) {
      emit(ascii(JSON.stringify(value)));
      return;
    }
    emit('"');
    let i = 0;
    while (i < value.length) {
      let end = Math.min(i + maxChunk, value.length);
      if (end < value.length) {
        const code = value.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end -= 1;
      }
      emit(ascii(JSON.stringify(value.slice(i, end)).slice(1, -1)));
      i = end;
    }
    emit('"');
    return;
  }
  if (Array.isArray(value)) {
    emit('[');
    for (let i = 0; i < value.length; i++) {
      if (i > 0) emit(',');
      const item = resolveJson(value[i], String(i));
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        emit('null');
      } else {
        emitJsonValue(item, emit, maxChunk);
      }
    }
    emit(']');
    return;
  }
  if (typeof value === 'object') {
    emit('{');
    let first = true;
    for (const propKey of Object.keys(value)) {
      const prop = resolveJson(value[propKey], propKey);
      if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') continue;
      if (!first) emit(',');
      first = false;
      emit(`${ascii(JSON.stringify(propKey))}:`);
      emitJsonValue(prop, emit, maxChunk);
    }
    emit('}');
    return;
  }
  emit('null');
}

function emitJson(value, emit, maxChunk = 512) {
  emitJsonValue(resolveJson(value, ''), emit, maxChunk);
}

/** The checked body of a stored text, or null when it is torn, corrupted or another kind of text. */
function verified(text, tag) {
  if (typeof text !== 'string') return null;
  const header = HEADER.exec(text);
  if (!header || header[1] !== tag) return null;
  const body = text.slice(header[0].length);
  if (body.length !== Number(header[2]) || checksum(body) !== header[3]) return null;
  return { sum: header[3], body };
}

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Every copy starts this way, so its sequence number is read without parsing a 19 KB plan.
const COPY_START = new RegExp(`^\\{"v":${FORMAT},"seq":(\\d{1,15}),`);

const defaultSync = (plan) => ({ mode: plan?.source === 'WORKOUT_API' ? 'DIRECT' : 'LEGACY' });

/** The sync state as one JSON text per top-level field, so a save stores only the fields that changed. */
function syncParts(sync) {
  const parts = {};
  if (sync && typeof sync === 'object' && !Array.isArray(sync)) {
    for (const key of Object.keys(sync)) {
      if (sync[key] !== undefined) parts[key] = JSON.stringify(sync[key]);
    }
  }
  return parts;
}

const syncText = (parts) => `{${Object.keys(parts).map((key) => `${JSON.stringify(key)}:${parts[key]}`).join(',')}}`;

/** The line fields that turn `parts` into `next`, or '' when nothing changed: `u` sets fields, `r` removes them. */
function syncChange(parts, next) {
  const update = Object.keys(next).filter((key) => parts[key] !== next[key]).map((key) => `${JSON.stringify(key)}:${next[key]}`);
  const removed = Object.keys(parts).filter((key) => !(key in next)).map((key) => JSON.stringify(key));
  return `${update.length ? `,"u":{${update.join(',')}}` : ''}${removed.length ? `,"r":[${removed.join(',')}]` : ''}`;
}

function applySyncChange(parts, record) {
  // Lines written before fields were stored apart carried the whole sync state.
  if ('s' in record) return syncParts(record.s);
  const next = { ...parts, ...syncParts(record.u) };
  if (Array.isArray(record.r)) for (const key of record.r) delete next[key];
  return next;
}

/** In-memory watch files, for tests. */
export function createMemoryStorageAdapter() {
  const files = new Map();
  return {
    files,
    read: (name) => (files.has(name) ? files.get(name) : null),
    write: (name, data) => { files.set(name, data); },
    append: (name, data) => { files.set(name, (files.get(name) ?? '') + data); },
    remove: (name) => { files.delete(name); },
  };
}

function asciiBuffer(text) {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index);
  return bytes.buffer;
}

/**
 * Files in the app's `/data` directory through `@zos/fs`, injected so Node tests never load it.
 * The store only hands it ASCII, so a string length is a byte count.
 *
 * `read` returns null only for a missing file and throws for one that exists but did not read.
 * The API promises no result from writeFileSync, writeSync or closeSync, so every write is checked
 * by the file size afterwards (one stat per append), and a mismatch is a failed write.
 */
export function createWatchFileAdapter(fs, { onWrite = null } = {}) {
  // File sizes this run read or checked, so an append needs one stat.
  const sizes = new Map();
  const sizeOf = (name) => {
    const stat = fs.statSync({ path: name });
    return stat ? stat.size : null;
  };
  const readRaw = (name) => {
    try {
      return fs.readFileSync({ path: name, options: { encoding: 'utf8' } });
    } catch (err) {
      return err;
    }
  };
  const timed = (bytes, write) => {
    const startedAt = Date.now();
    write();
    if (typeof onWrite === 'function') onWrite(Date.now() - startedAt, bytes);
  };
  const withFd = (name, flag, fn) => {
    const fd = fs.openSync({ path: name, flag });
    // An Active 2 hands back a descriptor that prints as a number without being one: judging it
    // by its type refused every open and left the file open, one more descriptor per save.
    // An empty string, a boolean or an array would count as zero: none of them is a descriptor.
    const usable = fd != null && fd !== '' && typeof fd !== 'boolean' && !Array.isArray(fd) && Number(fd) >= 0;
    if (!usable) {
      const err = new Error(`open ${name} failed (fd=${String(fd)} ${typeof fd})`);
      // No descriptor means nothing was written, which lets the caller write another way at once.
      err.openFailed = true;
      throw err;
    }
    let writeErr = null;
    try {
      fn(fd);
    } catch (err) {
      writeErr = err;
    } finally {
      try {
        fs.closeSync({ fd });
      } catch (closeErr) {
        // The caller's size check says whether the bytes landed; a failed close alone proves nothing.
        note('close failed:', message(closeErr));
      }
    }
    if (writeErr) throw writeErr;
  };
  return {
    read(name) {
      // Read first: a stat that wrongly says a file is gone must not hide its content.
      const text = readRaw(name);
      if (typeof text === 'string') {
        sizes.set(name, text.length);
        return text;
      }
      // undefined means missing or "failed to be read"; only stat tells which.
      const size = sizeOf(name);
      sizes.set(name, size ?? 0);
      if (size === null) return null;
      if (size === 0) return '';
      throw new Error(`${name} not read: ${message(text)}`);
    },
    write(name, data) {
      timed(data.length, () => {
        sizes.delete(name);
        const before = sizeOf(name);
        fs.writeFileSync({ path: name, data, options: { encoding: 'utf8' } });
        // A file of the same size before could be untouched: only its content tells.
        if (sizeOf(name) !== data.length || (before === data.length && data.length > 0 && readRaw(name) !== data)) {
          throw new Error(`write to ${name} did not land`);
        }
        sizes.set(name, data.length);
      });
    },
    writeChunks(name, emit, totalLength) {
      timed(totalLength, () => {
        sizes.delete(name);
        // Removing any older file first ensures sizeOf(name) === totalLength proves all bytes landed without reading back.
        if (sizeOf(name) !== null) {
          fs.rmSync({ path: name });
          if (sizeOf(name) !== null) throw new Error(`remove ${name} before write failed`);
        }
        let pos = 0;
        withFd(name, fs.O_WRONLY | fs.O_CREAT | fs.O_TRUNC, (fd) => {
          emit((chunk) => {
            if (!chunk.length) return;
            fs.writeSync({ fd, buffer: asciiBuffer(chunk), options: { position: pos } });
            pos += chunk.length;
          });
        });
        if (pos !== totalLength || sizeOf(name) !== totalLength) {
          throw new Error(`write to ${name} did not land`);
        }
        sizes.set(name, totalLength);
      });
    },
    append(name, data) {
      timed(data.length, () => {
        const start = sizes.has(name) ? sizes.get(name) : (sizeOf(name) ?? 0);
        sizes.delete(name);
        withFd(name, fs.O_WRONLY | fs.O_CREAT | fs.O_APPEND, (fd) => {
          // The position lands the line at the end even where O_APPEND is not honoured.
          fs.writeSync({ fd, buffer: asciiBuffer(data), options: { position: start } });
        });
        if (sizeOf(name) !== start + data.length) throw new Error(`append to ${name} did not land`);
        sizes.set(name, start + data.length);
      });
    },
    remove(name) {
      sizes.delete(name);
      // rmSync reports a failure only by its result, which is not 0 for a missing file either.
      fs.rmSync({ path: name });
      if (fs.statSync({ path: name })) throw new Error(`remove ${name} failed`);
      sizes.set(name, 0);
    },
    stat(name) {
      try {
        return sizeOf(name);
      } catch {
        return '?';
      }
    },
  };
}

function parseLegacy(raw) {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!parsed || (parsed.version !== 1 && parsed.version !== LEGACY_VERSION)) return null;
  if (!parsed.plan || !Array.isArray(parsed.journal)) return null;
  return {
    plan: parsed.plan,
    journal: parsed.journal,
    startedAt: parsed.startedAt ?? null,
    sync: parsed.version === 1 ? { mode: 'LEGACY' } : (parsed.sync || defaultSync(parsed.plan)),
  };
}

const isPrefix = (short, long) => short.length <= long.length && short.every((hash, index) => hash === long[index]);
const sameHashes = (a, b) => a.length === b.length && a.every((hash, index) => hash === b[index]);

const message = (err) => err?.message || String(err);
const note = (...parts) => console.log('[session-store]', ...parts);
const rawSum = (raw) => checksum(typeof raw === 'string' ? raw : JSON.stringify(raw));

/**
 * `files`: `{read(name), write(name, text), append(name, text), remove(name)}`; `read` returns
 * null for a missing file, and throws or returns a non-string for one that exists but did not read.
 * `legacy`: `{read(), remove()}`, the LocalStorage value older builds wrote.
 */
export function createSessionStore(files, { legacy = null, prefix = 'lifto-session', isMemoryLow = () => false, onFail: reportFail = () => {} } = {}) {
  // A broken reporter must neither turn a handled save failure into a throw nor be called twice for it.
  const onFail = (kind) => {
    try {
      reportFail(kind);
    } catch {
      // The save already failed and is reported through its return value.
    }
  };
  const names = {
    state: [`${prefix}-a.dat`, `${prefix}-b.dat`],
    plan: [`${prefix}-plan-a.dat`, `${prefix}-plan-b.dat`],
    log: `${prefix}-log.dat`,
  };
  // What the files hold, as this run last wrote or read them; null until it knows.
  let disk = null;
  // Shallow snapshot retained only while the files cannot store the latest state.
  let memory = null;
  // Set once the log cannot be opened: later saves of this run write whole copies.
  let appendUnavailable = false;
  // Plan object and its copy identity `{ ref, seq, sum }` so recovery avoids re-parsing or re-writing it.
  let knownPlan = null;
  // Set when a session file did not read: until a read shows no session this run has not handed
  // out, nothing is written over or removed.
  let blocked = false;
  // The 0.5.15 value this run read: `{sum, hashes}`, the only one it may remove.
  let legacySeen = null;
  // The highest sequence number this run wrote, so no copy is written twice under one number.
  let lastSeq = 0;

  function readText(name, unreadable) {
    let text;
    try {
      text = files.read(name);
    } catch (err) {
      unreadable.push(`${name} (${message(err)})`);
      return null;
    }
    if (text === null || typeof text === 'string') return text;
    unreadable.push(name);
    return null;
  }

  function readCopies(unreadable) {
    const copies = [];
    for (const kind of ['P', 'S']) {
      for (const slot of [0, 1]) {
        const copy = verified(readText((kind === 'P' ? names.plan : names.state)[slot], unreadable), kind);
        const seq = copy && COPY_START.exec(copy.body);
        if (seq) copies.push({ kind, slot, sum: copy.sum, seq: Number(seq[1]), body: copy.body });
      }
    }
    return copies.sort((a, b) => b.seq - a.seq);
  }

  // Only the copy that is restored, and its plan, are parsed.
  const valueOf = (copy) => {
    if (!('value' in copy)) copy.value = parsed(copy.body);
    return copy.value;
  };

  /** The newest restorable state in the files, and which slots must not be written over. */
  function readDisk({ withSnapshot = false } = {}) {
    const unreadable = [];
    const copies = readCopies(unreadable);
    const log = readText(names.log, unreadable);
    const found = {
      unreadable,
      copies: copies.map(({ kind, slot }) => ({ kind, slot })),
      logLength: typeof log === 'string' ? log.length : 0,
      maxSeq: copies.length ? copies[0].seq : 0,
      stateSeqs: [0, 1].map((slot) => copies.find((copy) => copy.kind === 'S' && copy.slot === slot)?.seq ?? -1),
      newest: null,
      cleared: null,
      planSlot: null,
      session: null,
      snapshot: null,
    };
    if (unreadable.length) return found;
    const lines = typeof log === 'string' ? log.split('\n') : [];
    for (const copy of copies) {
      const value = valueOf(copy);
      copy.body = null;
      copy.value = null;
      if (value?.cleared) {
        found.newest = { kind: copy.kind, slot: copy.slot };
        found.cleared = { l: value.l };
        return found;
      }
      const plan = copy.kind === 'P'
        ? copy
        : copies.find((other) => other.kind === 'P' && other.seq === value?.p && other.sum === value?.ph);
      if (!plan || !Array.isArray(value?.j)) continue;
      let planObj;
      if (knownPlan && plan.seq === knownPlan.seq && plan.sum === knownPlan.sum) {
        planObj = knownPlan.ref;
      } else {
        const planValue = plan === copy ? value : valueOf(plan);
        if (!planValue?.plan) continue;
        planObj = planValue.plan;
      }
      plan.body = null;
      plan.value = null;
      const hashes = [];
      const journal = withSnapshot ? [] : null;
      let baseSize = 0;
      for (let i = 0; i < value.j.length; i++) {
        const event = value.j[i];
        const text = JSON.stringify(event);
        baseSize += ascii(text).length + (i > 0 ? 1 : 0);
        hashes.push(hash32(text) | 0);
        if (journal) journal.push(event);
      }
      let sync = syncParts(value.s);
      let { t: startedAt } = value;
      let index = 0;
      for (const line of lines) {
        const checked = verified(line, 'R');
        const record = checked && parsed(checked.body);
        if (!record || record.b !== copy.seq || record.h !== copy.sum || record.i !== index) continue;
        if (!Number.isSafeInteger(record.k) || record.k < 0 || record.k > hashes.length || !Array.isArray(record.a)) continue;
        hashes.length = record.k;
        if (journal) journal.length = record.k;
        for (const event of record.a) {
          hashes.push(eventHash(event));
          if (journal) journal.push(event);
        }
        sync = applySyncChange(sync, record);
        if ('t' in record) startedAt = record.t;
        index += 1;
      }
      Object.assign(found, {
        newest: { kind: copy.kind, slot: copy.slot },
        planSlot: plan.slot,
        session: {
          seq: copy.seq,
          sum: copy.sum,
          planSeq: plan.seq,
          planSum: plan.sum,
          plan: planObj,
          hashes,
          // The journal objects last handed out or saved, so an unchanged event is found without serialising it.
          refs: journal ? journal.slice() : [],
          sync,
          startedAt: JSON.stringify(startedAt ?? null),
          logIndex: index,
          baseSize,
          legacySum: value.l,
        },
        snapshot: withSnapshot
          ? {
              plan: planObj,
              journal,
              startedAt: startedAt ?? null,
              sync: Object.keys(sync).length ? JSON.parse(syncText(sync)) : defaultSync(planObj),
            }
          : null,
      });
      return found;
    }
    return found;
  }

  /** A state slot holding neither the newest restorable state nor anything newer. */
  function freeStateSlot(found) {
    if (found.newest?.kind === 'S') return 1 - found.newest.slot;
    return found.stateSeqs[0] <= found.stateSeqs[1] ? 0 : 1;
  }

  /** The old value with its checksum, or null when there is none or it is not a session. */
  function readLegacy() {
    if (!legacy) return null;
    try {
      const raw = legacy.read();
      if (!raw) return null;
      const snapshot = parseLegacy(raw);
      if (!snapshot) return null;
      const hashes = snapshot.journal.map(eventHash);
      return { snapshot, sum: rawSum(raw), hashes };
    } catch (err) {
      note('old snapshot unreadable:', message(err));
      return null;
    }
  }

  /** Removes the old value when it is still the one this run read. */
  function removeLegacy() {
    if (!legacySeen) return;
    try {
      const raw = legacy.read();
      if (raw == null) {
        legacySeen = null;
        return;
      }
      if (rawSum(raw) !== legacySeen.sum) {
        note('old snapshot changed since it was read, kept');
        legacySeen = null;
        return;
      }
      legacy.remove();
      legacySeen = null;
    } catch (err) {
      note('old snapshot not removed:', message(err));
    }
  }

  /**
   * Reads the files when this run does not know them. False while they hold what must not be
   * written over: a file that did not read, or, after one did not, a session not handed out.
   */
  function writable() {
    if (disk && !blocked) return true;
    disk = readDisk();
    if (disk.unreadable.length) {
      note('read failed:', disk.unreadable.join(', '));
      blocked = true;
      disk = null;
      return false;
    }
    if (blocked && disk.session) {
      note('unread session kept');
      disk = null;
      return false;
    }
    blocked = false;
    return true;
  }

  /**
   * Stores the whole state in one write: with the plan in the free plan slot when the plan
   * changed, else in the free state slot with a reference to the plan copy.
   */
  function writeState(plan, journal, hashes, sync, startedAt) {
    const known = disk.session && disk.session.plan === plan ? disk.session : null;
    const seq = Math.max(disk.maxSeq, lastSeq) + 1;
    lastSeq = seq;
    let journalLen = 0;
    const emitStateBody = (rawEmit, countJournal = false) => {
      const emit = bufferedEmitter(rawEmit, 2048);
      if (known) {
        emit(`{"v":${FORMAT},"seq":${seq},"p":${known.planSeq},"ph":"${known.planSum}"`);
      } else {
        emit(`{"v":${FORMAT},"seq":${seq},"plan":`);
        emitJson(plan, emit, 512);
      }
      emit(',"j":');
      if (countJournal) {
        emitJson(journal, (piece) => {
          journalLen += piece.length;
          emit(piece);
        }, 512);
      } else {
        emitJson(journal, emit, 512);
      }
      emit(',"s":');
      emit(ascii(syncText(sync)));
      emit(`,"t":${startedAt}`);
      if (legacySeen) emit(`,"l":"${legacySeen.sum}"`);
      emit('}');
      emit.flush();
    };
    let bodyLen = 0;
    let hash = 0x811c9dc5;
    const stateSeqs = [...disk.stateSeqs];
    let planSlot = disk.planSlot;
    let targetName;
    let newest;
    let planCopy;
    if (known) {
      const slot = freeStateSlot(disk);
      targetName = names.state[slot];
      stateSeqs[slot] = seq;
      newest = { kind: 'S', slot };
      planCopy = { planSeq: known.planSeq, planSum: known.planSum };
    } else {
      planSlot = disk.planSlot === null ? 0 : 1 - disk.planSlot;
      targetName = names.plan[planSlot];
      newest = { kind: 'P', slot: planSlot };
      planCopy = { planSeq: seq };
    }
    let sum;
    let baseSize;
    // Folds (known) empty the log on success and hold only the journal, so keep single-shot write
    // (no multi-chunk hole risk, no openSync). Plan copies (!known) are ~20-30 KB and never discard
    // older data on success, so write them in chunks and fall back to writeFileSync if that fails.
    let usedChunks = false;
    if (!known && typeof files.writeChunks === 'function') {
      emitStateBody((piece) => {
        bodyLen += piece.length;
        hash = hash32Step(hash, piece);
      }, true);
      sum = (hash >>> 0).toString(16).padStart(8, '0');
      const header = `P${bodyLen}:${sum}:`;
      baseSize = Math.max(0, journalLen - 2);
      try {
        files.writeChunks(targetName, (writePiece) => {
          writePiece(header);
          emitStateBody(writePiece);
        }, header.length + bodyLen);
        usedChunks = true;
      } catch {
        const chunks = [header];
        emitStateBody((piece) => {
          if (piece) chunks.push(piece);
        });
        files.write(targetName, chunks.join(''));
      }
    } else {
      const chunks = [''];
      emitStateBody((piece) => {
        if (!piece) return;
        bodyLen += piece.length;
        hash = hash32Step(hash, piece);
        chunks.push(piece);
      }, true);
      sum = (hash >>> 0).toString(16).padStart(8, '0');
      chunks[0] = `${known ? 'S' : 'P'}${bodyLen}:${sum}:`;
      baseSize = Math.max(0, journalLen - 2);
      files.write(targetName, chunks.join(''));
    }
    if (!known) {
      planCopy.planSum = sum;
      knownPlan = { ref: plan, seq, sum };
    }
    // Lines name the copy they extend, so older lines may stay: a fold empties the log; a single-shot
    // plan change empties it when half full, while a chunked plan write leaves older data intact.
    let logLength = disk.logLength;
    if (logLength > 0 && (known || (!usedChunks && logLength > LOG_MIN / 2))) {
      files.write(names.log, '');
      logLength = 0;
    }
    disk = {
      unreadable: [],
      copies: [newest],
      logLength,
      maxSeq: seq,
      stateSeqs,
      newest,
      cleared: null,
      planSlot,
      session: {
        ...planCopy,
        seq,
        sum,
        plan,
        hashes,
        refs: journal.slice(),
        sync,
        startedAt,
        logIndex: 0,
        baseSize,
        legacySum: null,
      },
    };
    if (legacySeen) {
      // The old value goes only once the files give back what was just written, and it with it.
      const check = readDisk().session;
      if (!check || check.seq !== seq || !sameHashes(check.hashes, hashes)) {
        throw new Error('stored session did not read back');
      }
      if (legacySeen) legacySeen.replaced = true;
      removeLegacy();
    }
  }

  function save({ plan, journal, startedAt = null, sync = null }) {
    if (!plan || !Array.isArray(journal)) return false;
    const parts = syncParts(sync || defaultSync(plan));
    const startedText = JSON.stringify(startedAt);
    try {
      if (!writable()) {
        memory = { plan, journal: journal.slice(), startedAt, sync: sync ? { ...sync } : defaultSync(plan) };
        onFail('unreadable');
        return false;
      }
      // While an old value is still on the watch, or after a failed write, a whole state copy
      // repairs any partial log write (reusing the known plan copy without rewriting the plan).
      const current = memory === null && !(legacySeen && !legacySeen.replaced) && disk.session?.plan === plan
        ? disk.session
        : null;
      if (current) {
        // Events are replaced, never edited, so an event saved before is found by identity; one
        // that is not is compared by its hash.
        let keep = 0;
        const limit = Math.min(journal.length, current.hashes.length);
        while (keep < limit) {
          const event = journal[keep];
          if (current.refs[keep] !== event) {
            if (eventHash(event) !== current.hashes[keep]) break;
            current.refs[keep] = event;
          }
          keep += 1;
        }
        const addedCount = journal.length - keep;
        const syncFields = syncChange(current.sync, parts);
        const startChanged = startedText !== current.startedAt;
        if (keep === current.hashes.length && addedCount === 0 && !syncFields && !startChanged) {
          memory = null;
          return true;
        }
        const added = addedCount > 0 ? journal.slice(keep).map((event) => JSON.stringify(event)) : [];
        const line = `\n${encode('R', ascii(
          `{"b":${current.seq},"h":"${current.sum}","i":${current.logIndex},"k":${keep},"a":[${added.join(',')}]`
          + `${syncFields}${startChanged ? `,"t":${startedText}` : ''}}`
        ))}`;
        const lowMemory = typeof isMemoryLow === 'function' && isMemoryLow();
        const logLimit = Math.max(lowMemory ? LOG_LOW_CAP : LOG_MIN, current.baseSize);
        let appended = !appendUnavailable && disk.logLength + line.length <= logLimit;
        if (appended) {
          try {
            files.append(names.log, line);
          } catch (err) {
            if (!(err && err.openFailed)) throw err;
            // An Active 2 refused to open the log with 1 MB free: a failed save on every tap, each one
            // followed by a reread of all the files. The whole copy below stores this save instead.
            appendUnavailable = true;
            appended = false;
            note('append unavailable:', message(err));
          }
        }
        if (appended) {
          disk.logLength += line.length;
          current.hashes.length = keep;
          for (const text of added) current.hashes.push(hash32(text) | 0);
          current.refs.length = keep;
          for (let i = keep; i < journal.length; i++) current.refs.push(journal[i]);
          Object.assign(current, { sync: parts, startedAt: startedText, logIndex: current.logIndex + 1 });
          memory = null;
          return true;
        }
        const nextHashes = current.hashes.slice(0, keep);
        for (const text of added) nextHashes.push(hash32(text) | 0);
        writeState(plan, journal, nextHashes, parts, startedText);
      } else {
        writeState(plan, journal, journal.map(eventHash), parts, startedText);
      }
      memory = null;
      return true;
    } catch (err) {
      const fileSizes = typeof files.stat === 'function'
        ? [names.state[0], names.state[1], names.plan[0], names.plan[1], names.log]
            .map((name) => `${name}=${files.stat(name) ?? '-'}`)
            .join(' ')
        : '';
      note('write failed:', fileSizes ? `${message(err)} ${fileSizes}` : message(err));
      // A write may have landed partly or not at all: the next save reads the files again and
      // appends or folds onto what actually landed without retaining a serialized copy.
      disk = null;
      memory = { plan, journal: journal.slice(), startedAt, sync: sync ? { ...sync } : defaultSync(plan) };
      onFail('write');
      return false;
    }
  }

  function load() {
    if (memory !== null && !blocked) {
      return {
        plan: memory.plan,
        journal: memory.journal.slice(),
        startedAt: memory.startedAt,
        sync: { ...memory.sync },
      };
    }
    const found = readDisk({ withSnapshot: true });
    if (found.unreadable.length) {
      note('read failed:', found.unreadable.join(', '));
      blocked = true;
      disk = null;
      const err = new Error(`session files not read: ${found.unreadable.join(', ')}`);
      err.code = SESSION_UNREADABLE;
      throw err;
    }
    // Whatever this returns is what the caller now holds, so later saves may write over it.
    blocked = false;
    memory = null;
    const snapshot = found.snapshot;
    found.snapshot = null;
    if (found.session) {
      knownPlan = { ref: found.session.plan, seq: found.session.planSeq, sum: found.session.planSum };
    }
    // Keeps the plan this run wrote, so the next save still knows it is unchanged.
    if (!(disk?.session && found.session && disk.session.seq === found.session.seq
      && disk.session.logIndex === found.session.logIndex)) {
      disk = found;
    }
    const old = readLegacy();
    if (old) {
      const replacedBy = found.session ? found.session.legacySum : found.cleared?.l;
      if (replacedBy === old.sum || (found.session && isPrefix(old.hashes, found.session.hashes))) {
        // The files hold this value's gestures or cleared them: it goes with the next copy or clear.
        legacySeen = { ...old, replaced: replacedBy === old.sum };
      } else {
        if (found.session || found.cleared) note('old snapshot is newer than the files');
        legacySeen = old;
        return old.snapshot;
      }
    }
    return snapshot;
  }

  function remove(name) {
    try {
      files.remove(name);
      return true;
    } catch (err) {
      note('file not removed:', message(err));
      return false;
    }
  }

  /** True once no file or old value can bring the session back. */
  function clear() {
    memory = null;
    knownPlan = null;
    if (!blocked) disk = null;
    if (!writable()) {
      disk = null;
      return false;
    }
    const found = disk;
    disk = null;
    // A newer copy saying the session is gone outranks every older one while files are removed.
    let tombstone = null;
    if (found.copies.length) {
      tombstone = freeStateSlot(found);
      const seq = Math.max(found.maxSeq, lastSeq) + 1;
      lastSeq = seq;
      try {
        files.write(names.state[tombstone], encode('S',
          `{"v":${FORMAT},"seq":${seq},"cleared":true${legacySeen ? `,"l":"${legacySeen.sum}"` : ''}}`));
      } catch (err) {
        note('clear marker not written:', message(err));
        tombstone = null;
      }
    }
    if (tombstone === null) {
      // Without the marker, oldest first, so a dead watch never finds an older state than before.
      removeLegacy();
      const newestLast = [...found.copies].reverse().map((copy) => (copy.kind === 'P' ? names.plan : names.state)[copy.slot]);
      for (const name of [...names.plan, ...names.state]) if (!newestLast.includes(name)) remove(name);
      for (const name of newestLast) remove(name);
      remove(names.log);
      const left = [];
      return !legacySeen && [...names.plan, ...names.state, names.log].every((name) => readText(name, left) === null)
        && !left.length;
    }
    const others = [names.state[1 - tombstone], ...names.plan, names.log];
    others.forEach(remove);
    removeLegacy();
    // The marker outlives every other file: a removal can report success and leave the file.
    const unreadable = [];
    if (!legacySeen && others.every((name) => readText(name, unreadable) === null) && !unreadable.length) {
      remove(names.state[tombstone]);
    }
    return true;
  }

  return {
    /**
     * Returns `{plan, journal, startedAt, sync}` or null when there is nothing to resume; throws
     * an error with code SESSION_UNREADABLE when a session file exists but did not read.
     */
    load,
    save,
    hasSession: () => load() !== null,
    clear,
  };
}
