/**
 * ZTTeam: Bộ chuyển tiếp proxy cục bộ cho Chrome Muse US.
 * Chrome không nhận user:pass trong --proxy-server, nên Chrome nối vào 127.0.0.1:<listen>,
 * script này tự gắn Proxy-Authorization rồi chuyển lên proxy HTTP thật.
 *
 * Cách dùng: node scripts/ztteam_proxy_forwarder.js --listen=18801 --upstream=http://user:pass@1.2.3.4:5678
 */
const net = require('net');

const args = process.argv.slice(2);
const getArg = (name) => {
  const a = args.find(x => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : '';
};

const listenPort = Number(getArg('listen'));
const upstreamRaw = getArg('upstream');
if (!listenPort || !upstreamRaw) {
  console.error('Thiếu tham số: --listen=<port> --upstream=http://user:pass@host:port');
  process.exit(1);
}

const upstream = new URL(upstreamRaw.includes('://') ? upstreamRaw : `http://${upstreamRaw}`);
const upHost = upstream.hostname;
const upPort = Number(upstream.port || 80);
const user = decodeURIComponent(upstream.username || '');
const pass = decodeURIComponent(upstream.password || '');
const authHeader = user ? `Proxy-Authorization: Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}\r\n` : '';

const server = net.createServer((client) => {
  let buffered = Buffer.alloc(0);
  let upstreamSocket = null;

  const onData = (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    const headEnd = buffered.indexOf('\r\n\r\n');
    if (headEnd === -1) {
      if (buffered.length > 64 * 1024) client.destroy();
      return;
    }
    client.removeListener('data', onData);

    const head = buffered.slice(0, headEnd).toString('latin1');
    const rest = buffered.slice(headEnd + 4);
    const lines = head.split('\r\n');
    const requestLine = lines.shift();
    const isConnect = /^CONNECT\s/i.test(requestLine);

    /** Bỏ header auth/keep-alive cũ; với HTTP thường ép Connection: close để mọi request đều được gắn auth */
    const kept = lines.filter(l => !/^(proxy-authorization|proxy-connection|connection):/i.test(l));
    if (!isConnect) kept.push('Connection: close');
    const newHead = `${requestLine}\r\n${kept.map(l => `${l}\r\n`).join('')}${authHeader}\r\n`;

    upstreamSocket = net.connect(upPort, upHost, () => {
      upstreamSocket.write(newHead, 'latin1');
      if (rest.length) upstreamSocket.write(rest);
      client.pipe(upstreamSocket);
      upstreamSocket.pipe(client);
    });
    upstreamSocket.setNoDelay(true);
    upstreamSocket.on('error', () => client.destroy());
    upstreamSocket.on('close', () => client.destroy());
  };

  client.setNoDelay(true);
  client.on('data', onData);
  client.on('error', () => upstreamSocket && upstreamSocket.destroy());
  client.on('close', () => upstreamSocket && upstreamSocket.destroy());
});

server.on('error', (err) => {
  console.error(`Không mở được cổng 127.0.0.1:${listenPort}: ${err.message}`);
  process.exit(1);
});

server.listen(listenPort, '127.0.0.1', () => {
  console.log(`[Proxy US] 127.0.0.1:${listenPort} -> ${upHost}:${upPort} (đang chạy, KHÔNG tắt cửa sổ này khi dùng Chrome)`);
});
