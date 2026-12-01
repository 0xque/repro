import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import worker from './worker.mjs';

const origin = 'https://repro.querencia.art';
const capsule = fileURLToPath(new URL('../fixtures/capsules/checkout.repro', import.meta.url));
const homepage = (url = origin) => worker.fetch(new Request(url));

function section(html) {
  return html.match(/<section class="result" id="checkout-proof"[\s\S]*?<\/section>/)[0];
}

function recordedSteps(html) {
  return [...section(html).matchAll(/<li data-action="([^"]+)" data-target="([^"]+)"><span>(.*?)<\/span><\/li>/g)];
}

test('homepage publishes the reviewed capsule steps and saved outcomes under the Worker CSP', async () => {
  const response = homepage();
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.equal(html, await readFile(new URL('./index.html', import.meta.url), 'utf8'));
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const digest = createHash('sha256').update(script).digest('base64');
  assert.ok(response.headers.get('content-security-policy').includes(`script-src 'sha256-${digest}'`));

  const entry = name => execFileSync('unzip', ['-p', capsule, name], { encoding: 'utf8' });
  const events = entry('scenario/events.ndjson').trim().split('\n').map(line => JSON.parse(line));
  const actions = events.slice(0, -1);
  const oracle = JSON.parse(entry('scenario/assertions.json'));
  const evidence = await readFile(new URL('../docs/evidence/checkout.md', import.meta.url), 'utf8');
  const reports = [...evidence.matchAll(/^\{"status":.*\}$/gm)].map(([line]) => JSON.parse(line));
  assert.equal(actions.length, 5);
  assert.deepEqual(recordedSteps(html).map(([, action, target]) => [action, target]),
    actions.map(event => [event.kind, event.test_id ?? event.path]));
  assert.ok(section(html).includes(`<q>${actions.find(event => event.kind === 'fill').value}</q>`));
  assert.match(section(html), new RegExp(`Expected <strong>${oracle.failure.expected} order</strong>`));
  for (const [mode, status] of [['before', 'REPRODUCED'], ['after', 'FIX_VERIFIED']]) {
    const report = reports.find(report => report.status === status);
    assert.equal(report.actions, actions.length);
    assert.equal(report.actual.checkout_complete, true);
    const record = section(html).split(`data-proof-result="${mode}">`)[1].split('</div>\n</div>')[0];
    assert.match(record, new RegExp(`<code>${status}</code>`));
    assert.ok(record.includes(`<span>${oracle.success.text}</span>`));
    assert.match(record, new RegExp(`<strong>${report.actual.orders} orders?</strong>`));
  }
  assert.equal(await homepage(origin + '/?example=arbitrary&mode=foreign').text(), html);
});

function element(textContent = '') {
  const listeners = new Map();
  const attributes = new Map();
  return {
    textContent, dataset: {}, hidden: true,
    append(child) { this.textContent += child.textContent; },
    addEventListener(type, handler) { listeners.set(type, handler); },
    dispatch(type) { return listeners.get(type)?.(); },
    setAttribute(name, value) { attributes.set(name, value); },
    getAttribute(name) { return attributes.get(name); },
    removeAttribute(name) { attributes.delete(name); },
  };
}

