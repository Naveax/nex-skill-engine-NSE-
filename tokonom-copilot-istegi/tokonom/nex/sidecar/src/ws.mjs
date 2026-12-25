import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { HttpError } from './config.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payload = Buffer.alloc(0), fin = true) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }
  header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  return Buffer.concat([header, payload]);
}

export class WsConnection extends EventEmitter {
  constructor(socket, head = Buffer.alloc(0), { maxPayload = 8 * 1024 * 1024 } = {}) {
    super();
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = null;
    this.closing = false;
    this.closed = false;
    this.lastActivity = Date.now();
    socket.setNoDelay(true);
    socket.on('data', chunk => {
      this.lastActivity = Date.now();
      if (this.closing) return;
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      try {
        this._parse();
      } catch (e) {
        this.close(e.wsCode || 1002, e.wsReason || 'protocol error');
      }
    });
    socket.on('close', () => this._closed());
    socket.on('error', () => {
      this.lastActivity = Date.now();
      this._closed();
    });
    if (head && head.length) {
      this.buffer = Buffer.from(head);
      try {
        this._parse();
      } catch (e) {
        this.close(e.wsCode || 1002, e.wsReason || 'protocol error');
      }
    }
  }

  feed(chunk) {
    if (!chunk || !chunk.length || this.closing || this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    try {
      this._parse();
    } catch (e) {
      this.close(e.wsCode || 1002, e.wsReason || 'protocol error');
    }
  }

  _protocolError(reason, code = 1002) {
    const err = new Error(reason);
    err.wsCode = code;
    err.wsReason = reason;
    return err;
  }

  _parse() {
    while (!this.closing) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      if (rsv !== 0) throw this._protocolError('RSV bits not supported');
      if (!masked) throw this._protocolError('client frames must be masked');
      let offset = 2;
      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const hi = this.buffer.readUInt32BE(2);
        const lo = this.buffer.readUInt32BE(6);
        if (hi !== 0) throw this._protocolError('frame too large', 1009);
        payloadLen = lo;
        offset = 10;
      }
      const isControl = opcode >= 0x8;
      if (isControl && (!fin || payloadLen > 125)) throw this._protocolError('invalid control frame');
      if (payloadLen > this.maxPayload) throw this._protocolError('frame too large', 1009);
      const needed = offset + 4 + payloadLen;
      if (this.buffer.length < needed) return;
      const mask = this.buffer.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) payload[i] = this.buffer[offset + i] ^ mask[i % 4];
      this.buffer = this.buffer.subarray(needed);
      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) { // close
      let code = 1000;
      let reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString('utf8').slice(0, 120);
      }
      if (!this.closing) this._sendFrame(0x8, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0));
      this.closing = true;
      this.closeCode = code;
      this.closeReason = reason;
      this.socket.end();
      this._closed();
      return;
    }
    if (opcode === 0x9) { // ping
      this._sendFrame(0xa, payload);
      return;
    }
    if (opcode === 0xa) { // pong
      this.lastActivity = Date.now();
      this.emit('pong', payload);
      return;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (this.fragmentOpcode !== null) throw this._protocolError('interleaved data frame');
      if (fin) {
        this._deliver(opcode, payload);
      } else {
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
        this.fragmentBytes = payload.length;
      }
      return;
    }
    if (opcode === 0x0) {
      if (this.fragmentOpcode === null) throw this._protocolError('unexpected continuation frame');
      this.fragmentBytes += payload.length;
      if (this.fragmentBytes > this.maxPayload) throw this._protocolError('fragmented message too large', 1009);
      this.fragments.push(payload);
      if (fin) {
        const all = Buffer.concat(this.fragments, this.fragmentBytes);
        const op = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentBytes = 0;
        this.fragmentOpcode = null;
        this._deliver(op, all);
      }
      return;
    }
    throw this._protocolError('unknown opcode');
  }

  _deliver(opcode, payload) {
    if (opcode === 0x1) {
      this.emit('message', payload.toString('utf8'));
    } else {
      this.emit('binary', payload);
    }
  }

  _sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return false;
    if (this.closing && opcode !== 0x8) return false;
    try {
      this.socket.write(encodeFrame(opcode, payload));
      return true;
    } catch {
      return false;
    }
  }

  sendText(text) {
    if (this.closed || this.closing) return false;
    this.lastActivity = Date.now();
    return this._sendFrame(0x1, Buffer.from(String(text), 'utf8'));
  }

  ping() {
    return this._sendFrame(0x9, Buffer.alloc(0));
  }

  close(code = 1000, reason = '') {
    if (this.closed || this.closing) return;
    this.closing = true;
    const reasonBuf = Buffer.from(String(reason).slice(0, 120), 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this._sendFrame(0x8, payload);
    try { this.socket.end(); } catch {}
    // Ensure close is eventually observed even if peer does not close.
    const timer = setTimeout(() => {
      try { this.socket.destroy(); } catch {}
      this._closed();
    }, 1000);
    if (typeof timer.unref === 'function') timer.unref();
  }

  terminate() {
    try { this.socket.destroy(); } catch {}
    this._closed();
  }

  _closed() {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;
    this.emit('close', this.closeCode, this.closeReason);
  }
}

export class WsServer extends EventEmitter {
  constructor({ server, path = '/bridge', maxPayload = 8 * 1024 * 1024, heartbeatMs = 30000 } = {}) {
    super();
    this.server = server;
    this.path = path;
    this.maxPayload = maxPayload;
    this.connections = new Set();
    this._upgrade = (req, socket, head) => {
      let pathname;
      try {
        pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      } catch {
        socket.destroy();
        return;
      }
      if (pathname !== this.path || req.method !== 'GET') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const key = req.headers['sec-websocket-key'];
      const upgrade = String(req.headers.upgrade || '').toLowerCase();
      const version = req.headers['sec-websocket-version'];
      if (upgrade !== 'websocket' || typeof key !== 'string' || !/^[A-Za-z0-9+/=]{16,64}$/.test(key) || version !== '13') {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      const conn = new WsConnection(socket, Buffer.alloc(0), { maxPayload: this.maxPayload });
      conn._remoteAddress = socket.remoteAddress;
      this.connections.add(conn);
      conn.on('close', () => this.connections.delete(conn));
      this.emit('connection', conn, req);
      if (head && head.length) conn.feed(head);
    };
    server.on('upgrade', this._upgrade);
    this.heartbeat = null;
    this.heartbeatMs = heartbeatMs;
  }

  startHeartbeat() {
    if (this.heartbeat || !this.heartbeatMs) return;
    this.heartbeat = setInterval(() => {
      const now = Date.now();
      for (const conn of this.connections) {
        if (now - conn.lastActivity > this.heartbeatMs * 2) {
          conn.terminate();
          continue;
        }
        conn.ping();
      }
    }, this.heartbeatMs);
    if (typeof this.heartbeat.unref === 'function') this.heartbeat.unref();
  }

  close() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const conn of [...this.connections]) conn.terminate();
    this.connections.clear();
    if (this.server) this.server.off('upgrade', this._upgrade);
  }
}

export function parseHttpError(e) {
  if (e instanceof HttpError) return e;
  return new HttpError(500, 'internal_error', 'internal error');
}
