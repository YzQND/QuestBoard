// The provider launches this small stdio relay. The board process retains all
// callbacks and state. Never put the private connection details in argv or logs.
import { connect } from 'node:net';
import { authenticate } from './bridge.mjs';

const { QUESTBOARD_BRIDGE_PORT: port, QUESTBOARD_BRIDGE_KEY: key } = process.env;
if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535 || !/^[0-9a-f]{128}$/.test(key)) process.exit(1);
const socket = connect({ host: '127.0.0.1', port: Number(port) });
let ready = false;
socket.on('error', () => socket.destroy());
socket.once('close', () => {
  if (!ready) process.exitCode = 1;
  process.stdin.destroy();
});
process.stdin.on('error', () => socket.destroy());
process.stdout.on('error', () => socket.destroy());
authenticate(socket, key, false, () => {
  ready = true;
  process.stdin.pipe(socket).pipe(process.stdout);
});