async function loadProof(path = '/', { reduced = false, clipboardFails = false } = {}) {
  const url = new URL(path, origin);
  const html = await homepage(url).text();
  const script = html.split('<script>\n')[1].split('\nconst copy =')[0];
  const modes = Object.fromEntries([...section(html).matchAll(/data-proof-mode="(\w+)"/g)].map(([, mode]) => {
    const button = element();
    button.dataset.proofMode = mode;
    return [mode, button];
  }));
  const records = Object.fromEntries([...section(html).matchAll(/data-proof-result="(\w+)"/g)].map(([, mode]) => {
    const record = element();
    record.dataset.proofResult = mode;
    return [mode, record];
  }));
  const steps = [];
  const rows = recordedSteps(html).map(([, , , label]) => ({
    firstElementChild: element(label.replace(/<\/?q>/g, '')),
    append(button) { steps.push(button); },
  }));
  const outcomes = element();
  const controls = element();
  const share = element();
  const proof = {
    querySelectorAll(selector) {
      return {
        '[data-proof-mode]': Object.values(modes),
        '[data-proof-result]': Object.values(records),
        '.proof-steps li': rows,
      }[selector];
    },
    querySelector(selector) {
      return { '.proof-outcomes': outcomes, '.proof-controls': controls, '.proof-share': share }[selector];
    },
  };
  const file = Object.assign(element(), { open: false });
  const play = element();
  const progress = element();
  const copy = element();
  const copyStatus = element();
  const link = {
    set href(value) { this.url = new URL(value, url); },
    get href() { return this.url.href; },
  };
  const nodes = {
    'checkout-proof': proof, file, 'proof-play': play, 'proof-progress': progress,
    'proof-link': link, 'proof-copy': copy, 'proof-copy-status': copyStatus,
  };
  const motion = Object.assign(element(), { matches: reduced });
  const timers = new Map();
  const copied = [];
  let nextTimer = 0;
  runInNewContext(script, {
    document: { getElementById: id => nodes[id], createElement: () => element() },
    location: url, URLSearchParams, matchMedia: () => motion,
    navigator: { clipboard: { async writeText(value) {
      if (clipboardFails) throw new Error('Clipboard unavailable');
      copied.push(value);
    } } },
    setTimeout(run) { timers.set(++nextTimer, run); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
  });
  function tick() {
    const [[id, run]] = timers;
    timers.delete(id);
    run();
  }
  return { file, modes, records, steps, outcomes, play, progress, link, copy, copyStatus, motion, timers, tick, copied };
}

test('the homepage script replays, pauses, seeks and compares the two saved outcomes', async () => {
  const ui = await loadProof();
  assert.equal(ui.file.open, false);
  assert.equal(ui.records.before.hidden, false);
  assert.equal(ui.records.after.hidden, true);
  ui.play.dispatch('click');
  assert.match(ui.progress.textContent, /^Step 1 of 5/);
  assert.equal(ui.outcomes.getAttribute('aria-busy'), 'true');
  ui.tick();
  assert.match(ui.progress.textContent, /^Step 2 of 5/);
  ui.play.dispatch('click');
  assert.equal(ui.timers.size, 0);
  assert.equal(ui.play.textContent, 'Resume replay');
  ui.play.dispatch('click');
  assert.match(ui.progress.textContent, /^Step 3 of 5/);
  ui.tick();
  assert.match(ui.progress.textContent, /^Step 4 of 5/);
  ui.tick();
  assert.equal(ui.progress.textContent, 'All 5 steps matched.');
  assert.equal(ui.outcomes.getAttribute('aria-busy'), 'false');
  assert.equal(ui.timers.size, 0);
  ui.steps[0].dispatch('click');
  assert.equal(ui.steps[0].getAttribute('aria-current'), 'step');
  assert.equal(ui.steps[4].getAttribute('aria-current'), undefined);
  ui.modes.after.dispatch('click');
  assert.equal(ui.modes.after.getAttribute('aria-pressed'), 'true');
  assert.equal(ui.records.before.hidden, true);
  assert.equal(ui.records.after.hidden, false);
  assert.equal(ui.outcomes.getAttribute('aria-busy'), 'false');

  ui.file.open = true;
  ui.play.dispatch('click');
  ui.file.open = false;
  ui.file.dispatch('toggle');
  assert.equal(ui.timers.size, 0);
  assert.equal(ui.outcomes.getAttribute('aria-busy'), 'false');
});

test('share links restore only the fixed example and selected mode', async () => {
  const source = await loadProof();
  for (const mode of ['after', 'before']) {
    source.modes[mode].dispatch('click');
    await source.copy.dispatch('click');
    const link = `${origin}/?example=checkout-v1&mode=${mode}#file`;
    assert.equal(source.copied.at(-1), link);
    const restored = await loadProof(link);
    assert.equal(restored.file.open, true);
    assert.equal(restored.records[mode].hidden, false);
    assert.equal(restored.progress.textContent, 'All 5 steps matched.');
  }
  for (const query of [
    'example=foreign&mode=after', 'example=checkout-v1&mode=foreign',
    'example=checkout-v1&mode=after&mode=before', 'example=checkout-v1&mode=after&payload=foreign',
  ]) {
    const ui = await loadProof('/?' + query);
    assert.equal(ui.file.open, false);
    assert.equal(ui.records.before.hidden, false);
    assert.equal(ui.link.href, origin + '/?example=checkout-v1&mode=before#file');
  }
});

test('reduced motion allows manual inspection and a failed copy leaves a usable link', async () => {
  const ui = await loadProof('/?example=checkout-v1&mode=after#file', { reduced: true, clipboardFails: true });
  assert.equal(ui.play.hidden, true);
  ui.steps[2].dispatch('click');
  assert.match(ui.progress.textContent, /^Step 3 of 5/);
  assert.equal(ui.timers.size, 0);
  ui.steps[4].dispatch('click');
  assert.equal(ui.outcomes.getAttribute('aria-busy'), 'false');
  await ui.copy.dispatch('click');
  assert.match(ui.copyStatus.textContent, /copy its address/);
  assert.match(ui.link.href, /mode=after#file$/);
});
