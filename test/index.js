/* global server */
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { describe, it, beforeEach, afterEach } from 'node:test'

import { makeConnection, makePlugin } from '@haraka/test-fixtures'
import sinon from 'sinon'

import { P0FClient } from '../index.js'

function fakeSocket() {
  const sock = new EventEmitter()
  sock.setTimeout = sinon.stub()
  sock.write = sinon.stub().returns(true)
  sock.destroy = sinon.stub()
  return sock
}

function stubNetConnection() {
  const socks = []
  sinon.stub(net, 'createConnection').callsFake(() => {
    socks.push(fakeSocket())
    return socks.at(-1)
  })
  return socks
}

// a valid 232-byte p0f v3 "OK" (0x10) response
function okResponse(osName = 'Linux', flavor = '3.x') {
  const b = Buffer.alloc(232)
  b.writeUInt32LE(0x50304602, 0) // response magic
  b.writeUInt32LE(0x10, 4) // status OK
  b.writeUInt32LE(42, 16) // total_conn
  b.write(osName, 40)
  b.write(flavor, 72)
  return b
}

function statusResponse(status, magic = 0x50304602) {
  const b = Buffer.alloc(232)
  b.writeUInt32LE(magic, 0)
  b.writeUInt32LE(status, 4)
  return b
}

// a receive_queue entry whose outcome is a promise
function pending(client, ip = '1.2.3.4') {
  return new Promise((resolve, reject) => client.receive_queue.push({ ip, resolve, reject }))
}

let plugin, connection, next

beforeEach(() => {
  plugin = makePlugin('p0f')
  connection = makeConnection({ withTxn: true })
  next = sinon.spy()
})

afterEach(() => sinon.restore())

describe('p0f', () => {
  it('loads', () => {
    assert.ok(plugin)
  })

  it('registers', () => {
    const load_p0f_ini_spy = sinon.spy(plugin, 'load_p0f_ini')
    assert.equal('function', typeof plugin.register)

    plugin.register()

    assert.ok(load_p0f_ini_spy.calledOnce)
  })

  it('registers hooks', () => {
    assert.deepEqual(plugin.hooks.init_master, ['start_p0f_client'])
    assert.deepEqual(plugin.hooks.init_child, ['start_p0f_client'])
    assert.deepEqual(plugin.hooks.lookup_rdns, ['query_p0f'])
    assert.deepEqual(plugin.hooks.data_post, ['add_p0f_header'])
  })
})

describe('query_p0f', () => {
  const client = (query) => {
    connection.server.notes = { p0f_client: { query } }
  }

  it('ignores private IPs', async () => {
    connection.remote = { is_private: true }

    await plugin.query_p0f(next, connection)

    sinon.assert.calledOnceWithExactly(next)
  })

  it('calls next if p0f client is missing', async () => {
    await plugin.query_p0f(next, connection)

    sinon.assert.calledOnceWithExactly(next)
  })

  it('stores error result when p0f query fails', async () => {
    client(sinon.stub().rejects(new Error('connection refused')))

    await plugin.query_p0f(next, connection)

    assert.deepEqual(connection.results.get('p0f').err, ['connection refused'])
    sinon.assert.calledOnceWithExactly(next)
  })

  it('stores error result when p0f returns no match', async () => {
    client(sinon.stub().resolves(null))

    await plugin.query_p0f(next, connection)

    assert.deepEqual(connection.results.get('p0f').err, ['no p0f results'])
    sinon.assert.calledOnceWithExactly(next)
  })

  it('records an error instead of throwing after the await', async () => {
    client(sinon.stub().resolves({ os_name: 'Linux' }))
    sinon.stub(connection, 'loginfo').throws(new Error('boom'))

    await plugin.query_p0f(next, connection)

    assert.deepEqual(connection.results.get('p0f').err, ['boom'])
    sinon.assert.calledOnceWithExactly(next)
  })

  it('stores p0f result on success', async () => {
    client(
      sinon.stub().resolves({
        os_name: 'Linux',
        os_flavor: '3.x',
        link_type: 'Ethernet',
        distance: 2,
        total_conn: 10,
        last_nat: 0,
      }),
    )

    await plugin.query_p0f(next, connection)

    assert.equal(connection.results.get('p0f').os_name, 'Linux')
    sinon.assert.calledOnceWithExactly(next)
  })
})

