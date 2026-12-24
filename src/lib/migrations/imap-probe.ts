import net from 'node:net';
import tls from 'node:tls';
import { sanitizeHeaderString, validateSafeImapHost } from './ssrf-guard';

export interface ImapProbeResult {
  ok: boolean;
  host: string;
  port: number;
  tlsMode: 'tls' | 'starttls';
  greeting?: string;
  authenticated: boolean;
  folderCount?: number;
  inboxMessages?: number;
  error?: string;
  hint?: string;
}

function quoteImapString(val: string): string {
  const clean = sanitizeHeaderString(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${clean}"`;
}

function translateImapError(raw: string, host: string): { error: string; hint?: string } {
  const lower = raw.toLowerCase();
  if (lower.includes('application-specific password') || host.includes('mail.me.com')) {
    return {
      error: 'Authentication failed: iCloud Mail rejected the password.',
      hint: 'Generate an App-Specific Password at appleid.apple.com and use it instead of your Apple ID password.',
    };
  }
  if (host.includes('gmail.com') && (lower.includes('invalid credentials') || lower.includes('application-specific'))) {
    return {
      error: 'Google IMAP rejected the credentials.',
      hint: 'For Google Workspace, use the native Google Workspace Domain-Wide Delegation connector. For personal Gmail IMAP, enable 2FA and use a 16-character App Password.',
    };
  }
  if (host.includes('zoho') && (lower.includes('authentication failed') || lower.includes('imap'))) {
    return {
      error: 'Zoho IMAP authentication failed.',
      hint: 'Ensure IMAP access is enabled in Zoho Mail Settings → Mail Accounts, and use an App-Specific Password if 2FA is enabled.',
    };
  }
  if (lower.includes('authenticationfailed') || lower.includes('invalid credentials') || lower.includes('login failed')) {
    return {
      error: 'Invalid username or password.',
      hint: 'Double-check the email address and password/app-password. If using Master User auth, verify the master user format (user*master).',
    };
  }
  if (lower.includes('timeout') || lower.includes('etimedout')) {
    return {
      error: `Timed out connecting to ${host}.`,
      hint: 'Verify the hostname, port (993 for TLS, 143 for STARTTLS), and that the server allows inbound IMAP connections.',
    };
  }
  if (lower.includes('cert') || lower.includes('self-signed') || lower.includes('unable to verify')) {
    return {
      error: 'TLS certificate verification failed.',
      hint: 'The remote IMAP server presented an untrusted or mismatched SSL/TLS certificate.',
    };
  }
  return { error: raw || 'IMAP connection failed.' };
}

/**
 * Performs a fast, SSRF-guarded IMAP connection & authentication probe.
 */
export async function probeImapConnection(params: {
  host: string;
  port: number;
  tlsMode: 'tls' | 'starttls';
  username?: string;
  password?: string;
  masterUser?: string;
}): Promise<ImapProbeResult> {
  const safeTarget = await validateSafeImapHost(params.host, params.port);
  const tlsMode = safeTarget.port === 143 ? 'starttls' : 'tls';

  if (
    [params.username, params.password, params.masterUser].some(
      (v) => typeof v === 'string' && v.includes('\0')
    )
  ) {
    return {
      ok: false,
      host: safeTarget.host,
      port: safeTarget.port,
      tlsMode,
      authenticated: false,
      error: 'Credentials contain invalid null characters.',
    };
  }

  return new Promise<ImapProbeResult>((resolve) => {
    let settled = false;
    let socket: net.Socket | tls.TLSSocket | null = null;
    let buffer = '';
    let receivedBytes = 0;
    let stage: 'greeting' | 'starttls' | 'auth' | 'list' | 'status' | 'logout' = 'greeting';
    let greetingText = '';
    let folderCount = 0;
    let inboxMessages: number | undefined;

    const finish = (result: ImapProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket?.destroy();
      } catch {}
      resolve(result);
    };

    const timer = setTimeout(() => {
      const translated = translateImapError('Connection timed out', safeTarget.host);
      finish({
        ok: false,
        host: safeTarget.host,
        port: safeTarget.port,
        tlsMode,
        authenticated: false,
        ...translated,
      });
    }, 8000);

    const sendCommand = (cmd: string) => {
      if (socket && !socket.destroyed) {
        socket.write(`${cmd}\r\n`);
      }
    };

    const beginAuthOrDone = () => {
      const user = sanitizeHeaderString(params.username || '');
      const pass = params.password || '';
      if (!user || !pass) {
        sendCommand('A099 LOGOUT');
        finish({
          ok: true,
          host: safeTarget.host,
          port: safeTarget.port,
          tlsMode,
          greeting: greetingText,
          authenticated: false,
        });
        return;
      }

      stage = 'auth';
      const master = sanitizeHeaderString(params.masterUser || '');
      if (master) {
        const saslPayload = Buffer.from(`${user}\0${master}\0${pass}`, 'utf8').toString('base64');
        sendCommand(`A001 AUTHENTICATE PLAIN ${saslPayload}`);
      } else {
        sendCommand(`A001 LOGIN ${quoteImapString(user)} ${quoteImapString(pass)}`);
      }
    };

    const handleLines = (lines: string[]) => {
      for (const line of lines) {
        if (!line) continue;

        if (stage === 'greeting' && line.startsWith('* OK')) {
          greetingText = line.slice(5).trim();
          if (tlsMode === 'starttls') {
            stage = 'starttls';
            sendCommand('A000 STARTTLS');
          } else {
            beginAuthOrDone();
          }
          return;
        }

        if (stage === 'starttls' && line.startsWith('A000 ')) {
          if (!line.startsWith('A000 OK')) {
            finish({
              ok: false,
              host: safeTarget.host,
              port: safeTarget.port,
              tlsMode,
              authenticated: false,
              error: 'Server rejected STARTTLS upgrade.',
            });
            return;
          }
          const rawSock = socket as net.Socket;
          rawSock.removeAllListeners('data');
          buffer = '';
          const tlsSock = tls.connect({
            socket: rawSock,
            servername: safeTarget.host,
            rejectUnauthorized: true,
            minVersion: 'TLSv1.2',
          });
          socket = tlsSock;
          attachSocketHandlers(tlsSock);
          tlsSock.once('secureConnect', () => {
            beginAuthOrDone();
          });
          return;
        }

        if (stage === 'auth' && line.startsWith('A001 ')) {
          if (!line.startsWith('A001 OK')) {
            const translated = translateImapError(line.slice(5), safeTarget.host);
            finish({
              ok: false,
              host: safeTarget.host,
              port: safeTarget.port,
              tlsMode,
              greeting: greetingText,
              authenticated: false,
              ...translated,
            });
            return;
          }
          stage = 'list';
          sendCommand('A002 LIST "" "*"');
          return;
        }

        if (stage === 'list') {
          if (line.startsWith('* LIST ')) {
            folderCount++;
          } else if (line.startsWith('A002 ')) {
            stage = 'status';
            sendCommand('A003 STATUS INBOX (MESSAGES)');
            return;
          }
        }

        if (stage === 'status') {
          if (line.startsWith('* STATUS ')) {
            const match = line.match(/MESSAGES\s+(\d+)/i);
            if (match) inboxMessages = Number(match[1]);
          } else if (line.startsWith('A003 ')) {
            stage = 'logout';
            sendCommand('A004 LOGOUT');
            finish({
              ok: true,
              host: safeTarget.host,
              port: safeTarget.port,
              tlsMode,
              greeting: greetingText,
              authenticated: true,
              folderCount,
              inboxMessages,
            });
            return;
          }
        }
      }
    };

    const attachSocketHandlers = (sock: net.Socket | tls.TLSSocket) => {
      sock.on('data', (chunk: Buffer) => {
        receivedBytes += chunk.byteLength;
        if (receivedBytes > 1024 * 1024) {
          sock.destroy(new Error('IMAP probe response exceeded the size limit.'));
          return;
        }
        buffer += chunk.toString('utf8');
        const parts = buffer.split('\r\n');
        buffer = parts.pop() || '';
        handleLines(parts);
      });

      sock.on('error', (err: Error) => {
        const translated = translateImapError(err.message, safeTarget.host);
        finish({
          ok: false,
          host: safeTarget.host,
          port: safeTarget.port,
          tlsMode,
          authenticated: false,
          ...translated,
        });
      });

      sock.on('close', () => {
        if (!settled) {
          finish({
            ok: false,
            host: safeTarget.host,
            port: safeTarget.port,
            tlsMode,
            authenticated: false,
            error: 'Remote IMAP server closed the connection unexpectedly.',
          });
        }
      });
    };

    if (tlsMode === 'tls') {
      const tlsSock = tls.connect({
        host: safeTarget.resolvedIp,
        port: safeTarget.port,
        servername: safeTarget.host,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
      });
      socket = tlsSock;
      attachSocketHandlers(tlsSock);
    } else {
      const tcpSock = net.connect({
        host: safeTarget.resolvedIp,
        port: safeTarget.port,
      });
      socket = tcpSock;
      attachSocketHandlers(tcpSock);
    }
  });
}
