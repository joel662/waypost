// Talks to the user's own Claude Code login by running the `claude` CLI headless.
// No API key. Runs inside the project folder, in plan (read-only) mode.
const { spawn } = require('child_process');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMEOUT_MS = 180000;

function runClaude(cwd, prompt, sessionId) {
  return new Promise((resolve) => {
    const args = ['-p', '--output-format', 'json', '--permission-mode', 'plan'];
    if (sessionId && UUID.test(sessionId)) args.push('--resume', sessionId);

    // The prompt goes over stdin, never on the command line, so no shell quoting issues.
    const child = spawn('claude', args, { cwd, shell: true, windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, error: 'Claude took too long (3 min) and was stopped.' });
    }, TIMEOUT_MS);

    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: `Could not start the claude CLI: ${e.message}` });
    });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const json = JSON.parse(out);
        if (json.is_error) return resolve({ ok: false, error: String(json.result || 'Claude reported an error') });
        resolve({ ok: true, text: String(json.result || '').trim(), sessionId: json.session_id || null });
      } catch {
        resolve({ ok: false, error: (err || out || 'No response from claude CLI').trim().slice(0, 500) });
      }
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

function contextPreamble(p) {
  const bits = [
    `You are helping the owner resume work on a project via their personal project hub.`,
    `Project: ${p.name}. Status: ${p.status}.`,
    p.nextAction ? `Their saved next action: "${p.nextAction}".` : 'They have not saved a next action yet.',
    p.deadline ? `Deadline: ${p.deadline}.` : '',
    `Read-only: look at files and git history if useful, but do not modify anything. Be concise and concrete.`,
  ];
  return bits.filter(Boolean).join(' ');
}

async function ask(project, message) {
  const first = !project.sessionId;
  const prompt = first ? `${contextPreamble(project)}\n\n${message}` : message;
  return runClaude(project.path, prompt, project.sessionId);
}

// One-off, no saved session: returns a single-line suggested next action.
async function suggestNextAction(project) {
  const prompt =
    `${contextPreamble(project)}\n\nLook at the recent git history, uncommitted changes, TODOs and recently modified files. ` +
    `Reply with ONE short sentence (under 15 words) naming the most sensible next action. No preamble, no quotes.`;
  const r = await runClaude(project.path, prompt, null);
  if (r.ok) r.text = r.text.split('\n')[0].replace(/^["'\s-]+|["'\s]+$/g, '');
  return r;
}

module.exports = { ask, suggestNextAction };
