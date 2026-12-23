import { EventEmitter } from 'node:events';

export class FrameSessionSupervisor extends EventEmitter {
  #start; #desired = false; #session; #task; #abort; #retry; #state = 'stopped'; #attempt = 0; #error = null;
  #arrivalPending = false;
  #wakeUsb;
  constructor({ start, retryMs = attempt => Math.min(10000, 500 * 2 ** Math.min(attempt - 1, 5)) }) {
    super(); this.#start = start; this.#retry = retryMs;
  }
  status() { return { state: this.#state, desired: this.#desired, attempt: this.#attempt, error: this.#error }; }
  streamLatency(active) {
    if (this.#state !== 'running') return null;
    return this.#session.streamLatency?.(active) ?? null;
  }
  #publish(state, error = null) { this.#state = state; this.#error = error; this.emit('state', this.status()); }
  usbArrival() {
    if (!this.#desired) return;
    if (this.#state === 'running' && !this.#session.getState?.().stopping) this.#session.usbArrival?.();
    else {
      this.#arrivalPending = true;
      this.#wakeUsb?.();
    }
  }
  connect() {
    this.#desired = true;
    if (this.#task) {
      if (this.#wakeUsb || this.#state === 'running') this.usbArrival();
      return;
    }
    this.#abort = new AbortController();
    const signal = this.#abort.signal;
    this.#task = this.#run(signal).finally(() => {
      this.#task = null; this.#session = null; this.#publish('stopped');
      if (this.#desired) this.connect();
    });
  }
  async #run(signal) {
    while (this.#desired && !signal.aborted) {
      this.#arrivalPending = false;
      this.#attempt++;
      this.#publish('connecting');
      try {
        const session = await this.#start({ signal, generation: this.#attempt });
        this.#session = session;
        if (!this.#desired || signal.aborted) { await session.stop(); await session.completion.catch(() => {}); break; }
        this.#publish('running');
        if (this.#arrivalPending) {
          this.#arrivalPending = false;
          session.usbArrival?.();
        }
        await session.completion;
        if (this.#desired && !signal.aborted) throw new Error('Device session ended');
      } catch (error) {
        if (!this.#desired || signal.aborted) break;
        this.#publish('waiting', error.message);
        const waitForUsb = error.code === 'USB_DEVICE_ABSENT' || error.waitForUsb;
        await new Promise(resolveWait => {
          const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolveWait(); };
          const timer = waitForUsb ? undefined : setTimeout(done, error.code === 'HOST_CHANGED' ? 0 : this.#retry(this.#attempt));
          if (waitForUsb || this.#session) this.#wakeUsb = done;
          signal.addEventListener('abort', done, { once: true });
          if (signal.aborted || (this.#wakeUsb && this.#arrivalPending)) done();
        });
        this.#wakeUsb = undefined;
      } finally { this.#session = null; }
    }
  }
  async connectAndWait() {
    return new Promise((resolve, reject) => {
      const observe = ({ state, error }) => {
        if (state === 'connecting') return;
        this.off('state', observe);
        if (state === 'running') resolve();
        else reject(new Error(error ?? 'Device connection stopped'));
      };
      this.on('state', observe);
      this.connect();
      observe(this.status());
    });
  }
  async disconnect() {
    this.#desired = false;
    this.#abort?.abort();
    this.#publish('stopping');
    await this.#session?.stop();
    await this.#task;
    if (!this.#desired) this.#publish('stopped');
  }
  async control(command) {
    if (!this.#session || this.#state !== 'running') throw new Error('Device is not connected');
    return this.#session.control(command);
  }
  async configure(settings) {
    if (!this.#session || this.#state !== 'running' || typeof this.#session.configure !== 'function') return false;
    await this.#session.configure(settings); return true;
  }
  async input(event) {
    if (!this.#session || this.#state !== 'running') throw new Error('Virtual device is not connected');
    return this.#session.input(event);
  }
}