describe('add_p0f_header', () => {
  let logdebug_spy, remove_header_spy

  beforeEach(() => {
    connection.results.add({ name: 'p0f' }, { os_name: 'BeOS', os_flavor: 'forever' })

    logdebug_spy = sinon.spy(connection, 'logdebug')
    remove_header_spy = sinon.spy(connection.transaction, 'remove_header')
  })

  it('strips a client-sent header from a private IP', () => {
    plugin.cfg.main.add_header = 'X-p0f-Result'
    connection.remote.is_private = true
    connection.transaction.add_header('X-p0f-Result', 'os="forged"')

    plugin.add_p0f_header(next, connection)

    assert.equal(connection.transaction.header.get('X-p0f-Result'), '')
    sinon.assert.calledOnceWithExactly(next)
  })

  it('ignores private IPs', () => {
    connection.remote.is_private = true

    plugin.add_p0f_header(next, connection)

    sinon.assert.calledOnceWithExactly(next)
    sinon.assert.notCalled(logdebug_spy)
    sinon.assert.notCalled(remove_header_spy)
  })

  it('skips when the transaction is gone', () => {
    plugin.cfg.main.add_header = 'X-p0f-Result'
    connection.transaction = null

    plugin.add_p0f_header(next, connection)

    sinon.assert.calledOnceWithExactly(next)
  })

  it('skips adding a header', () => {
    plugin.add_p0f_header(next, connection)

    sinon.assert.calledOnceWithExactly(logdebug_spy, plugin, 'header disabled in ini')
    sinon.assert.calledOnceWithExactly(next)
  })

  it('adds a header when data exists', () => {
    plugin.cfg.main.add_header = 'X-p0f-Result'

    plugin.add_p0f_header(next, connection)

    sinon.assert.calledOnceWithExactly(remove_header_spy, 'X-p0f-Result')
    sinon.assert.calledOnceWithExactly(next)
    assert.equal(connection.transaction.header.get('X-p0f-Result'), `os="BeOS forever"`)
  })

  it('omits an empty flavor and an unknown distance', () => {
    plugin.cfg.main.add_header = 'X-p0f-Result'
    const conn = makeConnection({ withTxn: true })
    conn.results.add({ name: 'p0f' }, { os_name: 'Windows', os_flavor: '', distance: -1 })

    plugin.add_p0f_header(next, conn)

    assert.equal(conn.transaction.header.get('X-p0f-Result'), 'os="Windows"')
  })

  it('reports shared_ip=N when p0f never saw NAT', () => {
    plugin.cfg.main.add_header = 'X-p0f-Result'
    const conn = makeConnection({ withTxn: true })
    conn.results.add({ name: 'p0f' }, { os_name: 'Linux', os_flavor: '3.x', last_nat: 0 })

    plugin.add_p0f_header(next, conn)

    assert.equal(conn.transaction.header.get('X-p0f-Result'), 'os="Linux 3.x" shared_ip=N')
  })

  it('records error when result exists but has no os_name', () => {
    plugin.cfg.main.add_header = 'X-p0f-Result'

    // a fresh connection, so the beforeEach os_name doesn't bleed in
    const conn = makeConnection({ withTxn: true })
    conn.results.add({ name: 'p0f' }, { link_type: 'Ethernet' })

    plugin.add_p0f_header(next, conn)

    sinon.assert.calledOnceWithExactly(next)
    assert.ok(conn.results.has(plugin, 'err', 'no p0f note'))
    assert.equal(conn.transaction.header.get('X-p0f-Result').length, 0)
  })
})

