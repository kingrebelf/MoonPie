// Hands the microphone to the page in 20 ms pieces (320 samples at 16 kHz). Loaded as an AudioWorklet module.
class Mic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(320);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === 320) {
        this.port.postMessage(this.buf.slice());
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor('mic', Mic);
