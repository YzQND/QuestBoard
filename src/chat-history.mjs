import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { ensure } from '../dispatch/queue.mjs';

const columns = 'id,project,title,provider,model,effort,pure,archived,updatedAt';

export class ChatHistory {
  constructor(db) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS chats (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL REFERENCES projects,
        title TEXT NOT NULL, renamed INTEGER NOT NULL DEFAULT 0, provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
        remote TEXT, cwd TEXT, projectTools INTEGER NOT NULL DEFAULT 0, pure INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS chat_list ON chats(project,updatedAt);
      CREATE TABLE IF NOT EXISTS chat_turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT, chat INTEGER NOT NULL REFERENCES chats ON DELETE CASCADE,
        createdAt INTEGER NOT NULL, actor TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
        prompt TEXT NOT NULL, inputs TEXT NOT NULL, answer TEXT NOT NULL DEFAULT '', steps TEXT NOT NULL DEFAULT '[]',
        error TEXT NOT NULL DEFAULT '', cards TEXT NOT NULL DEFAULT '[]'
      ) STRICT;
      CREATE INDEX IF NOT EXISTS chat_history ON chat_turns(chat,id);
      CREATE TABLE IF NOT EXISTS chat_images (
        id INTEGER PRIMARY KEY, chat INTEGER NOT NULL REFERENCES chats ON DELETE CASCADE,
        name TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS chat_links (
        ticket INTEGER PRIMARY KEY REFERENCES tickets, turn INTEGER NOT NULL REFERENCES chat_turns ON DELETE CASCADE,
        suggested TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS chat_sources ON chat_links(turn);
      CREATE TABLE IF NOT EXISTS chat_context (
        project INTEGER PRIMARY KEY REFERENCES projects, paths TEXT NOT NULL
      ) STRICT;
    `);
    const columns = db.prepare('PRAGMA table_info(chats)').all().map(c => c.name);
    if (!columns.includes('projectTools')) {
      db.exec('ALTER TABLE chats ADD COLUMN projectTools INTEGER NOT NULL DEFAULT 0');
    }
    if (!columns.includes('pure')) {
      db.exec('ALTER TABLE chats ADD COLUMN pure INTEGER NOT NULL DEFAULT 0');
    }
  }

  folder(kind, id) {
    const file = this.db.location();
    const root = file ? dirname(file) : (this.temp ??= mkdtempSync(join(tmpdir(), 'qb-chat-data-')));
    return join(root, kind, String(id));
  }

  list(project, search = '') {
    return this.db.prepare(`SELECT ${columns} FROM chats WHERE project=? AND
      (?='' OR instr(lower(title),lower(?)) OR EXISTS (SELECT 1 FROM chat_turns
        WHERE chat=chats.id AND instr(lower(prompt||' '||answer||' '||cards),lower(?))))
      ORDER BY updatedAt DESC,id DESC`).all(project, search, search, search);
  }

  thread(project, id) {
    const chat = this.db.prepare(`SELECT ${columns},remote,cwd,projectTools FROM chats WHERE id=? AND project=?`).get(id, project);
    ensure(chat, '找不到该项目的对话', 404);
    return chat;
  }

  paths(project) {
    return JSON.parse(this.db.prepare('SELECT paths FROM chat_context WHERE project=?').get(project)?.paths ?? '[]');
  }

  pin(project, paths) {
    this.db.prepare('INSERT OR REPLACE INTO chat_context VALUES(?,?)').run(project, JSON.stringify(paths));
  }

  begin({ project, id, provider, model, effort, pure, actor, prompt, inputs, images }, now) {
    if (!id) {
      const title = prompt.replace(/\s+/g, ' ').slice(0, 48);
      id = this.db.prepare(`INSERT INTO chats(project,title,provider,model,effort,pure,updatedAt)
        VALUES(?,?,?,?,?,?,?)`).run(project, title, provider, model, effort, Number(pure), now).lastInsertRowid;
    } else {
      this.db.prepare('UPDATE chats SET updatedAt=?, model=?, effort=?, archived=0 WHERE id=?')
        .run(now, model, effort, id);
    }
    if (inputs.files.length) {
      const dir = this.folder('chat-attachments', id);
      mkdirSync(dir, { recursive: true });
      inputs.files = inputs.files.map(({ name, key, text, data }) => {
        if (key) return { name, key };
        const filename = randomUUID() + '-' + name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(-160);
        writeFileSync(join(dir, filename), data === undefined ? text : Buffer.from(data, 'base64'), { flag: 'wx' });
        return { name, key: filename };
      });
    }
    if (images.length) {
      const add = this.db.prepare('INSERT INTO chat_images(chat,name,mime,data) VALUES(?,?,?,?)');
      inputs.images = images.map(({ name, mime, data }) => ({ name, id: add.run(id, name, mime, data).lastInsertRowid }));
    }
    const turn = this.db.prepare(`INSERT INTO chat_turns(chat,createdAt,actor,model,effort,prompt,inputs)
      VALUES(?,?,?,?,?,?,?)`).run(id, now, actor, model, effort, prompt, JSON.stringify(inputs)).lastInsertRowid;
    return { id, turn };
  }

  saveSession(id, remote, cwd, projectTools) {
    this.db.prepare('UPDATE chats SET remote=?,cwd=?,projectTools=? WHERE id=?').run(remote, cwd, projectTools, id);
  }

  finish(turn, answer, steps, error) {
    this.db.prepare('UPDATE chat_turns SET answer=?,steps=?,error=? WHERE id=?')
      .run(answer, JSON.stringify(steps), error, turn);
  }

  image(chat, id) {
    const image = this.db.prepare('SELECT name,mime,data FROM chat_images WHERE chat=? AND id=?').get(chat, id);
    ensure(image, '找不到该对话的图片', 404);
    return image;
  }

  messages(chat) {
    return this.db.prepare(`SELECT *, (SELECT json_group_array(ticket ORDER BY ticket) FROM chat_links WHERE turn=t.id) AS tickets
      FROM chat_turns t WHERE chat=? ORDER BY id`).all(chat).map(row => {
      const { files, ...inputs } = JSON.parse(row.inputs);
      return { ...row, inputs: { ...inputs, files: files.map(f => f.name) },
        steps: JSON.parse(row.steps), cards: JSON.parse(row.cards), tickets: JSON.parse(row.tickets) };
    });
  }

  latest(chat) {
    const last = this.db.prepare('SELECT * FROM chat_turns WHERE chat=? ORDER BY id DESC LIMIT 1').get(chat);
    return { ...last, inputs: JSON.parse(last.inputs) };
  }

  batch(chat) {
    const row = this.db.prepare(`SELECT id,cards FROM chat_turns WHERE chat=? AND cards!='[]'
      ORDER BY id DESC LIMIT 1`).get(chat);
    if (!row) return;
    const tickets = this.db.prepare('SELECT ticket FROM chat_links WHERE turn=? ORDER BY ticket').all(row.id);
    return { turn: row.id, cards: JSON.parse(row.cards), tickets: tickets.map(t => t.ticket) };
  }

  draft(turn, cards) {
    this.db.prepare('UPDATE chat_turns SET cards=? WHERE id=?').run(JSON.stringify(cards), turn);
    this.db.prepare(`UPDATE chats SET title=? WHERE renamed=0
      AND id=(SELECT chat FROM chat_turns WHERE id=?)`).run(cards[0].title.slice(0, 80), turn);
  }

  publish(chat, turn, cards, creator, tx) {
    const tickets = [];
    const link = this.db.prepare('INSERT INTO chat_links(ticket,turn,suggested) VALUES(?,?,?)');
    for (const card of cards) {
      const images = card.imageIds.map(id => this.image(chat.id, id));
      const ticket = tx.create({ ...card, project: chat.project, creator, images });
      const suggested = [...card.dependsOn, ...card.after.map(n => tickets[n - 1])];
      link.run(ticket.id, turn, JSON.stringify(suggested));
      tickets.push(ticket.id);
    }
    return tickets;
  }

  change(id, action, value) {
    if (action === 'rename') this.db.prepare('UPDATE chats SET title=?,renamed=1 WHERE id=?').run(value, id);
    if (action === 'archive') this.db.prepare('UPDATE chats SET archived=? WHERE id=?').run(Number(value), id);
    if (action === 'delete') {
      rmSync(this.folder('chat-attachments', id), { recursive: true, force: true });
      this.db.prepare('DELETE FROM chats WHERE id=?').run(id);
    }
  }
}
