import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const page = fs.readFileSync(new URL('../src/pages/motionloom.astro', import.meta.url), 'utf8');
const functions = ['tickPreviewPlayback', 'createActualFpsMeter', 'startWasmSceneLoop', 'stopSceneLoop'].map(name => {
  const start = page.search(new RegExp(`      (?:async )?function ${name}\\(`));
  assert.ok(start >= 0, name);
  const next = page.slice(start + 1).search(/\n      (?:async )?function /);
  return page.slice(start, next < 0 ? undefined : start + 1 + next);
}).join('\n');

function setup(render) {
  let now = 1000;
  let nextId = 1;
  const callbacks = new Map();
  const rendered = [];
  let freed = 0;
  const renderer = {
    total_frames: 360,
    async render_frame_to_canvas(frame) {
      rendered.push(frame);
      if (render) await render(frame);
    },
    free() { freed += 1; },
  };
  const playback = {
    fps: 24, duration: 15, totalFrames: 360, frameFloat: 0,
    playing: true, lastTickMs: now, needsRender: true,
  };
  const context = vm.createContext({
    console, window: {}, performance: { now: () => now },
    previewPlayback: playback, previewAudio: null, isComparingOriginal: false,
    isScenePlaying: false, sceneLoopToken: 0, sceneAnimationId: null,
    activeWasmLoopController: null, wasmSceneRenderer: null,
    gpuCanvas: {}, webgpuStatus: { textContent: '' },
    requestAnimationFrame(callback) {
      const id = nextId++;
      callbacks.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) { callbacks.delete(id); },
    freeWasmRenderer: value => value.free(),
    showWebGpuPreview() {}, updatePreviewTimelineControls() {},
    formatWasmError: error => error.message,
    configurePreviewTimeline() {
      playback.lastTickMs = now;
      playback.needsRender = true;
    },
  });
  vm.runInContext(functions, context);
  context.startWasmSceneLoop(renderer, { fps: 24, duration: 15 }, [1920, 1080], 'webgpu');
  return {
    context, playback, rendered,
    get freed() { return freed; },
    get pendingCallbacks() { return callbacks.size; },
    advance(time) {
      now = time;
      const current = [...callbacks.values()];
      callbacks.clear();
      return Promise.all(current.map(callback => callback(time)));
    },
  };
}

test('a 24 fps scene submits authored frames once on a 60 Hz browser clock', async () => {
  const run = setup();
  for (let tick = 0; tick < 120; tick += 1) {
    await run.advance(1000 + tick * 1000 / 60);
  }
  assert.equal(run.rendered.length, 48);
  assert.equal(new Set(run.rendered).size, 48);
  assert.equal(run.pendingCallbacks, 1);
});

test('paused frames stay idle while explicit same-frame edits and seeks render once', async () => {
  const run = setup();
  await run.advance(1000);
  run.playback.playing = false;
  await run.advance(1020);
  assert.deepEqual(run.rendered, [0]);
  run.playback.needsRender = true;
  await run.advance(1040);
  await run.advance(1060);
  assert.deepEqual(run.rendered, [0, 0]);
  run.playback.frameFloat = 37.8;
  run.playback.needsRender = true;
  await run.advance(1080);
  await run.advance(1100);
  assert.deepEqual(run.rendered, [0, 0, 37]);
});

test('audio remains the playback clock without submitting duplicate authored frames', async () => {
  const run = setup();
  let audioTime = 0.125;
  run.context.previewAudio = { time: () => audioTime, pause() {} };
  await run.advance(1000);
  audioTime = 0.13;
  await run.advance(1020);
  audioTime = 0.175;
  await run.advance(1040);
  assert.deepEqual(run.rendered, [3, 4]);
});

test('playback wraps to frame zero and preserves explicit dirty frames while playing', async () => {
  const run = setup();
  run.playback.frameFloat = 359.8;
  run.playback.needsRender = false;
  await run.advance(1020);
  assert.deepEqual(run.rendered, [0]);
  run.playback.needsRender = true;
  await run.advance(1030);
  assert.deepEqual(run.rendered, [0, 0]);
});

test('stopping an asynchronous render prevents overlap and releases the renderer once', async () => {
  let finish;
  const pendingRender = new Promise(resolve => { finish = resolve; });
  const run = setup(() => pendingRender);
  const pendingTick = run.advance(1000);
  await run.advance(1020);
  assert.deepEqual(run.rendered, [0]);
  assert.equal(run.pendingCallbacks, 0);
  run.context.stopSceneLoop();
  assert.equal(run.freed, 0);
  finish();
  await pendingTick;
  assert.equal(run.freed, 1);
  assert.equal(run.pendingCallbacks, 0);
  run.context.stopSceneLoop();
  assert.equal(run.freed, 1);
});