describe('P0FClient.decode_response', () => {
  let client, sock

  beforeEach(() => {
    const socks = stubNetConnection()
    client = new P0FClient('/tmp/fake.sock')
    ;[sock] = socks
  })

  afterEach(() => client.shutdown())

  it('throws when receive_queue is empty', () => {
    assert.throws(() => client.decode_response(okResponse()), /unexpected data received/)
  })

  it('rejects on bad magic', async () => {
    const answer = pending(client)
    client.decode_response(statusResponse(0x10, 0xdeadbeef))
    await assert.rejects(answer, /bad response magic/)
  })

  it('reconnects after a bad magic, failing the queries behind it', async () => {
    sock.emit('connect')
    const answers = [client.query('1.1.1.1'), client.query('2.2.2.2')]
    sock.emit('data', Buffer.concat([statusResponse(0x10, 0xdeadbeef), okResponse()]))
    await assert.rejects(answers[0], /bad response magic/)
    await assert.rejects(answers[1], /bad response magic/)
    assert.ok(sock.destroy.called)
    assert.ok(client.restart_interval)
    assert.equal(client.recv_buffer.length, 0)
  })

  it('rejects on bad query status (0x00)', async () => {
    const answer = pending(client)
    client.decode_response(statusResponse(0x00))
    await assert.rejects(answer, /bad query/)
  })

  it('resolves null on no-match status (0x20)', async () => {
    const answer = pending(client)
    client.decode_response(statusResponse(0x20))
    assert.equal(await answer, null)
  })

  it('decodes OS name and flavor on OK status (0x10)', async () => {
    const answer = pending(client)
    client.decode_response(okResponse('Linux', '3.x'))
    const result = await answer
    assert.equal(result.os_name, 'Linux')
    assert.equal(result.os_flavor, '3.x')
    assert.equal(result.query, '1.2.3.4')
  })

  it('decodes a string that fills its whole field', async () => {
    const answer = pending(client)
    client.decode_response(okResponse('L'.repeat(32), 'x'))
    const result = await answer
    assert.equal(result.os_name, 'L'.repeat(32))
    assert.equal(result.os_flavor, 'x')
  })

  it('surfaces an unknown status code to the caller', async () => {
    const answer = pending(client)
    client.decode_response(statusResponse(0xff))
    await assert.rejects(answer, /unknown status/)
  })

  it('reassembles a response split across two TCP chunks', async () => {
    sock.emit('connect')
    const answer = pending(client)
    const frame = okResponse('Linux', '3.x')
    sock.emit('data', frame.subarray(0, 100))
    sock.emit('data', frame.subarray(100))
    assert.equal((await answer).os_name, 'Linux')
  })

  it('surfaces a bad frame to the queued caller via the data handler', async () => {
    sock.emit('connect')
    const answer = pending(client)
    sock.emit('data', Buffer.alloc(232, 0xff))
    await assert.rejects(answer, /bad response magic/)
  })

  it('drops an unexpected frame with no pending caller', () => {
    assert.equal(client.receive_queue.length, 0)
    assert.doesNotThrow(() => sock.emit('data', okResponse()))
  })
})

describe('P0FClient on a big-endian host', () => {
  let client, sock

  beforeEach(() => {
    const socks = stubNetConnection()
    client = new P0FClient('/tmp/fake.sock')
    ;[sock] = socks
    client.little_endian = false
    sock.emit('connect')
  })

  afterEach(() => client.shutdown())

  it('sends the query magic in host byte order', () => {
    client.query('1.2.3.4').catch(() => {})
    const buf = sock.write.firstCall.args[0]
    assert.equal(buf.readUInt32BE(0), 0x50304601)
    assert.deepEqual([...buf.subarray(4, 9)], [4, 1, 2, 3, 4])
  })

  it('reads the response in host byte order', async () => {
    const answer = client.query('1.2.3.4')
    const b = Buffer.alloc(232)
    b.writeUInt32BE(0x50304602, 0)
    b.writeUInt32BE(0x10, 4)
    b.writeUInt32BE(42, 16)
    b.writeInt16BE(-1, 36)
    b.write('Linux', 40)
    sock.emit('data', b)
    const res = await answer
    assert.deepEqual([res.os_name, res.total_conn, res.distance], ['Linux', 42, -1])
  })
})

