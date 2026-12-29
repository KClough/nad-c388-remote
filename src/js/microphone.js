import { Capacitor, registerPlugin } from '@capacitor/core';

// Opens the microphone. The result's read(samples) fills a Float32Array with the newest sound,
// close() lets go of the microphone. Fails with code DENIED if it isn't allowed.
export const openMicrophone = Capacitor.isNativePlatform() ? openInApp : openInBrowser;

const Listening = registerPlugin('Listening');

// True only if it is allowed already: this never asks.
export async function microphoneAllowed() {
  if (Capacitor.isNativePlatform()) return (await Listening.allowed()).allowed;
  return (await navigator.permissions.query({ name: 'microphone' })).state === 'granted';
}

// How the device treats the screen while the visuals are 'off', in the 'background' or 'full'.
export function setScreen(visuals) {
  if (Capacitor.isNativePlatform()) Listening.setScreen({ visuals });
}

async function openInApp() {
  await Listening.start();
  let newest = new Float32Array(0);
  let asking = false;
  return {
    // The answer comes a moment later, so this gives the previous one and asks for the next.
    read(samples) {
      samples.set(newest.subarray(0, samples.length));
      if (asking) return;
      asking = true;
      Listening.read({ count: samples.length })
        .then((answer) => {
          newest = new Float32Array(Uint8Array.from(atob(answer.samples), (c) => c.charCodeAt(0)).buffer);
        })
        .catch(() => {})
        .finally(() => (asking = false));
    },
    close: () => Listening.stop(),
  };
}

// For the preview on the Mac.
async function openInBrowser() {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
  } catch (error) {
    throw Object.assign(new Error(error.message), { code: error.name === 'NotAllowedError' ? 'DENIED' : 'FAILED' });
  }
  const context = new AudioContext();
  const analyser = new AnalyserNode(context, { fftSize: 2048 });
  context.createMediaStreamSource(stream).connect(analyser);
  const all = new Float32Array(analyser.fftSize);
  return {
    read(samples) {
      analyser.getFloatTimeDomainData(all);
      samples.set(all.subarray(all.length - samples.length));
    },
    close() {
      for (const track of stream.getTracks()) track.stop();
      return context.close();
    },
  };
}
