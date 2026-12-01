/*
  Audio worklet: hands the captured audio to the page in small blocks of
  mono samples. The page decides where speech starts and stops.
*/
class PcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    this.block = new Float32Array(512);
    this.filled = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];

    if (!channel) {
      return true;
    }

    let offset = 0;

    while (offset < channel.length) {
      const count = Math.min(
        channel.length - offset,
        this.block.length - this.filled
      );

      this.block.set(
        channel.subarray(offset, offset + count),
        this.filled
      );

      this.filled += count;
      offset += count;

      if (this.filled === this.block.length) {
        this.port.postMessage(this.block.slice());
        this.filled = 0;
      }
    }

    return true;
  }
}

registerProcessor("pcm-processor", PcmProcessor);
