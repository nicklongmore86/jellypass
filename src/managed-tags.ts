import { Transform, type TransformCallback } from 'node:stream';
import { TAG_PREFIX } from './access-service.js';

/**
 * JSON without the tags JellyPass manages (TAG_PREFIX, in any case) in any list in it. Each names a private title, and a
 * user's `Policy.BlockedTags` has one for every title they may not see. Every other value, an administrator's own tags
 * included, is kept, whatever case Jellyfin was asked to write the property names in.
 */
export function withoutManagedTags(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter((entry) => !(typeof entry === 'string' && entry.trim().toLowerCase().startsWith(TAG_PREFIX))).map(withoutManagedTags);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, withoutManagedTags(entry)]));
}

/** The largest WebSocket message read, its frames' headers included. Jellyfin's own are a few hundred KiB at the most. */
export const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const CONTINUATION = 0;
const TEXT = 1;
const BINARY = 2;
const CLOSE = 8;
const PONG = 10;

interface Frame {
  opcode: number;
  final: boolean;
  headerBytes: number;
  bytes: number;
}

/**
 * The frames Jellyfin sends over a WebSocket, from after its answer to the upgrade, without the tags JellyPass manages.
 * Jellyfin sends each message as JSON text, and one of them, `UserUpdated`, has the user's whole object; Jellyfin 12.1 and
 * later send it whenever the user's policy changes, so for every new private title.
 *
 * A message is held until it is whole, then passed on as the very bytes it came in, or, if it had such a tag, as one frame
 * without it. Control frames are passed on as they come, between a message's fragments too. Nothing is passed on in part:
 * what cannot be read (a message that is not JSON or is past MAX_MESSAGE_BYTES, a compressed or masked frame, any other
 * breach of RFC 6455) is an error, on which the connection is to be closed. No extension may have been negotiated.
 */
export class JellyfinMessages extends Transform {
  /** Bytes not yet a whole frame, and how many there must be before another look at them is worth it. */
  #pending: Buffer[] = [];
  #pendingBytes = 0;
  #neededBytes = 2;
  /** The message being held: its frames as they came, and their payloads. */
  #opcode: number | undefined;
  #frames: Buffer[] = [];
  #payloads: Buffer[] = [];
  #messageBytes = 0;

  public override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.#pending.push(chunk);
    this.#pendingBytes += chunk.length;
    if (this.#pendingBytes < this.#neededBytes) return callback();
    try {
      this.#read(this.#pending.length === 1 ? chunk : Buffer.concat(this.#pending, this.#pendingBytes));
    } catch (error) {
      return callback(error as Error);
    }
    callback();
  }

  /** Jellyfin ended the connection: what it had not finished sending is dropped. */
  public override _flush(callback: TransformCallback): void {
    callback();
  }

  #read(data: Buffer): void {
    let offset = 0;
    for (;;) {
      const rest = data.subarray(offset);
      const frame = this.#frame(rest);
      if (typeof frame === 'number') {
        this.#pending = rest.length ? [rest] : [];
        this.#pendingBytes = rest.length;
        this.#neededBytes = frame;
        return;
      }
      this.#accept(frame, rest.subarray(0, frame.bytes));
      offset += frame.bytes;
    }
  }

  /** The frame `data` begins with, checked before its payload has come; or, if it is not all there, how many bytes are needed. */
  #frame(data: Buffer): Frame | number {
    if (data.length < 2) return 2;
    const [first, second] = [data[0] as number, data[1] as number];
    const opcode = first & 0x0f;
    const final = (first & 0x80) !== 0;
    const control = opcode >= CLOSE;
    if (first & 0x70) throw new Error('a reserved bit is set, with no extension negotiated');
    if (second & 0x80) throw new Error('a frame from the server is masked');
    if (control ? opcode > PONG : opcode > BINARY) throw new Error('unknown kind of frame');
    let size = second & 0x7f;
    if (control && (!final || size > 125)) throw new Error('a control frame is fragmented or too large');
    if (!control && (opcode === CONTINUATION) !== (this.#opcode !== undefined)) throw new Error('a fragment is out of place');
    let headerBytes = 2;
    if (size === 126) {
      headerBytes = 4;
      if (data.length < headerBytes) return headerBytes;
      size = data.readUInt16BE(2);
    } else if (size === 127) {
      headerBytes = 10;
      if (data.length < headerBytes) return headerBytes;
      // Past 2^53 this is not exact, but it is past the limit either way.
      size = Number(data.readBigUInt64BE(2));
    }
    const bytes = headerBytes + size;
    if (!control && this.#messageBytes + bytes > MAX_MESSAGE_BYTES) throw new Error('a message is too large');
    return data.length < bytes ? bytes : { opcode, final, headerBytes, bytes };
  }

  #accept({ opcode, final, headerBytes }: Frame, bytes: Buffer): void {
    if (opcode >= CLOSE) {
      this.push(bytes);
      return;
    }
    if (opcode !== CONTINUATION) this.#opcode = opcode;
    this.#frames.push(bytes);
    this.#payloads.push(bytes.subarray(headerBytes));
    this.#messageBytes += bytes.length;
    if (!final) return;
    let message: unknown;
    try {
      message = JSON.parse(Buffer.concat(this.#payloads).toString('utf8')) as unknown;
    } catch {
      // Not the parser's own error, which quotes the message.
      throw new Error('a message is not JSON');
    }
    const cleaned = JSON.stringify(withoutManagedTags(message));
    if (cleaned === JSON.stringify(message)) for (const frame of this.#frames) this.push(frame);
    else this.push(wholeFrame(this.#opcode ?? TEXT, Buffer.from(cleaned)));
    this.#opcode = undefined;
    this.#frames = [];
    this.#payloads = [];
    this.#messageBytes = 0;
  }
}

/** A message as the one unmasked frame a server sends it in. */
function wholeFrame(opcode: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(payload.length < 126 ? 2 : payload.length < 65_536 ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (header.length === 2) header[1] = payload.length;
  else if (header.length === 4) {
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}
