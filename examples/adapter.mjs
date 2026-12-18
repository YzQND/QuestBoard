// Offline teaching adapter. No SDK, shell, filesystem, network or global registration.
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const title = 'Count description lines';

async function create({ cwd, tools }) {
  const read = tools.find(tool => tool.name === 'questboard_read');
  if (!read) throw new Error('Missing ticket tool');
  let closed = false;
  return {
    async open(policy) {
      if (closed || policy.cwd !== cwd || policy.permissions.writableRoots.length) {
        throw new Error('Unsupported workspace');
      }
      // This adapter is always read-only, even if the grant allows more.
      return {
        id: randomUUID(),
        async run(prompt, emit) {
          if (closed) throw new Error('Driver closed');
          emit('start', 'Checking the ticket description');
          const task = JSON.parse((await read.call({})).text);
          const count = task.description.split(/\r?\n/).filter(line => line.trim()).length;
          const answer = task.title === title ? {
            status: 'review',
            result: 'Non-empty lines: ' + count,
            verification: 'Counted trimmed lines in ticket #' + task.ticket + '. No files changed.',
            files: [],
          } : {
            status: 'blocked',
            result: 'The demo only handles tickets titled "' + title + '".',
            verification: 'Checked the ticket title. No files changed.',
          };
          return { status: 'completed', answer: JSON.stringify(answer) };
        },
      };
    },
    async close() { closed = true; },
  };
}

export default [{ id: 'line-counter', name: 'Line counter (demo)', tools: true, sandbox: true, create }];

// Importing the module never runs this standalone demonstration.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const task = { ticket: 1, title, description: 'First line\n\nSecond line' };
  const tools = [{ name: 'questboard_read', async call() { return { text: JSON.stringify(task) }; } }];
  const cwd = process.cwd();
  const driver = await create({ cwd, tools });
  try {
    const session = await driver.open({ cwd, readOnly: true, permissions: { network: false, writableRoots: [] } });
    const { answer } = await session.run(title, console.log);
    console.log(JSON.parse(answer));
  } finally {
    await driver.close();
  }
}
