/* global server */
// p0f v3 client - http://lcamtuf.coredump.cx/p0f3/

import net from 'node:net'
import os from 'node:os'

import ipaddr from 'ipaddr.js'

const QUERY_MAGIC = 0x50304601
const RESPONSE_LEN = 232
// p0f answers from memory, so a slower reply means it is stuck; stay well
// inside Haraka's plugin timeout (30s by default) so the hook answers itself
const RESPONSE_TIMEOUT = 5 * 1000

/**
 * @typedef {object} P0FResult
 * @property {string} query
 * @property {number} first_seen
 * @property {number} last_seen
 * @property {number} total_conn
 * @property {number} uptime_min
 * @property {number} up_mod_days
 * @property {number} last_nat
 * @property {number} last_chg
 * @property {number} distance
 * @property {number} bad_sw
 * @property {number} os_match_q
 * @property {string} os_name
 * @property {string} os_flavor
 * @property {string} http_name
 * @property {string} http_flavor
 * @property {string} link_type
 * @property {string} language
 */

function decode_string(data, start, end) {
  const nul = data.indexOf(0, start)
  return data.toString('latin1', start, nul === -1 || nul > end ? end : nul)
}

// p0f v3 dwords are in the host's native byte order
function encode_query(ip, little_endian) {
  const addr = ipaddr.parse(ip)
  const buf = Buffer.alloc(21)
  if (little_endian) buf.writeUInt32LE(QUERY_MAGIC, 0)
  else buf.writeUInt32BE(QUERY_MAGIC, 0)
  buf.writeUInt8(addr.kind() === 'ipv6' ? 0x6 : 0x4, 4)
  Buffer.from(addr.toByteArray()).copy(buf, 5)
  return buf
}

/** Queries a p0f v3 daemon over its UNIX socket, reconnecting after errors. */
export class P0FClient {
  /** @param {string} path the p0f socket */
  constructor(path) {
    this.path = path
    /** @type {net.Socket | null} */
    this.sock = null
    this.send_queue = []
    this.receive_queue = []
    this.recv_buffer = Buffer.alloc(0)
    this.connected = false
    this.ready = false
    /** @type {Error | false} */
    this.socket_has_error = false
    /** @type {NodeJS.Timeout | false} */
    this.restart_interval = false
    /** @type {NodeJS.Timeout | false} */
    this.response_timer = false
    this.shut_down = false
    this.little_endian = os.endianness() === 'LE'

    this.connect()
  }

  connect() {
    // a reconnect attempt can still be pending when the next one starts
    this.sock?.destroy()

    // each (re)connect attempt starts clean so queries arriving while we
    // reconnect get queued and drained, rather than failing fast.
    this.socket_has_error = false
    this.connected = false
    this.ready = false
    const sock = net.createConnection(this.path)
    this.sock = sock
    sock.setTimeout(5 * 1000)

    sock.on('connect', () => {
      if (sock !== this.sock) return
      // from here on, the response timer watches for a stalled p0f
      sock.setTimeout(0)
      this.connected = true
      this.ready = true
      if (this.restart_interval) {
        clearInterval(this.restart_interval)
        this.restart_interval = false
      }
      this.process_send_queue()
    })

    sock.on('data', (data) => {
      if (sock !== this.sock) return
      this.recv_buffer = Buffer.concat([this.recv_buffer, data])
      while (this.recv_buffer.length >= RESPONSE_LEN) {
        const frame = this.recv_buffer.subarray(0, RESPONSE_LEN)
        this.recv_buffer = this.recv_buffer.subarray(RESPONSE_LEN)
        try {
          this.decode_response(frame)
        } catch {
          // unexpected data received: no query is waiting for it
        }
      }
      // subarray() keeps a view of the full backing allocation; copy the
      // unparsed remainder into a fresh buffer so a large chunk isn't held.
      this.recv_buffer = Buffer.from(this.recv_buffer)
    })

    sock.on('drain', () => {
      if (sock !== this.sock) return
      this.ready = true
      this.process_send_queue()
    })

    sock.on('timeout', () => {
      if (sock !== this.sock) return
      sock.destroy(new Error('connect timeout'))
    })

    sock.on('error', (err) => {
      if (sock !== this.sock) return
      err.message = `${err.message} (socket: ${this.path})`
      this.fail(err)
    })

    // p0f closing the socket cleanly emits 'close' without 'error'
    sock.on('close', () => {
      if (sock !== this.sock || this.socket_has_error) return
      this.fail(new Error(`socket closed (socket: ${this.path})`))
    })
  }