describe('P0FClient.query', () => {
  let client, sock

  beforeEach(() => {
    const socks = stubNetConnection()
    client = new P0FClient('/tmp/fake.sock')
    ;[sock] = socks
    client.connected = true
    client.ready = true
  })

  it('rejects when the socket has an error', async () => {
    const socketErr = new Error('broken pipe')
    client.socket_has_error = socketErr

    await assert.rejects(client.query('1.2.3.4'), socketErr)
  })

  it('rejects an invalid IP', async () => {
    await assert.rejects(client.query('not-an-ip'))
  })

  it('queues the request when not yet connected', () => {
    client.connected = false
    client.ready = false

    client.query('1.2.3.4')

    assert.equal(client.send_queue.length, 1)
    assert.equal(client.send_queue[0].ip, '1.2.3.4')
    assert.equal(client.receive_queue.length, 0)
  })

  it('queues request to send_queue when socket not ready', () => {
    client.ready = false

    client.query('1.2.3.4')

    assert.equal(client.send_queue.length, 1)
    assert.equal(client.send_queue[0].ip, '1.2.3.4')
  })

  it('pushes to receive_queue and writes socket when ready', () => {
    client.query('1.2.3.4')

    assert.equal(client.receive_queue.length, 1)
    assert.equal(client.receive_queue[0].ip, '1.2.3.4')
    assert.ok(sock.write.calledOnce)
  })

  it('encodes an IPv6 query', () => {
    client.query('2001:db8::1')

    const buf = sock.write.firstCall.args[0]
    assert.equal(buf.readUInt8(4), 0x6)
    assert.equal(buf.subarray(5).toString('hex'), '20010db8000000000000000000000001')
  })
})

describe('P0FClient lifecycle', () => {
  let socks, sock, client

  beforeEach(() => {
    socks = stubNetConnection()
    client = new P0FClient('/tmp/fake.sock')
    ;[sock] = socks
  })

  afterEach(() => client.shutdown())

  it("'connect' marks ready and drains the send queue", () => {
    client.query('8.8.8.8')
    assert.equal(client.send_queue.length, 1)

    sock.emit('connect')

    assert.equal(client.connected, true)
    assert.equal(client.ready, true)
    assert.equal(client.send_queue.length, 0)
    assert.equal(client.receive_queue.length, 1)
  })

  it("'data' decodes a response and resolves the query", async () => {
    sock.emit('connect')
    const answer = client.query('8.8.8.8')
    sock.emit('data', okResponse('Linux'))
    const res = await answer
    assert.equal(res.os_name, 'Linux')
    assert.equal(res.total_conn, 42)
  })

  it("'data' splits multiple 232-byte records", async () => {
    sock.emit('connect')
    const answers = [client.query('1.1.1.1'), client.query('2.2.2.2')]
    sock.emit('data', Buffer.concat([okResponse('A'), okResponse('B')]))
    const [a, b] = await Promise.all(answers)
    assert.equal(a.os_name, 'A')
    assert.equal(b.os_name, 'B')
  })

  it("'drain' re-readies and processes the queue", () => {
    sock.emit('connect')
    client.ready = false
    sock.emit('drain')
    assert.equal(client.ready, true)
  })

  it("'error' fails queued requests and schedules a reconnect", async () => {
    sock.emit('connect')
    const answer = client.query('9.9.9.9')
    sock.emit('error', new Error('ECONNRESET'))
    assert.equal(client.connected, false)
    await assert.rejects(answer, /socket: \/tmp\/fake\.sock/)
    assert.ok(client.restart_interval)
  })

  it("'error' clears partial recv_buffer", () => {
    sock.emit('connect')
    client.recv_buffer = Buffer.from([1, 2, 3])
    sock.emit('error', new Error('ECONNRESET'))
    assert.equal(client.recv_buffer.length, 0)
  })

  it("a clean 'close' fails pending queries and schedules a reconnect", async () => {
    sock.emit('connect')
    const answer = client.query('9.9.9.9')
    sock.emit('close')
    await assert.rejects(answer, /socket closed/)
    assert.ok(client.restart_interval)
  })

  it('queues queries while reconnecting after an error', () => {
    sock.emit('connect')
    sock.emit('error', new Error('ECONNRESET'))
    assert.ok(client.socket_has_error)

    client.connect()
    assert.equal(client.socket_has_error, false)

    client.query('8.8.8.8')
    assert.equal(client.send_queue.length, 1)
    assert.equal(client.receive_queue.length, 0)
  })

  it('destroys a pending attempt and ignores its events on reconnect', () => {
    client.connect()
    const [stale, current] = socks
    assert.ok(stale.destroy.called)

    stale.emit('error', new Error('ETIMEDOUT'))
    stale.emit('connect')
    assert.equal(client.socket_has_error, false)
    assert.equal(client.connected, false)

    current.emit('connect')
    assert.equal(client.connected, true)
  })

  it('reschedules reconnect after a successful reconnect', () => {
    sock.emit('connect')
    sock.emit('error', new Error('ECONNRESET'))
    assert.ok(client.restart_interval)

    client.connect()
    socks.at(-1).emit('connect')
    assert.equal(client.restart_interval, false)

    socks.at(-1).emit('error', new Error('ECONNRESET again'))
    assert.ok(client.restart_interval)
  })

  it("'timeout' destroys a socket that never connected", () => {
    sock.emit('timeout')
    assert.ok(sock.destroy.calledOnce)
  })

  it("'connect' turns off the socket's idle timeout", () => {
    sock.emit('connect')
    assert.deepEqual(sock.setTimeout.lastCall.args, [0])
  })

  describe('a stalled p0f', () => {
    let clock

    beforeEach(() => {
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      sock.emit('connect')
    })

    afterEach(() => clock.restore())

    it('fails the queries within 5s, though new ones keep arriving', async () => {
      const first = client.query('8.8.8.8')
      for (let i = 0; i < 4; i++) {
        clock.tick(1000)
        client.query('8.8.4.4').catch(() => {})
      }
      clock.tick(1000)
      await assert.rejects(first, /no response in 5s/)
      assert.ok(sock.destroy.calledOnce)
      assert.equal(client.receive_queue.length, 0)
    })

    it('restarts the wait with each reply', async () => {
      const first = client.query('8.8.8.8')
      const second = client.query('8.8.4.4')
      clock.tick(4000)
      sock.emit('data', okResponse('Linux'))
      assert.equal((await first).os_name, 'Linux')
      clock.tick(4000)
      sock.emit('data', okResponse('Windows'))
      assert.equal((await second).os_name, 'Windows')
      assert.ok(sock.destroy.notCalled)
    })

    it('leaves an idle connection open', async () => {
      const answer = client.query('8.8.8.8')
      sock.emit('data', okResponse('Linux'))
      await answer
      clock.tick(60 * 1000)
      assert.ok(sock.destroy.notCalled)
      assert.equal(client.connected, true)
    })
  })

  it('process_send_queue fails queued items when socket has error', async () => {
    client.socket_has_error = new Error('dead')
    const answer = new Promise((resolve, reject) =>
      client.send_queue.push({ ip: '5.5.5.5', resolve, reject, buf: Buffer.alloc(21) }),
    )
    client.process_send_queue()
    await assert.rejects(answer, /dead/)
  })
})

