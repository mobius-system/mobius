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
  const guestStorageDir = path.join(dir, 'Guests', 'guest-uuid', 'profile');
  fs.mkdirSync(guestStorageDir, { recursive: true });
  const file = path.join(guestStorageDir, 'questions.json');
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
    username: 'account-id',
    guestStorageDir,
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
  assert.equal(fs.existsSync(path.join(dir, 'Guests', 'account-id')), false);
  const fallback = await invokeHandler(request);
  assert.equal(fallback.value?.ok, true, JSON.stringify(fallback));
  assert.deepEqual(statuses(fallback.value.questions), expected);
  const missingStorage = await invokeHandler({ ...request, guestStorageDir: undefined });
  assert.match(missingStorage.__error, /访客存储不可用/);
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
      assert.equal(typeof continued.value.backend_followup, 'object');
    }
  }
  const state = JSON.parse(fs.readFileSync(path.join(guestStorageDir, 'questions.json'), 'utf8'));
  assert.equal(state.questions.length, 4);
  assert.equal(fs.existsSync(path.join(dir, 'Guests', 'account-id')), false);
  assert.equal(fs.existsSync(path.join(dir, 'Guests', 'guest-guest-uuid')), false);
});

test('math-student artifacts reject symlinks and external URLs', async (context) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'math-safety-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const guestStorageDir = path.join(dir, 'Guests', 'guest-uuid', 'profile');
  const artifactDir = path.join(guestStorageDir, 'artifacts', 'q1');
  const roundDir = path.join(artifactDir, 'r1');
  const outsideDir = path.join(dir, 'outside');
  fs.mkdirSync(roundDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(guestStorageDir, 'questions.json'), JSON.stringify({ questions: [
    { question_id: 'q1', guest_agent_id: 'ga1', session_id: 's1', status: 'ready' },
  ] }));
  fs.writeFileSync(path.join(roundDir, 'a.html'), [
    '<!doctype html><html><head><title>解答</title>',
    '<link rel="stylesheet" href="https://external.test/a.css">',
    '<script src="https://external.test/app.js"></script>',
    '</head><body><a href="https://external.test/link">外链</a>',
    '<img src="https://external.test/x.png"><math><mi>x</mi><mo>=</mo><mn>2</mn></math>',
    '<script>const url = "https://external.test/in-js";</script></body></html>',
  ].join(''));
  const secret = path.join(outsideDir, 'secret.md');
  fs.writeFileSync(secret, '# SECRET_TITLE\noutside content');
  fs.symlinkSync(secret, path.join(roundDir, 'b.md'));
  const secretManifest = path.join(outsideDir, 'manifest.json');
  fs.writeFileSync(secretManifest, JSON.stringify({ secret: 'LEAKED' }));
  fs.symlinkSync(secretManifest, path.join(artifactDir, 'manifest.json'));

  const entry = { name: 'math-student', data_dir: dir, handler_path: handlerPath };
  const response = await invokeHandler({ entry, username: 'account-id', guestStorageDir, ext_main_payload: {
    action: 'get_answer_artifact', question_id: 'q1', file: 'r1/a.html',
  } });
  assert.equal(response.value?.ok, true, JSON.stringify(response));
  assert.deepEqual(response.value.files.map(item => item.file), ['r1/a.html']);
  assert.equal(response.value.files[0].title, '解答');
  assert.match(response.value.html, /Content-Security-Policy/);
  assert.match(response.value.html, /connect-src 'none'/);
  assert.doesNotMatch(response.value.html, /https:\/\/external\.test\/(?:a\.css|app\.js|link|x\.png)/);
  assert.match(response.value.html, /data-blocked-url/);
  assert.match(response.value.html, /<i>x<\/i>/);
  assert.deepEqual(response.value.manifest, {});

  const symlinkedFile = await invokeHandler({ entry, username: 'account-id', guestStorageDir, ext_main_payload: {
    action: 'get_answer_artifact', question_id: 'q1', file: 'r1/b.md',
  } });
  assert.equal(symlinkedFile.value?.ok, false);
  assert.doesNotMatch(JSON.stringify(symlinkedFile), /SECRET_TITLE|outside content/);

  const victim = path.join(outsideDir, 'victim.txt');
  fs.writeFileSync(victim, 'ORIGINAL');
  fs.mkdirSync(path.join(guestStorageDir, 'template'), { recursive: true });
  fs.symlinkSync(victim, path.join(guestStorageDir, 'template', 'answer-template.html'));
  const created = await invokeHandler({ entry, username: 'account-id', guestStorageDir, ext_main_payload: {
    action: 'create_question', client_request_id: 'safe-client-1', question: '1+1',
  }, guestOperation() {
    return { id: 'ga2', session_id: 's2', project_id: 'p', issue_id: 'i', model: 'm' };
  } });
  assert.equal(created.value?.ok, true, JSON.stringify(created));
  assert.equal(fs.readFileSync(victim, 'utf8'), 'ORIGINAL');
  const templatePath = path.join(guestStorageDir, 'template', 'answer-template.html');
  assert.equal(fs.lstatSync(templatePath).isSymbolicLink(), false);
  assert.match(fs.readFileSync(templatePath, 'utf8'), /Content-Security-Policy/);
});