  /** @param {Error} err */
  fail(err) {
    this.stop_response_timer()
    this.connected = false
    this.ready = false
    this.socket_has_error = err
    // drop partial bytes so they can't corrupt the next connection's frame
    this.recv_buffer = Buffer.alloc(0)
    this.sock?.destroy()

    if (!this.restart_interval && !this.shut_down) {
      this.restart_interval = setInterval(() => {
        this.connect()
      }, 5 * 1000)
    }
    while (this.receive_queue.length) {
      this.receive_queue.shift().reject(err)
    }
    this.process_send_queue()
  }

  shutdown() {
    this.shut_down = true
    this.stop_response_timer()
    clearInterval(this.restart_interval || undefined)
    this.restart_interval = false
    // with an error, so that the error handler fails the queued queries
    this.sock?.destroy(new Error('p0f client shut down'))
  }

  /**
   * Settles the oldest waiting query with a response frame.
   * @param {Buffer} data
   * @returns {void}
   */
  decode_response(data) {
    if (this.receive_queue.length <= 0) {
      throw new Error('unexpected data received')
    }
    const item = this.receive_queue.shift()
    if (this.receive_queue.length) this.response_timer?.refresh()
    else this.stop_response_timer()

    const u32 = (offset) => (this.little_endian ? data.readUInt32LE(offset) : data.readUInt32BE(offset))

    // Response magic dword (0x50304602), native endian. A bad one means the
    // 232-byte framing is out of step, and only a new connection realigns it.
    if (u32(0) !== 0x50304602) {
      return this.desync(item, new Error('bad response magic!'))
    }

    // Status dword: 0x00 for 'bad query', 0x10 for 'OK', and 0x20 for 'no match'
    const st = u32(4)
    switch (st) {
      case 0x00:
        return item.reject(new Error('bad query'))
      case 0x10:
        return item.resolve({
          query: item.ip,
          first_seen: u32(8),
          last_seen: u32(12),
          total_conn: u32(16),
          uptime_min: u32(20),
          up_mod_days: u32(24),
          last_nat: u32(28),
          last_chg: u32(32),
          distance: this.little_endian ? data.readInt16LE(36) : data.readInt16BE(36),
          bad_sw: data.readUInt8(38),
          os_match_q: data.readUInt8(39),
          os_name: decode_string(data, 40, 72),
          os_flavor: decode_string(data, 72, 104),
          http_name: decode_string(data, 104, 136),
          http_flavor: decode_string(data, 136, 168),
          link_type: decode_string(data, 168, 200),
          language: decode_string(data, 200, 232),
        })
      case 0x20:
        return item.resolve(null)
      default:
        return this.desync(item, new Error(`unknown status: ${st}`))
    }
  }

  desync(item, err) {
    item.reject(err)
    this.fail(err)
  }

  /**
   * @param {string} ip
   * @returns {Promise<P0FResult | null>} null when p0f has no match for ip
   */
  query(ip) {
    return new Promise((resolve, reject) => {
      if (this.socket_has_error) return reject(this.socket_has_error)

      const item = { ip, resolve, reject, buf: encode_query(ip, this.little_endian) }
      if (!this.connected || !this.ready) {
        this.send_queue.push(item)
        return
      }
      this.write(item)
    })
  }

  process_send_queue() {
    while (this.send_queue.length) {
      if (this.socket_has_error) {
        this.send_queue.shift().reject(this.socket_has_error)
        continue
      }
      if (!this.ready) break
      this.write(this.send_queue.shift())
    }
  }

