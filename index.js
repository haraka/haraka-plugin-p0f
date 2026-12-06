/* global server */
// p0f v3 client - http://lcamtuf.coredump.cx/p0f3/

import net from 'node:net'

import ipaddr from 'ipaddr.js'

const RESPONSE_LEN = 232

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

function encode_query(ip) {
  const addr = ipaddr.parse(ip)
  const buf = Buffer.alloc(21)
  buf.writeUInt32LE(0x50304601, 0) // query magic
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
    this.shut_down = false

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
      sock.setTimeout(30 * 1000)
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

    // A stalled socket emits 'timeout' but stays open; fail it so queued
    // queries don't hang the calling hook. An idle connection is healthy.
    sock.on('timeout', () => {
      if (sock !== this.sock) return
      if (this.connected && this.receive_queue.length === 0) return
      sock.destroy(new Error('socket timeout'))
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

    // Response magic dword (0x50304602), native endian. A bad one means the
    // 232-byte framing is out of step, and only a new connection realigns it.
    if (data.readUInt32LE(0) !== 0x50304602) {
      return this.desync(item, new Error('bad response magic!'))
    }

    // Status dword: 0x00 for 'bad query', 0x10 for 'OK', and 0x20 for 'no match'
    const st = data.readUInt32LE(4)
    switch (st) {
      case 0x00:
        return item.reject(new Error('bad query'))
      case 0x10:
        return item.resolve({
          query: item.ip,
          first_seen: data.readUInt32LE(8),
          last_seen: data.readUInt32LE(12),
          total_conn: data.readUInt32LE(16),
          uptime_min: data.readUInt32LE(20),
          up_mod_days: data.readUInt32LE(24),
          last_nat: data.readUInt32LE(28),
          last_chg: data.readUInt32LE(32),
          distance: data.readInt16LE(36),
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

      const item = { ip, resolve, reject, buf: encode_query(ip) }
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
    if (!this.sock.write(item.buf)) this.ready = false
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
  const client = server.notes.p0f_client
  const socket_path = this.cfg.main.socket_path
  if (!client || socket_path === old_path) return

  client.shutdown()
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
