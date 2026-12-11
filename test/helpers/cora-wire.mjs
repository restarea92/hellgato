export function receiveFrame(socket, predicate) {
  return new Promise((resolve, reject) => {
    let pending = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error('Expected CORA frame was not received')), 2000);
    function finish(error, value) {
      clearTimeout(timer); socket.off('data', data); socket.off('error', fail);
      if (error) reject(error); else resolve(value);
    }
    function fail(error) { finish(error); }
    function data(chunk) {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 16) {
        if (pending.subarray(0, 4).toString('hex') !== '43938a41') return finish(new Error('Bad magic'));
        const size = pending.readUInt32LE(12);
        if (pending.length < size + 16) return;
        const frame = { flags: pending.readUInt16LE(4), id: pending.readUInt32LE(8), payload: pending.subarray(16, size + 16) };
        pending = pending.subarray(size + 16);
        if (predicate(frame)) return finish(null, frame);
      }
    }
    socket.on('data', data); socket.on('error', fail);
  });
}