describe('start_p0f_client', () => {
  it('creates a P0FClient when socket_path is configured', () => {
    stubNetConnection()
    plugin.cfg.main.socket_path = '/tmp/p0f.sock'
    const server = { notes: {}, logerror: sinon.stub() }
    const nextSpy = sinon.spy()
    plugin.start_p0f_client(nextSpy, server)
    assert.ok(server.notes.p0f_client instanceof P0FClient)
    assert.ok(nextSpy.calledOnce)
    server.notes.p0f_client.shutdown()
  })

  it('replaces a client a reload started before init', () => {
    stubNetConnection()
    plugin.cfg.main.socket_path = '/tmp/p0f.sock'
    const early = new P0FClient('/tmp/p0f.sock')
    const server = { notes: { p0f_client: early }, logerror: sinon.stub() }
    plugin.start_p0f_client(sinon.spy(), server)
    assert.equal(early.shut_down, true)
    assert.notEqual(server.notes.p0f_client, early)
    server.notes.p0f_client.shutdown()
  })

  it('skips the cluster primary, which never handles connections', () => {
    stubNetConnection()
    plugin.cfg.main.socket_path = '/tmp/p0f.sock'
    const server = { notes: {}, logerror: sinon.stub(), cluster: { isPrimary: true } }
    const nextSpy = sinon.spy()
    plugin.start_p0f_client(nextSpy, server)
    assert.equal(server.notes.p0f_client, undefined)
    assert.ok(nextSpy.calledOnce)
  })

  it('creates a P0FClient in a cluster worker', () => {
    stubNetConnection()
    plugin.cfg.main.socket_path = '/tmp/p0f.sock'
    const server = { notes: {}, logerror: sinon.stub(), cluster: { isPrimary: false } }
    const nextSpy = sinon.spy()
    plugin.start_p0f_client(nextSpy, server)
    assert.ok(server.notes.p0f_client instanceof P0FClient)
    assert.ok(nextSpy.calledOnce)
    server.notes.p0f_client.shutdown()
  })

  it('logs and continues without socket_path', () => {
    plugin.cfg.main.socket_path = undefined
    const server = { notes: {}, logerror: sinon.stub() }
    const nextSpy = sinon.spy()
    plugin.start_p0f_client(nextSpy, server)
    assert.ok(server.logerror.calledOnce)
    assert.ok(nextSpy.calledOnce)
  })
})

