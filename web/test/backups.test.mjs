import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const html = readFileSync(new URL('../../src/ui.html', import.meta.url), 'utf8');

function openBackups(t, request) {
  const { window } = new JSDOM(html, {
    url: 'http://localhost/#backups', runScripts: 'outside-only', pretendToBeVisual: true
  });
  t.after(() => window.close());
  const { document } = window;
  let poll, tick = 0;
  const interval = window.setInterval.bind(window);
  window.setInterval = (fn, ms) => {
    if (ms !== 5000) return interval(fn, ms);
    poll = fn;
  };
  window.matchMedia = () => ({ matches: false, addListener() {}, addEventListener() {} });
  window.fetch = async (url, options) => {
    if (url === '/api/status') return Response.json({ ok: true, projects: [{ project: 'demo', mode: 'direct' }], backups: [], tree: { nodeId: `poll-${++tick}` } });
    return request(url, options) ?? Response.json({});
  };
  window.eval(document.querySelector('script[type=module]').textContent);
  const button = text => [...document.querySelectorAll('button')].find(b => b.textContent === text);
  return { document, nextPoll, button };

  async function nextPoll() {
    const next = tick + 1;
    poll();
    await t.waitFor(() => assert.ok(document.body.textContent.includes(`poll-${next}`)));
  }
}

test('slow backup listing survives status polls and idle polls do not reload it', async t => {
  const pending = Promise.withResolvers();
  const requests = [];
  const { document, nextPoll } = openBackups(t, (url, options) => {
    if (url === '/api/backups?page=1') {
      requests.push(options.signal);
      return pending.promise;
    }
  });
  await t.waitFor(() => assert.equal(requests.length, 1));
  await nextPoll();
  await nextPoll();
  assert.equal(requests[0].aborted, false);
  pending.resolve(Response.json({ ok: true, page: 1, total: 0, bytes: 0, eligible: 0, eligibleBytes: 0, backups: [] }));
  await t.waitFor(() => assert.ok(document.body.textContent.includes('还没有自动备份记录')));
  await nextPoll();
  assert.equal(requests.length, 1);
});

test('extended cleanup requires confirmation of its own preview and missing payload blocks restore', async t => {
  const posts = [];
  const page = { ok: true, page: 1, total: 2, bytes: 42, eligible: 0, eligibleBytes: 0, backups: [] };
  const { document, button } = openBackups(t, (url, options) => {
    if (url === '/api/backups?page=1&reserve=1') {
      return Response.json({ ...page, eligible: 1, eligibleBytes: 20, revision: 'extended' });
    }
    if (url === '/api/backups/cleanup') {
      posts.push(JSON.parse(options.body));
      return Response.json({ ok: true, removed: 1 });
    }
    if (url === '/api/backups?page=1') return Response.json(posts.length ? {
      ...page, blocked: true, blockedReason: 'payload',
      backups: [{ project: 'demo', backupId: 'broken', status: 'payload_missing', recoverable: true }]
    } : { ...page, revision: 'regular' });
  });
  await t.waitFor(() => assert.ok(button('清理超限备份')?.disabled));
  button('预览扩展清理').click();
  await t.waitFor(() => assert.ok(button('清理全部非保护历史')));
  button('清理全部非保护历史').click();
  await t.waitFor(() => assert.ok(button('取消')));
  button('取消').click();
  await t.waitFor(() => assert.ok(!button('确认删除')));
  assert.deepEqual(posts, []);
  button('清理全部非保护历史').click();
  await t.waitFor(() => assert.ok(button('确认删除')));
  button('确认删除').click();
  await t.waitFor(() => assert.ok(button('还原')?.disabled));
  assert.deepEqual(posts, [{ revision: 'extended', reserve: true }]);
  assert.match(document.querySelector('[role=alert]').textContent, /恢复 files\//);
  assert.ok(button('预览扩展清理').disabled);
});
