import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../src/web/index.html', import.meta.url), 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
const script = scripts[scripts.length - 1][1];
const i18nKeys = [...html.matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1]);
const langs = [...html.matchAll(/data-lang="(\w+)"/g)].map((m) => m[1]);

const STEP_CALLS = 160 * 89;

function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function element(attrs = {}, extra = {}) {
  const listeners = {};
  return {
    attrs,
    textContent: '',
    innerHTML: '',
    value: '',
    getAttribute(name) {
      return name in this.attrs ? this.attrs[name] : null;
    },
    setAttribute(name, value) {
      this.attrs[name] = String(value);
    },
    addEventListener(type, fn) {
      (listeners[type] ??= []).push(fn);
    },
    dispatch(type) {
      for (const fn of listeners[type] ?? []) fn({ type });
    },
    ...extra,
  };
}

function createPage({ language = 'en-US', reduced = false, saved = {} } = {}) {
  const queue = [];
  const stats = { renders: 0, randoms: 0, intervals: 0 };
  const clock = { now: 0 };
  const store = { ...saved };
  const rand = mulberry32(7);
  let lastId = 0;

  const math = Object.create(Math);
  math.random = () => {
    stats.randoms++;
    return rand();
  };

  const ctx2d = {
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: () => {
      stats.renders++;
    },
  };

  const pauseEl = element();
  const fpsEl = element({}, { textContent: '-- fps' });
  const byId = {
    fire: element({}, { getContext: () => ctx2d }),
    fps: fpsEl,
    paletteStrip: element(),
    intensity: element({}, { value: '1' }),
    pause: pauseEl,
  };
  const i18nEls = i18nKeys.map((key) => element({ 'data-i18n': key }));
  const langBtns = langs.map((lang) => element({ 'data-lang': lang }));

  const sandbox = {
    document: {
      documentElement: element(),
      getElementById: (id) => byId[id] ?? null,
      querySelectorAll(selector) {
        if (selector === '[data-i18n]') return i18nEls;
        if (selector === '.langtoggle button') return langBtns;
        throw new Error(`selector not faked: ${selector}`);
      },
    },
    localStorage: {
      getItem: (key) => (key in store ? store[key] : null),
      setItem: (key, value) => {
        store[key] = String(value);
      },
    },
    navigator: { language },
    performance: { now: () => clock.now },
    Math: math,
    matchMedia: () => ({ matches: reduced }),
    requestAnimationFrame(cb) {
      const id = ++lastId;
      queue.push({ id, cb });
      return id;
    },
    cancelAnimationFrame(id) {
      const i = queue.findIndex((entry) => entry.id === id);
      if (i >= 0) queue.splice(i, 1);
    },
    setInterval() {
      stats.intervals++;
      return 0;
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);

  return {
    stats,
    clock,
    queue,
    pauseEl,
    fpsEl,
    langBtns,
    frame(t) {
      clock.now = t;
      for (const { cb } of queue.splice(0)) cb(t);
    },
    runFor(hz, ms) {
      const t0 = clock.now;
      const n = (hz * ms) / 1000;
      for (let k = 0; k <= n; k++) this.frame(t0 + (k * 1000) / hz);
      clock.now = t0 + ms;
    },
    advance(ms) {
      clock.now += ms;
    },
    click(el) {
      el.dispatch('click');
    },
  };
}

test('same number of fire steps per second at 30, 60, 144 and 240 Hz', () => {
  const calls = {};
  for (const hz of [30, 60, 144, 240]) {
    const page = createPage();
    page.runFor(hz, 1000);
    calls[hz] = page.stats.randoms;
  }
  assert.ok(calls[60] > 0);
  for (const hz of [30, 144, 240]) {
    assert.ok(
      Math.abs(calls[hz] - calls[60]) <= STEP_CALLS,
      `${hz} Hz used ${calls[hz]} random calls, 60 Hz used ${calls[60]}`,
    );
  }
});

test('a 10 s gap does not burst more than 100 ms of steps', () => {
  const page = createPage();
  page.runFor(60, 1000);
  const before = page.stats.randoms;
  const rendersBefore = page.stats.renders;
  page.frame(page.clock.now + 10000);
  const used = page.stats.randoms - before;
  assert.ok(used > 0);
  assert.ok(used <= 6 * STEP_CALLS, `gap used ${used} random calls`);
  assert.equal(page.stats.renders - rendersBefore, 1);
});

test('pause stops scheduling and play resumes without simulating paused time', () => {
  const page = createPage();
  page.runFor(60, 500);
  page.click(page.pauseEl);
  assert.equal(page.queue.length, 0);
  assert.equal(page.pauseEl.textContent, 'Play');
  assert.equal(page.fpsEl.textContent, '');

  const randoms = page.stats.randoms;
  const renders = page.stats.renders;
  page.advance(10000);
  page.runFor(60, 1000);
  assert.equal(page.stats.randoms, randoms);
  assert.equal(page.stats.renders, renders);

  page.click(page.pauseEl);
  assert.equal(page.queue.length, 1);
  assert.equal(page.pauseEl.textContent, 'Pause');
  page.frame(page.clock.now);
  assert.equal(page.stats.randoms, randoms);
  assert.equal(page.stats.renders, renders);

  page.runFor(60, 1000);
  assert.ok(page.stats.randoms > randoms);
  assert.ok(page.stats.renders > renders);
});

test('reduced motion starts paused with one drawn frame and no timer', () => {
  const page = createPage({ reduced: true });
  assert.equal(page.stats.renders, 1);
  assert.ok(page.stats.randoms > 0);
  assert.equal(page.queue.length, 0);
  assert.equal(page.stats.intervals, 0);
  assert.equal(page.pauseEl.textContent, 'Play');
  assert.equal(page.fpsEl.textContent, '');

  page.click(page.pauseEl);
  assert.equal(page.queue.length, 1);
  page.runFor(60, 1000);
  assert.ok(page.stats.renders > 1);
});

test('frame counter shows real frames per second', () => {
  for (const hz of [60, 144]) {
    const page = createPage();
    page.runFor(hz, 1100);
    const match = /^(\d+) fps$/.exec(page.fpsEl.textContent);
    assert.ok(match, `text was "${page.fpsEl.textContent}"`);
    assert.ok(Math.abs(Number(match[1]) - 60) <= 2, `${hz} Hz showed ${match[1]} fps`);
  }
});

test('pause button text follows the language and the state', () => {
  const pt = createPage({ language: 'pt-BR' });
  assert.equal(pt.pauseEl.textContent, 'Pausar');
  pt.click(pt.pauseEl);
  assert.equal(pt.pauseEl.textContent, 'Continuar');
  pt.click(pt.langBtns[0]);
  assert.equal(pt.pauseEl.textContent, 'Play');
  pt.click(pt.langBtns[1]);
  assert.equal(pt.pauseEl.textContent, 'Continuar');

  const en = createPage({ language: 'en-US' });
  assert.equal(en.pauseEl.textContent, 'Pause');
  en.click(en.pauseEl);
  assert.equal(en.pauseEl.textContent, 'Play');
  en.click(en.langBtns[1]);
  assert.equal(en.pauseEl.textContent, 'Continuar');
  en.click(en.langBtns[0]);
  assert.equal(en.pauseEl.textContent, 'Play');
});
