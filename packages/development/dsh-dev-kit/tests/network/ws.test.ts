import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer, request as httpRequest, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { acceptWebSocket, connectWebSocket, MiniWebSocket, writeHttpError } from '../../src/network/ws.js'

function waitFor<T extends unknown[]>(emitter: EventEmitter, event: string, timeoutMs = 1_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${event}`)), timeoutMs)
    emitter.once(event, (...args: unknown[]) => {
      clearTimeout(timer)
      resolve(args as T)
    })
  })
}

function listening(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('no address')
      resolve(address.port)
    })
  })
}

const servers: Server[] = []
const sockets: Duplex[] = []

function track<T extends Duplex>(socket: T): T {
  sockets.push(socket)
  return socket
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy()
  for (const server of servers.splice(0)) {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

async function wsServer(
  onConnection: (ws: MiniWebSocket) => void,
  options: { maxMessageBytes?: number } = {},
): Promise<{ server: Server; port: number; connections: MiniWebSocket[] }> {
  const connections: MiniWebSocket[] = []
  const server = createServer((_request, response: ServerResponse) => {
    response.writeHead(404)
    response.end()
  })
  server.on('upgrade', (request, socket, head) => {
    track(socket as Duplex)
    const ws = acceptWebSocket(request, socket as Duplex, head, options)
    if (ws !== undefined) {
      connections.push(ws)
      onConnection(ws)
    }
  })
  const port = await listening(server)
  servers.push(server)
  return { server, port, connections }
}

async function nextConnection(connections: MiniWebSocket[]): Promise<MiniWebSocket> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const connection = connections[connections.length - 1]
    if (connection !== undefined) return connection
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('websocket connection was not accepted')
}

function maskedFrame(opcode: number, payload: Buffer, fin = true, reserved = 0): Buffer {
  const mask = Buffer.from([1, 2, 3, 4])
  const header = Buffer.from([(fin ? 0x80 : 0) | reserved | opcode, 0x80 | payload.length])
  const body = Buffer.from(payload)
  for (let index = 0; index < body.length; index += 1) body[index] = body[index]! ^ mask[index % 4]!
  return Buffer.concat([header, mask, body])
}

function rawUpgrade(
  port: number,
  headers: Record<string, string> = {},
): Promise<{ socket: Duplex; statusCode: number }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/ws',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': Buffer.alloc(16, 7).toString('base64'),
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    })
    request.once('upgrade', (response, socket) => {
      track(socket)
      resolve({ socket, statusCode: response.statusCode ?? 0 })
    })
    request.once('response', (response) => {
      response.resume()
      track(response.socket as Duplex)
      resolve({ socket: response.socket as Duplex, statusCode: response.statusCode ?? 0 })
    })
    request.once('error', reject)
    request.end()
  })
}

describe('minimal RFC6455 WebSocket', () => {
  it('validates upgrade requests and client handshakes', async () => {
    const { port } = await wsServer((ws) => {
      ws.on('error', () => {})
    })

    const badVersion = await rawUpgrade(port, { 'Sec-WebSocket-Version': '12' })
    expect(badVersion.statusCode).toBe(400)

    const badKey = await rawUpgrade(port, { 'Sec-WebSocket-Key': 'short' })
    expect(badKey.statusCode).toBe(400)

    const ws = await connectWebSocket(`ws://127.0.0.1:${port}/ws`)
    sockets.push(ws as unknown as Duplex)
    expect(ws.open).toBe(true)
    ws.close(1000, 'done')
    await waitFor(ws, 'close')
    await expect(connectWebSocket('ftp://127.0.0.1/ws')).rejects.toThrow('invalid-websocket-url')
    await expect(connectWebSocket(`ws://127.0.0.1:${port}/ws`, { timeoutMs: 100 })).resolves.toBeInstanceOf(
      MiniWebSocket,
    )
  })

  it('delivers a frame coalesced with the 101 response after the listener attaches', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(404)
      response.end()
    })
    server.on('upgrade', (request, socket) => {
      track(socket as Duplex)
      const key = String(request.headers['sec-websocket-key'])
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      const payload = Buffer.from('early-gateway-challenge')
      const frame = Buffer.concat([Buffer.from([0x81, payload.length]), payload])
      socket.write(
        Buffer.concat([
          Buffer.from(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
          ),
          frame,
        ]),
      )
    })
    const port = await listening(server)
    servers.push(server)
    const ws = await connectWebSocket(`ws://127.0.0.1:${port}/ws`)
    sockets.push(ws as unknown as Duplex)
    const [message] = await waitFor<[string]>(ws, 'message')
    expect(message).toBe('early-gateway-challenge')
  })

  it('rejects a 101 response with the wrong Sec-WebSocket-Accept header', async () => {
    const raw = createServer((_request, response) => {
      response.writeHead(400)
      response.end()
    })
    raw.on('upgrade', (request, socket) => {
      track(socket as Duplex)
      void request
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Accept: bogus',
          '',
          '',
        ].join('\r\n'),
      )
    })
    const port = await listening(raw)
    servers.push(raw)
    await expect(connectWebSocket(`ws://127.0.0.1:${port}/ws`, { timeoutMs: 500 })).rejects.toThrow(
      'websocket-upgrade-rejected',
    )
  })

  it('exchanges text and binary frames with client masking enforced', async () => {
    const received: Array<string | Buffer> = []
    await wsServer((ws) => {
      ws.on('error', () => {})
      ws.on('message', (data) => {
        received.push(data)
        if (typeof data === 'string') ws.sendText(`echo:${data}`)
        else ws.sendBinary(Buffer.concat([Buffer.from('bin:'), data]))
      })
    })
    const { port } = await nextServerInfo()
    const client = await connectWebSocket(`ws://127.0.0.1:${port}/ws`)
    sockets.push(client as unknown as Duplex)
    const reply = waitFor<[string]>(client, 'message')
    expect(client.sendText('hello')).toBe(true)
    expect((await reply)[0]).toBe('echo:hello')

    const binaryReply = waitFor<[Buffer]>(client, 'message')
    expect(client.sendBinary(Buffer.from([1, 2, 3]))).toBe(true)
    const [binary] = await binaryReply
    expect(Buffer.isBuffer(binary)).toBe(true)
    expect(binary.equals(Buffer.from('bin:\u0001\u0002\u0003'))).toBe(true)
    expect(received[0]).toBe('hello')
    client.close(1000, 'done')
    await waitFor(client, 'close')
  })

  it('rejects unmasked client frames and answers ping with pong', async () => {
    let connections: MiniWebSocket[] = []
    const created = await wsServer((ws) => {
      ws.on('error', () => {})
    })
    connections = created.connections
    const { socket } = await rawUpgrade(created.port)
    const serverWs = await nextConnection(connections)
    const closed = waitFor<[number, string]>(serverWs, 'close')
    const closeFrame = new Promise<Buffer>((resolve) => {
      let received = Buffer.alloc(0)
      socket.on('data', (chunk: Buffer) => {
        received = Buffer.concat([received, chunk])
        if (received.length >= 4) resolve(received)
      })
    })
    socket.write(Buffer.from([0x81, 0x02, 0x68, 0x69]))
    expect((await closed)[0]).toBe(1002)
    const frame = await closeFrame
    expect(frame[0]).toBe(0x88)
    expect(frame.readUInt16BE(2)).toBe(1002)
    socket.destroy()

    const second = await rawUpgrade(created.port)
    const secondWs = await new Promise<MiniWebSocket>((resolve) => {
      const timer = setInterval(() => {
        if (connections.length >= 2) {
          clearInterval(timer)
          resolve(connections[1]!)
        }
      }, 5)
    })
    const ping = waitFor<[Buffer]>(secondWs, 'ping')
    second.socket.write(maskedFrame(0x9, Buffer.from('hi')))
    expect((await ping)[0].toString()).toBe('hi')
    const client = await connectWebSocket(`ws://127.0.0.1:${created.port}/ws`)
    sockets.push(client as unknown as Duplex)
    const clientWs = await new Promise<MiniWebSocket>((resolve) => {
      const timer = setInterval(() => {
        if (connections.length >= 3) {
          clearInterval(timer)
          resolve(connections[2]!)
        }
      }, 5)
    })
    const clientPing = waitFor<[Buffer]>(client, 'ping')
    const serverPong = waitFor<[Buffer]>(clientWs, 'pong')
    expect(clientWs.ping(Buffer.from('yo'))).toBe(true)
    expect((await clientPing)[0].toString()).toBe('yo')
    expect((await serverPong)[0].toString()).toBe('yo')
  })

  it('reassembles fragmented messages and allows interleaved control frames', async () => {
    const created = await wsServer((ws) => {
      ws.on('error', () => {})
    })
    const { socket } = await rawUpgrade(created.port)
    const serverWs = await nextConnection(created.connections)
    const message = waitFor<[string]>(serverWs, 'message')
    const ping = waitFor<[Buffer]>(serverWs, 'ping')
    socket.write(maskedFrame(0x1, Buffer.from('hel'), false))
    socket.write(maskedFrame(0x9, Buffer.from('p')))
    socket.write(maskedFrame(0x0, Buffer.from('lo'), true))
    expect((await message)[0]).toBe('hello')
    expect((await ping)[0].toString()).toBe('p')
  })

  it('closes with 1002 on invalid control frames, reserved bits and bad continuations', async () => {
    const cases: Array<(socket: Duplex) => void> = [
      (socket) => socket.write(maskedFrame(0x9, Buffer.from('x'), false)),
      (socket) => socket.write(maskedFrame(0x1, Buffer.from('x'), true, 0x40)),
      (socket) => socket.write(maskedFrame(0x0, Buffer.from('x'))),
    ]
    for (const send of cases) {
      const created = await wsServer((ws) => {
        ws.on('error', () => {})
      })
      const { socket } = await rawUpgrade(created.port)
      const serverWs = await nextConnection(created.connections)
      const closed = waitFor<[number, string]>(serverWs, 'close')
      send(socket)
      expect((await closed)[0]).toBe(1002)
    }
  })

  it('enforces the maximum message size and invalid UTF-8', async () => {
    const created = await wsServer(
      (ws) => {
        ws.on('error', () => {})
      },
      { maxMessageBytes: 16 },
    )
    const first = await rawUpgrade(created.port)
    const firstWs = await nextConnection(created.connections)
    const closed = waitFor<[number, string]>(firstWs, 'close')
    first.socket.write(maskedFrame(0x1, Buffer.alloc(20, 0x61)))
    expect((await closed)[0]).toBe(1009)

    const second = await rawUpgrade(created.port)
    const secondWs = await new Promise<MiniWebSocket>((resolve) => {
      const timer = setInterval(() => {
        if (created.connections.length >= 2) {
          clearInterval(timer)
          resolve(created.connections[1]!)
        }
      }, 5)
    })
    const utf8Closed = waitFor<[number, string]>(secondWs, 'close')
    second.socket.write(maskedFrame(0x1, Buffer.from([0xff, 0xfe])))
    expect((await utf8Closed)[0]).toBe(1007)
  })

  it('handles close frames with code and reason', async () => {
    const created = await wsServer((ws) => {
      ws.on('error', () => {})
    })
    const client = await connectWebSocket(`ws://127.0.0.1:${created.port}/ws`)
    sockets.push(client as unknown as Duplex)
    const serverWs = await nextConnection(created.connections)
    const serverClosed = waitFor<[number, string]>(serverWs, 'close')
    const clientClosed = waitFor<[number, string]>(client, 'close')
    client.close(1000, 'bye')
    expect(await serverClosed).toEqual([1000, 'bye'])
    expect(await clientClosed).toEqual([1000, 'bye'])
  })
})

