import net from 'node:net';
import type { Invoice, TerminalConfig } from '../types/erp';

const ESC = 0x1b;
const GS = 0x1d;

function safeAsciiLine(text: string): string {
  // Replace non-printable/unsupported control chars while keeping clean ASCII receipt formatting
  return text.replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
}

function padPair(left: string, right: string, width = 42): string {
  const l = safeAsciiLine(left);
  const r = safeAsciiLine(right);
  const gap = Math.max(1, width - l.length - r.length);
  return `${l}${' '.repeat(gap)}${r}\n`;
}

function moneyText(minor: number, currency: string): string {
  return `${(minor / 100).toFixed(2)} ${currency}`;
}

function qrCodeCommands(data: string): Buffer {
  const payload = Buffer.from(data, 'utf8');
  const storeLen = payload.length + 3;
  const pL = storeLen & 0xff;
  const pH = (storeLen >> 8) & 0xff;

  return Buffer.concat([
    // Select QR model 2
    Buffer.from([GS, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00]),
    // Module size 5
    Buffer.from([GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, 0x05]),
    // Error correction M (49)
    Buffer.from([GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31]),
    // Store QR data
    Buffer.from([GS, 0x28, 0x6b, pL, pH, 0x31, 0x50, 0x30]),
    payload,
    // Print stored QR symbol
    Buffer.from([GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30]),
  ]);
}

export function normalizePrinterTarget(
  hostRaw: unknown,
  portRaw?: unknown
): { host: string; port: number } {
  const host = typeof hostRaw === 'string' ? hostRaw.trim() : '';
  if (!host || /[\s/@\\]/.test(host) || host.length > 253) {
    throw new Error('عنوان طابعة الشبكة (IP) غير صالح');
  }
  const port =
    portRaw === undefined || portRaw === null || portRaw === ''
      ? 9100
      : Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('منفذ الطابعة (Port) يجب أن يكون بين 1 و 65535');
  }
  return { host, port };
}

