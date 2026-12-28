import SockJS from 'sockjs-client/dist/sockjs.js'

export default class SocketConnection {
  constructor(host, options) {
    this.host = host
    this.options = options

    this.lastId = 0
    this.subscriptions = {}
    this.authData = []
    this.messages = []
    this.lastAttempt = 1
    this.reconnecting = false
    this.heartbeatTimeout = null

    this.connect()
  }

  connect() {
    this.socket = new SockJS(this.host)

    this.socket.onopen = () => {
      this.log('Connected')

      // Reset lastAttempt counter
      this.lastAttempt = 1

      if (this.reconnecting) {
        this._restore(this.socket)
      } else {
        this.flushMessages()
      }

      this._startHeartbeatTimeout()
    }

    this.socket.onheartbeat = () => {
      this._resetHeartbeatTimeout()
    }

    this.socket.onmessage = (event) => {
      this.log('>>>', event.data)

      this._resetHeartbeatTimeout()

      try {
        const message = JSON.parse(event.data)
        this.processMessage(message)
      } catch (e) {
        this.log('Failed to parse server response', event.data)
        return
      }
    }

    this.socket.onclose = (event) => {
      this.log(`Disconnected ${event.code}`, event)

      this._clearHeartbeatTimeout()

      // This is a technical issue, try again
      if ([1000, 1001, 1002, 1003, 1004, 1005, 1006, 2000].includes(event.code)) {
        this.reconnecting = true
        setTimeout(() => {
          this.connect()
        }, this.lastAttempt * 1000)

        this.lastAttempt *= 2
        if (this.lastAttempt > this.options.maxRetryTimeout) {
          this.lastAttempt = this.options.maxRetryTimeout
        }
      }
    }
  }

  processMessage(message) {
    if (message.action !== 'data') {
      return
    }
    const payload = JSON.parse(message.data)

    // Contribute internal ID
    payload._push_id = message.key || null

    for (const n of message.ids) {
      try {
        const callback = this.subscriptions[n]?.callback

        callback(payload.data, payload)
      } catch (error) {
        this.log(error)

        if (!this.options.catchErrors) {
          throw error
        }
      }
    }
  }

  flushMessages() {
    if (this.isReady()) {
      for (const msg of this.messages) {
        this.send(...msg)
      }
      this.messages = []

      for (const subscription of Object.values(this.subscriptions)) {
        subscription.joined = true
      }
    }
  }

  isConnected() {
    return this.socket.readyState === 1
  }

  isReady() {
    return this.isConnected() && !this.reconnecting
  }

  send(...args) {
    if (this.isReady()) {
      this.log('<<<', ...args)
      this.socket.send(args)
    } else {
      this.messages.push(args)
    }
  }

  log(...args) {
    if (this.options.debug) {
      console?.log(...args)
    }
  }

  _registerSubscription(subscription) {
    const subscriptionId = this.lastId++

    subscription.joined = this.isReady()
    this.subscriptions[subscriptionId] = subscription

    this._sendSubscription(subscription, subscriptionId)

    return subscriptionId
  }

  _registerAuthentication(params, refresh) {
    this.authData.push({ params, refresh })

    this._sendAuthentication(params)
  }

  _unregister(id) {
    delete this.subscriptions[id]
  }

  _sendSubscription(subscription, id) {
    const msg = {
      action: 'join',
      id,
      sub: subscription.sub,
    }

    if (subscription.backlog) {
      msg.backlog = subscription.backlog
    }

    this.send(JSON.stringify(msg))
  }

  _sendAuthentication(params) {
    const msg = { action: 'authenticate', ...params }

    this.send(JSON.stringify(msg))
  }

  _resubscribeSubscriptions() {
    for (const [id, subscription] of Object.entries(this.subscriptions)) {
      if (subscription.joined) {
        this._sendSubscription({ sub: subscription.sub }, id)
      }
    }
  }

  _reauthenticate() {
    for (const auth of this.authData) {
      this._sendAuthentication(auth.params)
    }
  }

  // Tokens can expire while disconnected, so refresh them before resubscribing
  async _restore(socket) {
    await Promise.all(this.authData.map((auth) => this._refreshAuthentication(auth)))

    if (socket !== this.socket || !this.isConnected()) {
      return
    }

    this.reconnecting = false
    this._reauthenticate()
    this._resubscribeSubscriptions()
    this.flushMessages()
  }

  async _refreshAuthentication(auth) {
    try {
      Object.assign(auth.params, await auth.refresh?.())
    } catch (error) {
      this.log('Failed to refresh authentication', error)
    }
  }

  _isWebsocketTransport() {
    return (
      this.socket.protocol === 'websocket' ||
      (this.socket._transport && this.socket._transport.transportName === 'websocket')
    )
  }

  _startHeartbeatTimeout() {
    if (this.options.heartbeatTimeout === false || !this._isWebsocketTransport()) {
      return
    }

    this._clearHeartbeatTimeout()

    this.heartbeatTimeout = setTimeout(() => {
      this.log('Heartbeat timeout - closing connection')
      this.socket._close(1006, 'Heartbeat timeout')
    }, this.options.heartbeatTimeout || 35000)
  }

  _resetHeartbeatTimeout() {
    if (!this._isWebsocketTransport()) {
      return
    }

    this._startHeartbeatTimeout()
  }

  _clearHeartbeatTimeout() {
    if (this.heartbeatTimeout) {
      clearTimeout(this.heartbeatTimeout)
      this.heartbeatTimeout = null
    }
  }
}