async function nextServerInfo(): Promise<{ port: number }> {
  const server = servers[servers.length - 1]
  if (server === undefined) throw new Error('no server')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return { port: address.port }
}

describe('minimal WebSocket failure surfaces', () => {
  it('writes HTTP error responses with status text, headers and a JSON body', () => {
    const written: string[] = []
    const socket = {
      destroyed: false,
      end: (text: string) => {
        written.push(text)
      },
      destroy: () => {
        throw new Error('should not destroy a live socket')
      },
    }
    writeHttpError(socket as unknown as Duplex, 426, 'upgrade-required', { 'Sec-WebSocket-Version': '13' })
    expect(written[0]).toContain('HTTP/1.1 426 Upgrade Required')
    expect(written[0]).toContain('Connection: close')
    expect(written[0]).toContain('Sec-WebSocket-Version: 13')
    expect(written[0]).toContain(`Content-Length: ${Buffer.byteLength('{"error":"upgrade-required"}')}`)
    expect(written[0]!.endsWith('{"error":"upgrade-required"}')).toBe(true)
    writeHttpError(socket as unknown as Duplex, 418, 'teapot')
    expect(written[1]).toContain('HTTP/1.1 418 Error')

    const destroying = {
      destroyed: false,
      end: () => {
        throw new Error('socket gone')
      },
      destroy: () => {},
    }
    expect(() => writeHttpError(destroying as unknown as Duplex, 400, 'bad-request')).not.toThrow()
    const dead = {
      destroyed: true,
      end: () => {
        throw new Error('must not write')
      },
      destroy: () => {},
    }
    expect(() => writeHttpError(dead as unknown as Duplex, 401, 'unauthorized')).not.toThrow()
  })

  it('rejects a dial that is aborted, refused, times out or answers without an upgrade', async () => {
    const aborted = new AbortController()
    aborted.abort(new Error('caller-cancelled'))
    await expect(connectWebSocket('ws://127.0.0.1:1/ws', { signal: aborted.signal })).rejects.toThrow(
      'caller-cancelled',
    )

    const plain = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('ok')
    })
    servers.push(plain)
    const plainPort = await listening(plain)
    await expect(connectWebSocket(`ws://127.0.0.1:${plainPort}/ws`)).rejects.toThrow('websocket-upgrade-rejected:200')

    const silent = createServer(() => undefined)
    servers.push(silent)
    const silentPort = await listening(silent)
    await expect(connectWebSocket(`ws://127.0.0.1:${silentPort}/ws`, { timeoutMs: 100 })).rejects.toThrow(
      'websocket-handshake-timeout',
    )

    const refused = createServer()
    const refusedPort = await listening(refused)
    await new Promise<void>((resolve) => refused.close(() => resolve()))
    await expect(connectWebSocket(`ws://127.0.0.1:${refusedPort}/ws`, { timeoutMs: 2_000 })).rejects.toThrow(
      /ECONNREFUSED/,
    )
  })
})
