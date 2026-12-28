import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import SocketConnection from '../../socket/SocketConnection.js'
import SocketStation from '../../socket/SocketStation.js'

const mockSockets = []

jest.mock(
  'sockjs-client/dist/sockjs.js',
  () =>
    class {
      constructor() {
        this.readyState = 0
        this.sent = []
        mockSockets.push(this)
      }

      send([message]) {
        this.sent.push(JSON.parse(message))
      }

      open() {
        this.readyState = 1
        this.onopen()
      }

      drop() {
        this.readyState = 3
        this.onclose({ code: 1006 })
      }
    }
)

const connect = () => new SocketStation(new SocketConnection('host', { maxRetryTimeout: 10 }), 'test')

const latestSocket = () => mockSockets[mockSockets.length - 1]

const reconnect = () => {
  latestSocket().drop()
  jest.runOnlyPendingTimers()
  latestSocket().open()
}

const settle = () => jest.advanceTimersByTimeAsync(0)

const sentMessages = () =>
  latestSocket().sent.map(({ token, sub, backlog }) => token ?? [sub.entity, backlog].filter(Boolean).join(':'))

describe('socket authentication', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    mockSockets.length = 0
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  test('it sends everything registered before the first connection once and in order', () => {
    const refresh = jest.fn()
    const station = connect()
    station.authenticate('dario', { token: 'first' }, refresh)
    station.subscribe('dario:message').listen(() => {}, { backlog: 1 })

    latestSocket().open()

    expect(latestSocket().sent[0]).toEqual({ action: 'authenticate', station: 'test', method: 'dario', token: 'first' })
    expect(sentMessages()).toEqual(['first', 'dario:message:1'])
    expect(refresh).not.toHaveBeenCalled()
  })

  test('it waits for a new token before restoring subscriptions after a reconnect', async () => {
    const station = connect()
    station.authenticate('dario', { token: 'first' }, async () => ({ token: 'second' }))
    station.subscribe('dario:message').listen(() => {}, { backlog: 1 })
    latestSocket().open()

    latestSocket().drop()
    station.subscribe('offline').listen(() => {}, { backlog: 2 })
    jest.runOnlyPendingTimers()
    latestSocket().open()
    station.subscribe('refreshing').listen(() => {})
    expect(sentMessages()).toEqual([])

    await settle()

    expect(sentMessages()).toEqual(['second', 'dario:message', 'offline:2', 'refreshing'])
  })

  test('it ignores a refresh that finishes after its connection was lost', async () => {
    const refreshes = []
    const station = connect()
    station.authenticate('dario', { token: 'first' }, () => new Promise((resolve) => refreshes.push(resolve)))
    station.subscribe('dario:message').listen(() => {})
    latestSocket().open()

    reconnect()
    await settle()
    const lostSocket = latestSocket()
    reconnect()
    await settle()

    refreshes[0]({ token: 'second' })
    await settle()
    expect(lostSocket.sent).toEqual([])
    expect(sentMessages()).toEqual([])

    refreshes[1]({ token: 'third' })
    await settle()
    expect(sentMessages()).toEqual(['third', 'dario:message'])
  })

  test.each([
    ['is not given', undefined],
    ['rejects', () => Promise.reject(new Error('offline'))],
    [
      'throws right away',
      () => {
        throw new Error('broken')
      },
    ],
  ])('it keeps the last token when the refresh function %s', async (_, refresh) => {
    const station = connect()
    station.authenticate('dario', { token: 'old' }, refresh)
    station.subscribe('dario:message').listen(() => {})
    latestSocket().open()

    reconnect()
    await settle()

    expect(sentMessages()).toEqual(['old', 'dario:message'])
  })
})