  write(item) {
    this.receive_queue.push(item)
    if (!this.response_timer) {
      this.response_timer = setTimeout(() => {
        this.fail(new Error(`no response in ${RESPONSE_TIMEOUT / 1000}s (socket: ${this.path})`))
      }, RESPONSE_TIMEOUT).unref()
    }
    if (!this.sock.write(item.buf)) this.ready = false
  }

  stop_response_timer() {
    clearTimeout(this.response_timer || undefined)
    this.response_timer = false
  }
}

export function register() {
  this.load_p0f_ini()

  this.register_hook('init_master', 'start_p0f_client')
  this.register_hook('init_child', 'start_p0f_client')

  this.register_hook('lookup_rdns', 'query_p0f')
  this.register_hook('data_post', 'add_p0f_header')
}

export function load_p0f_ini() {
  this.cfg = this.config.get('p0f.ini', () => {
    const old_path = this.cfg.main.socket_path
    this.load_p0f_ini()
    this.restart_p0f_client(old_path)
  })
}

/** @param {string | undefined} old_path the socket_path before a reload */
export function restart_p0f_client(old_path) {
  const socket_path = this.cfg.main.socket_path
  if (socket_path === old_path) return
  // as in start_p0f_client: the cluster primary never handles connections
  if (server.cluster?.isPrimary) return

  server.notes.p0f_client?.shutdown()
  delete server.notes.p0f_client
  if (socket_path) server.notes.p0f_client = new P0FClient(socket_path)
}

export function start_p0f_client(next, server) {
  // init_master runs in single-process mode, where the master handles connections
  if (server.cluster?.isPrimary) return next()

  if (!this.cfg.main.socket_path) {
    server.logerror('main.socket_path not defined in p0f.ini!')
    return next()
  }
  // a config reload before init may already have started one
  server.notes.p0f_client?.shutdown()
  server.notes.p0f_client = new P0FClient(this.cfg.main.socket_path)
  next()
}

export function shutdown() {
  server.notes.p0f_client?.shutdown()
}

export async function query_p0f(next, connection) {
  if (connection.remote.is_private) return next()

  const client = connection.server?.notes?.p0f_client
  if (!client) {
    connection.logerror(this, 'missing p0f client')
    return next()
  }

  // Haraka catches a throw from a hook only while the hook runs synchronously
  try {
    const result = await client.query(connection.remote.ip)
    if (result) {
      connection.loginfo(this, format_results(result))
      connection.results.add(this, result)
    } else {
      connection.results.add(this, { err: 'no p0f results' })
    }
  } catch (err) {
    connection.results.add(this, { err: err.message })
  }
  next()
}

function format_results(r) {
  const data = []
  if (r.os_name) data.push(`os="${[r.os_name, r.os_flavor].filter(Boolean).join(' ')}"`)
  if (r.link_type) data.push(`link_type="${r.link_type}"`)
  // p0f reports an unknown distance as -1
  if (r.distance > 0) data.push(`distance=${r.distance}`)
  if (r.total_conn) data.push(`total_conn=${r.total_conn}`)
  if (r.last_nat !== undefined) data.push(`shared_ip=${r.last_nat ? 'Y' : 'N'}`)
  return data.join(' ')
}

export function add_p0f_header(next, connection) {
  if (!connection.transaction) return next()

  // strip a copy the client sent, even when we won't add our own
  const header_name = this.cfg.main.add_header
  if (header_name) connection.transaction.remove_header(header_name)

  if (connection.remote.is_private) return next()

  if (!header_name) {
    connection.logdebug(this, 'header disabled in ini')
    return next()
  }

  const result = connection.results.get('p0f')
  if (!result?.os_name) {
    connection.results.add(this, { err: 'no p0f note' })
    return next()
  }

  connection.logdebug(this, 'adding header')
  connection.transaction.add_header(header_name, format_results(result))

  next()
}
