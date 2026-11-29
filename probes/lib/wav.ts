import type { AudioFormat } from "../../src/protocol/audio";

const HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2; // pcm_s16le

/** Wraps raw s16le PCM in a canonical 44-byte RIFF/WAVE header so it plays anywhere. */
export function pcmToWav(pcm: Uint8Array, format: AudioFormat): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES + pcm.byteLength);
  const view = new DataView(out.buffer);
  const ascii = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i);
  };
  const blockAlign = format.channels * BYTES_PER_SAMPLE;

  ascii(0, "RIFF");
  view.setUint32(4, HEADER_BYTES - 8 + pcm.byteLength, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, format.channels, true);
  view.setUint32(24, format.sampleRate, true);
  view.setUint32(28, format.sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, BYTES_PER_SAMPLE * 8, true);
  ascii(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  out.set(pcm, HEADER_BYTES);
  return out;
}

/**
 * The PCM inside a 16-bit mono PCM WAV and its format, walking the RIFF chunks (macOS `afconvert` puts
 * a padding chunk before `data`, so the header is not always 44 bytes). Throws on anything else.
 */
export function wavToPcm(wav: Uint8Array): { pcm: Uint8Array; format: AudioFormat } {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const ascii = (at: number) => String.fromCharCode(...wav.subarray(at, at + 4));
  if (wav.byteLength < 12 || ascii(0) !== "RIFF" || ascii(8) !== "WAVE") throw new Error("not a RIFF/WAVE file");
  let format: AudioFormat | null = null;
  for (let at = 12; at + 8 <= wav.byteLength; ) {
    const id = ascii(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt ") {
      const pcm = view.getUint16(body, true) === 1;
      const bits = view.getUint16(body + 14, true);
      if (!pcm || bits !== BYTES_PER_SAMPLE * 8) throw new Error("only 16-bit PCM WAV is supported");
      if (view.getUint16(body + 2, true) !== 1) throw new Error("only mono WAV is supported");
      format = { encoding: "pcm_s16le", sampleRate: view.getUint32(body + 4, true), channels: 1 };
    } else if (id === "data") {
      if (!format) throw new Error("WAV data chunk before its fmt chunk");
      return { pcm: wav.subarray(body, Math.min(body + size, wav.byteLength)), format };
    }
    at = body + size + (size % 2); // chunks are padded to an even length
  }
  throw new Error("WAV has no data chunk");
}
