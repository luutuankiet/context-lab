// A tiny language server for the tests: every line containing BAD is an error.
// Speaks just enough LSP: initialize, didOpen/didChange, shutdown, exit.
// Given a log path, it also records every message and asks for configuration.
import { appendFileSync } from 'node:fs';

const log = process.argv.slice(2).find((a) => a.endsWith('.log'));
let buf = Buffer.alloc(0);
const send = (msg) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
};
const check = (uri, text) => send({
  method: 'textDocument/publishDiagnostics',
  params: {
    uri,
    diagnostics: text.split('\n').flatMap((l, i) => (l.includes('BAD') ? [{
      range: { start: { line: i, character: l.indexOf('BAD') }, end: { line: i, character: l.indexOf('BAD') + 3 } },
      severity: 1, code: 'bad', message: 'bad thing',
    }] : [])),
  },
});
process.stdin.on('data', (c) => {
  buf = Buffer.concat([buf, c]);
  for (;;) {
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    const len = Number(/Content-Length: (\d+)/.exec(buf.subarray(0, end).toString())[1]);
    if (buf.length < end + 4 + len) return;
    const msg = JSON.parse(buf.subarray(end + 4, end + 4 + len).toString());
    buf = buf.subarray(end + 4 + len);
    if (log) appendFileSync(log, `${JSON.stringify(msg)}\n`);
    if (log && msg.method === 'initialized') send({ id: 'config', method: 'workspace/configuration', params: { items: [{ section: 'ty' }, { section: 'other' }] } });
    if (msg.method === 'initialize') send({ id: msg.id, result: { capabilities: { textDocumentSync: 1 } } });
    else if (msg.method === 'shutdown') send({ id: msg.id, result: null });
    else if (msg.method === 'exit') process.exit(0);
    else if (msg.method === 'textDocument/didOpen') check(msg.params.textDocument.uri, msg.params.textDocument.text);
    else if (msg.method === 'textDocument/didChange') check(msg.params.textDocument.uri, msg.params.contentChanges[0].text);
  }
});