describe('restart_p0f_client', () => {
  afterEach(() => {
    server.notes.p0f_client?.shutdown()
    delete server.notes.p0f_client
  })

  it('reconnects to a changed socket_path', () => {
    stubNetConnection()
    const old = new P0FClient('/tmp/old.sock')
    server.notes.p0f_client = old
    plugin.cfg.main.socket_path = '/tmp/new.sock'

    plugin.restart_p0f_client('/tmp/old.sock')

    assert.equal(old.shut_down, true)
    assert.equal(server.notes.p0f_client.path, '/tmp/new.sock')
  })

  it('starts a client when socket_path is set by a reload', () => {
    stubNetConnection()
    plugin.cfg.main.socket_path = '/tmp/new.sock'

    plugin.restart_p0f_client(undefined)

    assert.equal(server.notes.p0f_client.path, '/tmp/new.sock')
  })

  it('starts no client in the cluster primary', () => {
    stubNetConnection()
    server.cluster = { isPrimary: true }
    plugin.cfg.main.socket_path = '/tmp/new.sock'
    try {
      plugin.restart_p0f_client(undefined)
    } finally {
      delete server.cluster
    }
    assert.equal(server.notes.p0f_client, undefined)
  })

  it('keeps the client when socket_path is unchanged', () => {
    stubNetConnection()
    const client = new P0FClient('/tmp/same.sock')
    server.notes.p0f_client = client
    plugin.cfg.main.socket_path = '/tmp/same.sock'

    plugin.restart_p0f_client('/tmp/same.sock')

    assert.equal(server.notes.p0f_client, client)
    assert.equal(client.shut_down, false)
  })
})

describe('shutdown', { skip: process.platform === 'win32' && 'needs a Unix socket' }, () => {
  let p0fd, socket_path
  const clients = []

  beforeEach(async () => {
    socket_path = path.join(os.tmpdir(), `p0f-test-${process.pid}.sock`)
    p0fd = net.createServer()
    await new Promise((resolve) => p0fd.listen(socket_path, resolve))
  })

  afterEach(async () => {
    // a client left connected would keep p0fd.close() waiting forever
    for (const client of clients.splice(0)) {
      clearInterval(client.restart_interval)
      client.sock.destroy()
    }
    await new Promise((resolve) => p0fd.close(resolve))
  })

  async function connectedClient() {
    const accepted = once(p0fd, 'connection')
    const client = new P0FClient(socket_path)
    clients.push(client)
    const [peer] = await accepted
    peer.resume()
    return { client, peer }
  }

  it('fails pending queries and closes the client for good', { timeout: 2000 }, async () => {
    const { client, peer } = await connectedClient()
    const answer = client.query('8.8.8.8')
    const closed = once(peer, 'close')

    client.shutdown()

    await assert.rejects(answer, /shut down/)
    await closed
    assert.equal(client.restart_interval, false)
  })

  it('fails pending queries when p0f closes the socket', { timeout: 2000 }, async () => {
    const { client, peer } = await connectedClient()
    const answer = client.query('8.8.8.8')
    await once(peer, 'data')

    peer.end()

    await assert.rejects(answer, /socket closed|EPIPE|ended/)
    client.shutdown()
  })

  it('shuts down the server p0f client', { timeout: 2000 }, async () => {
    const { client, peer } = await connectedClient()
    const closed = once(peer, 'close')
    server.notes.p0f_client = client

    plugin.shutdown()

    await closed
    assert.equal(client.restart_interval, false)
    delete server.notes.p0f_client
  })
})