export function buildEscPosReceipt(
  invoice: Invoice,
  config: TerminalConfig,
  opts?: { openDrawer?: boolean }
): Buffer {
  const chunks: Buffer[] = [];
  const line = `${'-'.repeat(42)}\n`;
  const seller = safeAsciiLine(config.sellerNameEn || config.sellerName) || 'RAZD POS';
  const branch = safeAsciiLine(config.branchName) || config.terminalId;
  const dateStr = new Date(invoice.createdAt).toISOString().replace('T', ' ').slice(0, 16);

  // Initialize + center header
  chunks.push(Buffer.from([ESC, 0x40])); // ESC @
  chunks.push(Buffer.from([ESC, 0x61, 0x01])); // Center
  chunks.push(Buffer.from([ESC, 0x21, 0x10])); // Double height
  chunks.push(Buffer.from(`${seller}\n`, 'ascii'));
  chunks.push(Buffer.from([ESC, 0x21, 0x00])); // Normal size
  if (branch) chunks.push(Buffer.from(`${branch}\n`, 'ascii'));
  chunks.push(Buffer.from(`VAT: ${safeAsciiLine(config.vatNumber)}\n`, 'ascii'));
  chunks.push(
    Buffer.from(
      `${invoice.docType === 'CREDIT_NOTE' ? 'CREDIT NOTE' : `TAX INVOICE (${invoice.invoiceSubtype})`}\n`,
      'ascii'
    )
  );

  // Left-align metadata
  chunks.push(Buffer.from([ESC, 0x61, 0x00]));
  chunks.push(Buffer.from(line, 'ascii'));
  chunks.push(Buffer.from(padPair('Invoice:', invoice.invoiceNumber), 'ascii'));
  chunks.push(Buffer.from(padPair('Date:', dateStr), 'ascii'));
  chunks.push(Buffer.from(padPair('Order:', invoice.orderType), 'ascii'));
  chunks.push(Buffer.from(padPair('Cashier:', invoice.cashierName || '-'), 'ascii'));
  chunks.push(Buffer.from(line, 'ascii'));

  // Items
  for (const item of invoice.items) {
    const label = safeAsciiLine(item.nameEn || item.nameAr) || item.productId;
    chunks.push(
      Buffer.from(
        padPair(`${item.qty}x ${label.slice(0, 24)}`, moneyText(item.lineTotalMinor, config.currency)),
        'ascii'
      )
    );
  }

  chunks.push(Buffer.from(line, 'ascii'));
  chunks.push(Buffer.from(padPair('Subtotal:', moneyText(invoice.subtotalMinor, config.currency)), 'ascii'));
  if (invoice.discountMinor > 0) {
    chunks.push(
      Buffer.from(padPair('Discount:', `-${moneyText(invoice.discountMinor, config.currency)}`), 'ascii')
    );
  }
  chunks.push(Buffer.from(padPair('VAT:', moneyText(invoice.vatMinor, config.currency)), 'ascii'));

  // Grand total bold + double height
  chunks.push(Buffer.from([ESC, 0x21, 0x30]));
  chunks.push(Buffer.from(padPair('TOTAL:', moneyText(invoice.totalMinor, config.currency), 21), 'ascii'));
  chunks.push(Buffer.from([ESC, 0x21, 0x00]));

  for (const pay of invoice.payments) {
    chunks.push(Buffer.from(padPair(`Paid (${pay.method}):`, moneyText(pay.amountMinor, config.currency)), 'ascii'));
  }

  // QR Code + cut
  chunks.push(Buffer.from(line, 'ascii'));
  chunks.push(Buffer.from([ESC, 0x61, 0x01]));
  if (invoice.qrCodeBase64) {
    chunks.push(qrCodeCommands(invoice.qrCodeBase64));
    chunks.push(Buffer.from('\n', 'ascii'));
  }
  const footer = safeAsciiLine(config.receiptFooter);
  if (footer) chunks.push(Buffer.from(`${footer}\n`, 'ascii'));
  chunks.push(Buffer.from(`ICV #${invoice.icv}\n\n\n\n`, 'ascii'));
  chunks.push(Buffer.from([GS, 0x56, 0x42, 0x00])); // Partial cut

  if (opts?.openDrawer) {
    chunks.push(Buffer.from([ESC, 0x70, 0x00, 0x19, 0xfa])); // Kick drawer pin 2
  }

  return Buffer.concat(chunks);
}

export function buildEscPosTestPage(config: TerminalConfig): Buffer {
  const seller = safeAsciiLine(config.sellerNameEn || config.sellerName) || 'RAZD POS';
  return Buffer.concat([
    Buffer.from([ESC, 0x40]),
    Buffer.from([ESC, 0x61, 0x01]),
    Buffer.from([ESC, 0x21, 0x30]),
    Buffer.from('RAZD POS\n', 'ascii'),
    Buffer.from([ESC, 0x21, 0x00]),
    Buffer.from(`${seller}\n`, 'ascii'),
    Buffer.from(`Terminal: ${safeAsciiLine(config.terminalId)}\n`, 'ascii'),
    Buffer.from('Thermal Network Printer OK (Port 9100)\n', 'ascii'),
    Buffer.from(`${new Date().toISOString()}\n\n\n\n`, 'ascii'),
    Buffer.from([GS, 0x56, 0x42, 0x00]),
  ]);
}

export function sendToTcpPrinter(
  host: string,
  port: number,
  payload: Buffer,
  timeoutMs = 4000
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection({ host, port });

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };

    socket.setTimeout(timeoutMs);

    socket.on('timeout', () => {
      fail(new Error(`انتهت مهلة الاتصال بالطابعة ${host}:${port}`));
    });

    socket.on('error', (err) => {
      fail(new Error(`تعذر الاتصال بالطابعة ${host}:${port}: ${err.message}`));
    });

    socket.on('connect', () => {
      socket.write(payload, (writeErr) => {
        if (writeErr) {
          fail(writeErr);
          return;
        }
        socket.end(() => {
          if (settled) return;
          settled = true;
          resolve();
        });
      });
    });
  });
}
