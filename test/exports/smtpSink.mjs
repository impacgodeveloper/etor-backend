// A minimal SMTP server for tests: records every message it receives, sends nothing anywhere.
import net from "node:net";

export const startSmtpSink = () => new Promise((resolve) => {
  const messages = [];
  const server = net.createServer((sock) => {
    let mode = "cmd", buf = "", mail = { to: [] };
    sock.write("220 sink ESMTP\r\n");
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      for (;;) {
        if (mode === "data") {
          const end = buf.indexOf("\r\n.\r\n");
          if (end < 0) return;
          messages.push({ ...mail, raw: buf.slice(0, end) });
          buf = buf.slice(end + 5); mail = { to: [] }; mode = "cmd";
          sock.write("250 queued\r\n");
          continue;
        }
        const i = buf.indexOf("\r\n");
        if (i < 0) return;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (/^EHLO/i.test(line)) sock.write("250-sink\r\n250 AUTH PLAIN LOGIN\r\n");
        else if (/^AUTH/i.test(line)) sock.write("235 ok\r\n");
        else if (/^MAIL FROM/i.test(line)) { mail.from = line; sock.write("250 ok\r\n"); }
        else if (/^RCPT TO/i.test(line)) { mail.to.push(line.replace(/^RCPT TO:\s*<?|>?\s*$/gi, "")); sock.write("250 ok\r\n"); }
        else if (/^DATA/i.test(line)) { mode = "data"; sock.write("354 go\r\n"); }
        else if (/^QUIT/i.test(line)) { sock.write("221 bye\r\n"); sock.end(); return; }
        else sock.write("250 ok\r\n");
      }
    });
    sock.on("error", () => {});
  });
  server.listen(0, "127.0.0.1", () => resolve({ messages, port: server.address().port, close: () => new Promise((r) => server.close(r)) }));
});

// Decode quoted-printable soft breaks / escapes so assertions can read the text body.
export const unqp = (t) => t.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
