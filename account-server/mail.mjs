import { connect } from 'node:tls';

// A deliberately small SMTP client over implicit TLS (smtp.qq.com:465, 163, etc).
// The image is built without npm, so this speaks the protocol directly instead of
// pulling in a mail library. Only what a verification code needs: AUTH LOGIN,
// one UTF-8 plain-text body, one recipient.
const CRLF = '\r\n';
const base64 = value => Buffer.from(value, 'utf8').toString('base64');

function encodeHeader(value) {
  // Non-ASCII subjects must be RFC 2047 encoded or the mailbox will mangle them.
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${base64(value)}?=`;
}

export function buildMessage({ from, to, subject, text, date = new Date() }) {
  const head = [
    `Date: ${date.toUTCString()}`,
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${encodeHeader(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    'Auto-Submitted: auto-generated',
  ].join(CRLF);
  const body = base64(text).replace(/(.{76})/g, `$1${CRLF}`);
  return `${head}${CRLF}${CRLF}${body}${CRLF}`;
}

// Reads one complete SMTP reply out of `buffer`. A reply is one line "NNN text"
// or several lines "NNN-..." terminated by one "NNN ...". Returns null until a
// full reply has arrived.
function takeReply(buffer) {
  let offset = 0;
  for (;;) {
    const eol = buffer.indexOf(CRLF, offset);
    if (eol < 0) return null;
    const line = buffer.slice(offset, eol);
    if (/^\d{3} /.test(line)) {
      return { reply: buffer.slice(0, eol).split(CRLF), rest: buffer.slice(eol + 2) };
    }
    offset = eol + 2;
  }
}

export function openMailer({ host, port = 465, user, pass, from, timeoutMs = 20_000, debug } = {}) {
  if (!host || !user || !pass || !from) return null;

  return {
    async send({ to, subject, text }) {
      const socket = connect({ host, port, servername: host });
      socket.setTimeout(timeoutMs);
      let buffer = '';
      let pending = null;
      let step = '连接';
      let settled = false;

      const fail = error => {
        if (settled) return;
        settled = true;
        pending?.reject(Object.assign(error, { step }));
        pending = null;
        socket.destroy();
      };
      const pump = () => {
        const taken = takeReply(buffer);
        if (!taken || !pending) return;
        buffer = taken.rest;
        debug?.('S:', taken.reply.join(' | '));
        const reply = taken.reply.join('\n');
        const waiter = pending;
        pending = null;
        waiter.resolve(reply);
      };
      socket.on('data', chunk => { buffer += chunk.toString('utf8'); pump(); });
      socket.on('error', error => fail(error));
      socket.on('timeout', () => fail(new Error('邮件服务器响应超时')));
      socket.on('close', () => fail(new Error('邮件服务器提前断开连接')));

      const next = name => new Promise((resolve, reject) => {
        step = name;
        pending = { resolve, reject };
        pump();
      });
      const expect = async (name, code) => {
        const reply = await next(name);
        if (reply.slice(0, 3) !== code) throw Object.assign(new Error(`邮件服务器在「${name}」返回 ${reply.slice(0, 3)}`), { status: reply.slice(0, 3) });
        return reply;
      };
      const write = line => { debug?.('C:', line.startsWith(base64(user)) || line.startsWith(base64(pass)) ? '***' : line); socket.write(line + CRLF); };

      try {
        await expect('连接', '220');
        write(`EHLO ${host}`);
        await expect('EHLO', '250');
        write('AUTH LOGIN');
        await expect('AUTH', '334');
        write(base64(user));
        await expect('用户名', '334');
        write(base64(pass));
        await expect('登录', '235');
        write(`MAIL FROM:<${from}>`);
        await expect('发件人', '250');
        write(`RCPT TO:<${to}>`);
        await expect('收件人', '250');
        write('DATA');
        await expect('DATA', '354');
        socket.write(buildMessage({ from, to, subject, text }));
        write('.');
        await expect('投递', '250');
        settled = true;
        write('QUIT');
        return { ok: true };
      } catch (error) {
        if (typeof error.step !== 'string') error.step = step;
        throw error;
      } finally {
        setTimeout(() => socket.destroy(), 100).unref?.();
        socket.end();
      }
    },
  };
}
