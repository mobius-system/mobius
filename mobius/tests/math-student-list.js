const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

process.env.NODE_ENV = 'test';
const { invokeHandler } = require('../backend/services/extension-invoker');
const handlerPath = path.resolve(__dirname, '../extension/math-student/backend/extension_backend_handler.js');

test('math-student list reads session statuses via the platform worker bridge', async (context) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'math-list-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'Guests', 'student', 'profile');
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, 'questions.json');
  const questions = [
    { question_id: 'q1', session_id: 's1', status: 'queued' },
    { question_id: 'q2', session_id: 's2', status: 'streaming' },
    { question_id: 'q3', session_id: 's3', status: 'queued' },
  ];
  fs.writeFileSync(file, JSON.stringify({ questions }));
  const request = {
    entry: {
      name: 'math-student',
      data_dir: dir,
      handler_path: handlerPath,
    },
    username: 'student',
    ext_main_payload: { action: 'list_questions' },
  };
  let calls = 0;
  const result = await invokeHandler({ ...request, readSessionStatuses(items) {
    calls += 1;
    assert.deepEqual(items, questions.map(question => ({ session_id: question.session_id, active: true })));
    return [
      { session_id: 's1', agent_status: 'completed', runtime: null },
      { session_id: 's2', agent_status: 'running', runtime: { failed: true, working: false } },
    ];
  } });
  assert.equal(calls, 1);
  assert.equal(result.value?.ok, true, JSON.stringify(result));
  const expected = ['ready', 'failed', 'queued'];
  const statuses = items => items.map(question => question.status);
  assert.deepEqual(statuses(result.value.questions), expected);
  assert.deepEqual(statuses(JSON.parse(fs.readFileSync(file)).questions), expected);
  const fallback = await invokeHandler(request);
  assert.equal(fallback.value?.ok, true, JSON.stringify(fallback));
  assert.deepEqual(statuses(fallback.value.questions), expected);
});

test('math-student submit, paper and follow-up require the guest dispatcher', async (context) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'math-dispatch-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const guestStorageDir = path.join(dir, 'Guests', 'guest-uuid', 'profile');
  const upload = path.join(guestStorageDir, 'uploads', 'paper.png');
  fs.mkdirSync(path.dirname(upload), { recursive: true });
  fs.writeFileSync(upload, 'fixture');
  const entry = { name: 'math-student', data_dir: dir, handler_path: handlerPath };
  for (const username of ['account-id', 'guest-guest-uuid']) {
    for (const action of ['create_question', 'create_paper']) {
      const request = { entry, username, guestStorageDir, ext_main_payload: {
        action, client_request_id: `${action}-${username}`, question: '9+6', attachment_ids: ['paper.png'],
      } };
      const rejected = await invokeHandler(request);
      assert.match(rejected.__error, /访客通道不可用/);
      const started = await invokeHandler({ ...request, guestOperation(payload) {
        assert.ok(payload.content.includes(upload));
        return { id: `guest-${action}`, session_id: `session-${action}`, project_id: 'math', issue_id: 'issue' };
      } });
      assert.equal(started.value?.ok, true, JSON.stringify(started));
      assert.equal(started.value.question.guest_agent_id, `guest-${action}`);
      assert.equal(started.value.__mobius_post_actions, undefined);
      const continued = await invokeHandler({ ...request, ext_main_payload: {
        action: 'ask_followup', question_id: started.value.question.question_id, question: '为什么？',
      }, readSessionStatuses: () => [{ session_id: started.value.question.session_id, round: 2 }], guestOperation(payload) {
        assert.equal(payload.sessionId, started.value.question.session_id);
        return { ok: true, session_id: payload.sessionId };
      } });
      assert.equal(continued.value?.backend_followup?.ok, true, JSON.stringify(continued));
    }
  }
});
