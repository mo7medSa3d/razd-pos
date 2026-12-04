import { computeCartTotals } from './erpEngine';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ErpStore } from './erpStore';
import { calcWeightedAverageCost, computeTrialBalance, encodeZatcaTlv } from './erpEngine';
import { buildSafeCsvWithBom, parseCsv, sanitizeCsvCell, sanitizeCsvFilename } from './exportCsv';
import { buildBarcodeBars, buildQrMatrix } from './qrSvg';
import { localizeCategory, localizeCustomerName, localizeStaffName } from './i18n';

function makeStore(): ErpStore {
  return new ErpStore({ persist: false });
}

test('Full POS sale deducts product, branchStock, and BOM raw materials and posts balanced journal', () => {
  const store = makeStore();
  const before = store.getState();
  const prodBefore = before.products.find((p) => p.id === 'p-1')!;
  const beansBefore = before.rawMaterials.find((r) => r.id === 'rm-beans')!;
  const journalsBefore = before.journalEntries.length;

  // p-1 priceMinor = 2400; qty 2 => subtotal 4800, 15% VAT = 720, grand total = 5520
  const invoice = store.finalizeSale({
    userId: 'u-owner',
    items: [{ productId: 'p-1', qty: 2 }],
    payments: [{ method: 'CASH', amountMinor: 6000 }], // 480 change
    customerId: 'c-1',
    orderType: 'TAKEAWAY',
  });

  assert.equal(invoice.docType, 'INVOICE');
  assert.equal(invoice.totalMinor, 5520);
  assert.equal(invoice.payments.length, 1);
  assert.equal(invoice.payments[0].amountMinor, 5520); // normalized from 6000

  const after = store.getState();
  const prodAfter = after.products.find((p) => p.id === 'p-1')!;
  const beansAfter = after.rawMaterials.find((r) => r.id === 'rm-beans')!;

  assert.equal(prodAfter.stockQty, prodBefore.stockQty - 2);
  assert.equal(prodAfter.branchStock?.['br-riyadh'], prodAfter.stockQty);
  assert.equal(beansAfter.stockQty, Math.round((beansBefore.stockQty - 0.04) * 1000) / 1000);
  assert.equal(after.journalEntries.length, journalsBefore + 1);

  const tb = computeTrialBalance(after.accounts, after.journalEntries);
  assert.equal(tb.isBalanced, true);
  assert.equal(tb.totalDebitMinor, tb.totalCreditMinor);
});

test('Credit note restores stock & branchStock, posts balanced reversal, and rejects duplicate credit note', () => {
  const store = makeStore();
  const stockStart = store.getState().products.find((p) => p.id === 'p-3')!.stockQty;

  const inv = store.finalizeSale({
    userId: 'u-owner',
    items: [{ productId: 'p-3', qty: 3 }],
    payments: [{ method: 'CARD_MADA', amountMinor: 5520 }],
  });

  assert.equal(store.getState().products.find((p) => p.id === 'p-3')!.stockQty, stockStart - 3);

  const cn = store.issueCreditNote({
    origInvoiceId: inv.id,
    reason: 'عميل غيّر رأيه',
    refundMethod: 'CARD_MADA',
    userId: 'u-mgr',
  });

  assert.equal(cn.docType, 'CREDIT_NOTE');
  assert.equal(cn.origInvoiceId, inv.id);
  assert.equal(cn.totalMinor, inv.totalMinor);

  const afterCn = store.getState();
  const prodAfter = afterCn.products.find((p) => p.id === 'p-3')!;
  assert.equal(prodAfter.stockQty, stockStart);
  assert.equal(prodAfter.branchStock?.['br-riyadh'], stockStart);

  const tb = computeTrialBalance(afterCn.accounts, afterCn.journalEntries);
  assert.equal(tb.isBalanced, true);

  // Duplicate credit note on the same invoice must be rejected
  assert.throws(
    () =>
      store.issueCreditNote({
        origInvoiceId: inv.id,
        reason: 'مكرر',
        userId: 'u-mgr',
      }),
    /مسبقاً/
  );
});

test('PO receiving updates stock, branchStock, Weighted Average Cost (WAC), and balanced journal', () => {
  const store = makeStore();
  const before = store.getState();
  const prodBefore = before.products.find((p) => p.id === 'p-5')!;
  const expectedWac = calcWeightedAverageCost(prodBefore.stockQty, prodBefore.costMinor, 10, 4000);

  const po = store.receivePurchaseOrder({
    supplierId: 'sup-1',
    items: [{ productId: 'p-5', qty: 10, unitCostMinor: 4000 }],
    notes: 'توريد بن جديد',
  });

  assert.equal(po.subtotalMinor, 40000);
  assert.equal(po.vatMinor, 6000);
  assert.equal(po.totalMinor, 46000);

  const after = store.getState();
  const prodAfter = after.products.find((p) => p.id === 'p-5')!;
  assert.equal(prodAfter.stockQty, prodBefore.stockQty + 10);
  assert.equal(prodAfter.branchStock?.['br-riyadh'], prodAfter.stockQty);
  assert.equal(prodAfter.costMinor, expectedWac);

  const tb = computeTrialBalance(after.accounts, after.journalEntries);
  assert.equal(tb.isBalanced, true);
});

test('Manual journal rejects unbalanced entries, unknown accounts, and NaN amounts without mutating state', () => {
  const store = makeStore();
  const beforeCount = store.getState().journalEntries.length;

  assert.throws(
    () =>
      store.postManualJournal({
        memo: 'قيد غير متوازن',
        lines: [
          { accountCode: '1010', debitMinor: 5000, creditMinor: 0 },
          { accountCode: '3010', debitMinor: 0, creditMinor: 4000 },
        ],
      }),
    /UNBALANCED_JOURNAL_ENTRY/
  );

  assert.throws(
    () =>
      store.postManualJournal({
        memo: 'حساب غير موجود',
        lines: [
          { accountCode: '9999', debitMinor: 1000, creditMinor: 0 },
          { accountCode: '1010', debitMinor: 0, creditMinor: 1000 },
        ],
      }),
    /غير موجود/
  );

  assert.throws(
    () =>
      store.postManualJournal({
        memo: 'قيمة غير صالحة',
        lines: [
          { accountCode: '1010', debitMinor: Number.NaN, creditMinor: 0 },
          { accountCode: '3010', debitMinor: 0, creditMinor: 1000 },
        ],
      }),
    /INVALID_JOURNAL_LINE/
  );

  assert.equal(store.getState().journalEntries.length, beforeCount);
});

test('Sale validation rejects empty cart, NaN/non-positive qty, duplicate cart lines exceeding stock, unknown IDs, and split payment mismatch', () => {
  const store = makeStore();
  const p6Stock = store.getState().products.find((p) => p.id === 'p-6')!.stockQty; // 7

  // Empty cart
  assert.throws(
    () => store.finalizeSale({ userId: 'u-owner', items: [], payments: [{ method: 'CASH', amountMinor: 100 }] }),
    /السلة فارغة/
  );

  // NaN / zero / negative qty
  for (const badQty of [0, -2, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    assert.throws(
      () =>
        store.finalizeSale({
          userId: 'u-owner',
          items: [{ productId: 'p-1', qty: badQty }],
          payments: [{ method: 'CASH', amountMinor: 10000 }],
        }),
      /كمية غير صالحة/
    );
  }

  // Duplicate product lines whose combined qty exceeds stock
  assert.throws(
    () =>
      store.finalizeSale({
        userId: 'u-owner',
        items: [
          { productId: 'p-6', qty: p6Stock },
          { productId: 'p-6', qty: 1 },
        ],
        payments: [{ method: 'CASH', amountMinor: 50000 }],
      }),
    /تتجاوز المخزون/
  );

  // Unknown customerId
  assert.throws(
    () =>
      store.finalizeSale({
        userId: 'u-owner',
        customerId: 'c-does-not-exist',
        items: [{ productId: 'p-1', qty: 1 }],
        payments: [{ method: 'CASH', amountMinor: 5000 }],
      }),
    /العميل غير موجود/
  );

  // Split payment underpayment
  assert.throws(
    () =>
      store.finalizeSale({
        userId: 'u-owner',
        items: [{ productId: 'p-1', qty: 1 }], // 2400 + 360 VAT = 2760
        payments: [
          { method: 'CARD_MADA', amountMinor: 1000 },
          { method: 'CASH', amountMinor: 1000 },
        ],
      }),
    /أقل من إجمالي الفاتورة/
  );

  // Split payment non-cash overpayment
  assert.throws(
    () =>
      store.finalizeSale({
        userId: 'u-owner',
        items: [{ productId: 'p-1', qty: 1 }], // 2760
        payments: [
          { method: 'CARD_MADA', amountMinor: 2000 },
          { method: 'INSTAPAY', amountMinor: 2000 },
        ],
      }),
    /يتجاوز إجمالي الفاتورة/
  );

  // Valid split payment: CARD_MADA + CASH with cash change
  const splitInv = store.finalizeSale({
    userId: 'u-owner',
    items: [{ productId: 'p-1', qty: 1 }], // 2760
    payments: [
      { method: 'CARD_MADA', amountMinor: 2000 },
      { method: 'CASH', amountMinor: 1000 }, // 240 change
    ],
  });
  assert.deepEqual(
    splitInv.payments.map((p) => [p.method, p.amountMinor]),
    [
      ['CARD_MADA', 2000],
      ['CASH', 760],
    ]
  );
});

test('RBAC, duplicate SKU/PIN/branch conflicts, stock adjustment edge cases, and getState() immutability', () => {
  const store = makeStore();

  // Unknown userId must NOT escalate to OWNER
  assert.throws(
    () =>
      store.addBranch({
        code: 'DM-01',
        nameAr: 'فرع الدمام',
        city: 'الدمام',
        type: 'STORE',
        userId: 'u-nonexistent',
      }),
    /الموظف غير موجود/
  );

  // CASHIER blocked from manager/owner action
  assert.throws(
    () =>
      store.addBranch({
        code: 'DM-01',
        nameAr: 'فرع الدمام',
        city: 'الدمام',
        type: 'STORE',
        userId: 'u-cashier',
      }),
    /صلاحية مدير/
  );

  // Duplicate PIN rejected
  assert.throws(
    () => store.addStaffUser({ name: 'موظف جديد', role: 'CASHIER', pin: '1234' }),
    /PIN مستخدم/
  );

  // Duplicate SKU conflict on product update rejected
  assert.throws(
    () => store.upsertProduct({ id: 'p-1', sku: 'COF-002', nameAr: 'تعارض', priceMinor: 2000 }),
    /SKU/
  );

  // Stock adjustment rejects NaN, zero, and negative resulting balance
  assert.throws(() => store.adjustStock({ productId: 'p-1', deltaQty: Number.NaN, reason: 'bad' }));
  assert.throws(() => store.adjustStock({ productId: 'p-1', deltaQty: 0, reason: 'zero' }));
  assert.throws(() => store.adjustStock({ productId: 'p-1', deltaQty: -99999, reason: 'over' }));

  // getState() returns a deep clone — external mutation must not affect store
  const snap = store.getState();
  const originalName = snap.products[0].nameAr;
  snap.products[0].nameAr = 'MUTATED';
  snap.products.push({ ...snap.products[0], id: 'p-fake' });
  assert.equal(store.getState().products[0].nameAr, originalName);
  assert.equal(store.getState().products.some((p) => p.id === 'p-fake'), false);
});

test('Shift lifecycle enforces single open shift, cash movements, blind close variance, and re-open', () => {
  const store = makeStore();

  // Seed already has an active shift -> opening another must fail
  assert.throws(
    () => store.openShift({ userId: 'u-owner', openingCashMinor: 50000 }),
    /وردية مفتوحة/
  );

  // Add cash movement IN (+20000) and OUT (-5000)
  store.addShiftCashMovement({ type: 'IN', amountMinor: 20000, reason: 'تغذية فكة' });
  store.addShiftCashMovement({ type: 'OUT', amountMinor: 5000, reason: 'شراء ثلج' });

  const closed = store.closeShiftBlind({
    declaredCashMinor: 120000,
    declaredCardMinor: 0,
    declaredInstapayMinor: 0,
  });
  assert.equal(closed.status, 'CLOSED');
  assert.equal(closed.cashVarianceMinor, closed.declaredCashMinor! - closed.expectedCashMinor!);
  assert.equal(store.getActiveShift(), undefined);

  // Closing again when no shift is open must fail
  assert.throws(
    () =>
      store.closeShiftBlind({
        declaredCashMinor: 0,
        declaredCardMinor: 0,
        declaredInstapayMinor: 0,
      }),
    /لا توجد وردية مفتوحة/
  );

  // Re-opening now succeeds
  const reopened = store.openShift({ userId: 'u-cashier', openingCashMinor: 50000 });
  assert.equal(reopened.status, 'OPEN');
  assert.equal(reopened.openingCashMinor, 50000);
});

test('CSV export neutralizes formula injection, escapes quotes/newlines, includes UTF-8 BOM, and sanitizes filenames', () => {
  assert.equal(sanitizeCsvCell("=cmd|'/C calc'!A0"), "'=cmd|'/C calc'!A0");
  assert.equal(sanitizeCsvCell('+1+1'), "'+1+1");
  assert.equal(sanitizeCsvCell('-2+3'), "'-2+3");
  assert.equal(sanitizeCsvCell('@SUM(A1:A2)'), "'@SUM(A1:A2)");
  assert.equal(sanitizeCsvCell('\t=1+1'), "'\t=1+1");
  assert.equal(sanitizeCsvCell('\r=1+1'), "\"'\r=1+1\"");
  assert.equal(sanitizeCsvCell('a, "b"\nc'), '"a, ""b""\nc"');

  const csv = buildSafeCsvWithBom(
    ['الاسم', 'المعادلة'],
    [['فهد الدوسري', '=HYPERLINK("http://evil")']]
  );
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('فهد الدوسري'));
  assert.ok(csv.includes("\"'=HYPERLINK(\"\"http://evil\"\")\""));

  assert.equal(sanitizeCsvFilename('../../etc/passwd'), 'passwd.csv');
  assert.equal(sanitizeCsvFilename('report:2026*.csv'), 'report_2026_.csv');
  assert.equal(sanitizeCsvFilename('   '), 'export.csv');
});

test('QR matrix, barcode bars, and i18n handle invalid/edge inputs safely', () => {
  // Real ISO/IEC 18004 sizing ignores arbitrary fake size parameter
  assert.equal(buildQrMatrix('test', 5).length, 21);
  assert.equal(buildQrMatrix('test', 999).length, 21);
  assert.equal(buildQrMatrix('test', Number.NaN).length, 21);
  assert.equal(buildQrMatrix('x'.repeat(20000), 25).length, 77); // capped at V15 (77x77)

  const barsEmpty = buildBarcodeBars('   ');
  assert.ok(barsEmpty.length > 10);
  const barsLong = buildBarcodeBars('9'.repeat(500));
  assert.equal(barsLong.length, 6 + 128 * 4 + 5);

  assert.equal(localizeStaffName('constructor', 'en'), 'constructor');
  assert.equal(localizeCategory('عام', 'en'), 'General');
  assert.equal(localizeCustomerName('عميل نقدي', 'en'), 'Walk-in Customer');
});

test('PIN hashing stores scrypt$salt$hash, verifyStaffPin validates/migrates/rejects inactive, and duplicate PIN check covers hashed & legacy PINs', () => {
  const store = makeStore();

  // Newly added staff user gets a salted scrypt hash
  const added = store.addStaffUser({ name: 'نواف الحربي', role: 'CASHIER', pin: '4829' });
  assert.match(added.pin, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.notEqual(added.pin, '4829');

  // Valid PIN verifies
  const verified = store.verifyStaffPin(added.id, '4829');
  assert.ok(verified);
  assert.equal(verified.id, added.id);

  // Wrong PIN and unknown user return null
  assert.equal(store.verifyStaffPin(added.id, '0000'), null);
  assert.equal(store.verifyStaffPin('u-does-not-exist', '4829'), null);

  // Duplicate PIN against hashed user is rejected
  assert.throws(
    () => store.addStaffUser({ name: 'موظف مكرر', role: 'CASHIER', pin: '4829' }),
    /PIN مستخدم/
  );

  // Inactive user is rejected even with correct PIN
  const internalUsers = (store as unknown as { state: { users: Array<{ id: string; active: boolean }> } }).state.users;
  internalUsers.find((u) => u.id === added.id)!.active = false;
  assert.equal(store.verifyStaffPin(added.id, '4829'), null);

  // Legacy plaintext seed PIN verifies and transparently migrates to scrypt hash
  const ownerBefore = store.getState().users.find((u) => u.id === 'u-owner')!;
  assert.equal(ownerBefore.pin, '1234');
  const ownerVerified = store.verifyStaffPin('u-owner', '1234');
  assert.ok(ownerVerified);
  assert.match(ownerVerified.pin, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  // Re-verifies cleanly after migration
  assert.ok(store.verifyStaffPin('u-owner', '1234'));
  assert.equal(store.verifyStaffPin('u-owner', '9999'), null);
});

test('holdCart and resumeHeldCart preserve item modifiers intact', () => {
  const store = makeStore();
  const mods = [
    { optionId: 'opt-lrg', nameAr: 'حجم كبير', nameEn: 'Large', priceDeltaMinor: 400 },
    { optionId: 'opt-oat', nameAr: 'حليب شوفان', nameEn: 'Oat Milk', priceDeltaMinor: 300 },
  ];

  const held = store.holdCart({
    label: 'طاولة T4',
    orderType: 'DINE_IN',
    tableNo: 'T4',
    discountMinor: 0,
    items: [
      {
        productId: 'p-1',
        qty: 2,
        lineDiscountMinor: 0,
        modifiers: mods,
        notes: 'بدون سكر',
      },
    ],
  });

  assert.deepEqual(held.items[0].modifiers, mods);
  assert.equal(held.items[0].notes, 'بدون سكر');

  const resumed = store.resumeHeldCart(held.id);
  assert.deepEqual(resumed.items[0].modifiers, mods);
  assert.equal(resumed.items[0].notes, 'بدون سكر');
  assert.equal(store.getState().heldCarts.length, 0);
});

test('ISO/IEC 18004 QR matrix satisfies finder, separator, timing, dark module, format info, and version sizing invariants', () => {
  const assertQrInvariants = (matrix: boolean[][], expectedVersion: number) => {
    const n = 21 + 4 * (expectedVersion - 1);
    assert.equal(matrix.length, n);
    for (const row of matrix) assert.equal(row.length, n);

    // 7x7 finder patterns at top-left, top-right, bottom-left
    const checkFinder = (r0: number, c0: number) => {
      for (let r = 0; r < 7; r++) {
        for (let c = 0; c < 7; c++) {
          const expected = r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
          assert.equal(matrix[r0 + r][c0 + c], expected, `Finder mismatch at (${r0 + r},${c0 + c})`);
        }
      }
    };
    checkFinder(0, 0);
    checkFinder(0, n - 7);
    checkFinder(n - 7, 0);

    // Timing patterns (row 6 and col 6 alternating dark/light)
    for (let i = 8; i < n - 8; i++) {
      assert.equal(matrix[6][i], i % 2 === 0, `Horizontal timing mismatch at col ${i}`);
      assert.equal(matrix[i][6], i % 2 === 0, `Vertical timing mismatch at row ${i}`);
    }

    // Always-dark module at (4*version + 9, 8)
    assert.equal(matrix[4 * expectedVersion + 9][8], true);

    // Format information copies match and decode to valid ECC Level L (0b01) + mask 0..7
    const readFormatCopy1 = () => {
      const coords: Array<[number, number]> = [
        [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
        [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
      ];
      return coords.reduce((acc, [r, c]) => (acc << 1) | (matrix[r][c] ? 1 : 0), 0);
    };
    const readFormatCopy2 = () => {
      const coords: Array<[number, number]> = [
        [n - 1, 8], [n - 2, 8], [n - 3, 8], [n - 4, 8], [n - 5, 8], [n - 6, 8], [n - 7, 8],
        [8, n - 8], [8, n - 7], [8, n - 6], [8, n - 5], [8, n - 4], [8, n - 3], [8, n - 2], [8, n - 1],
      ];
      return coords.reduce((acc, [r, c]) => (acc << 1) | (matrix[r][c] ? 1 : 0), 0);
    };
    const fmt1 = readFormatCopy1();
    const fmt2 = readFormatCopy2();
    assert.equal(fmt1, fmt2, 'Format info copies must match');
    const unmasked = fmt1 ^ 0x5412;
    const ecLevelBits = (unmasked >>> 13) & 0b11;
    assert.equal(ecLevelBits, 0b01, 'Format info must encode ECC Level L (01)');
  };

  // Short string -> Version 1 (21x21)
  assertQrInvariants(buildQrMatrix('RAZD-POS'), 1);

  // Real ZATCA Phase 1/2 Base64 TLV payload
  const zatcaTlv = encodeZatcaTlv({
    sellerName: 'محمصة ومقهى رَزْد المختص',
    vatNumber: '310482917400003',
    timestampIso: '2026-12-02T10:30:00Z',
    totalMinor: 11500,
    vatMinor: 1500,
  });
  const zatcaMatrix = buildQrMatrix(zatcaTlv);
  const zatcaVersion = (zatcaMatrix.length - 21) / 4 + 1;
  assert.ok(Number.isInteger(zatcaVersion) && zatcaVersion >= 4 && zatcaVersion <= 10);
  assertQrInvariants(zatcaMatrix, zatcaVersion);

  // Larger ZATCA Phase 2-length Base64 payload (~300 bytes -> Version 11+, exercises 16-bit length & version info blocks)
  const phase2Payload = zatcaTlv + 'A'.repeat(200);
  const phase2Matrix = buildQrMatrix(phase2Payload);
  const phase2Version = (phase2Matrix.length - 21) / 4 + 1;
  assert.ok(Number.isInteger(phase2Version) && phase2Version >= 10 && phase2Version <= 15);
  assertQrInvariants(phase2Matrix, phase2Version);
});

test('createBackup writes atomic PIN-redacted JSON snapshot into backupDir and cleans up tmpDir', () => {
  const store = makeStore();
  store.addStaffUser({ name: 'موظف نسخ احتياطي', role: 'CASHIER', pin: '7391' });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'razd-backup-test-'));

  try {
    const backup = store.createBackup(tmpDir);
    assert.ok(fs.existsSync(backup.filePath));
    assert.equal(path.dirname(backup.filePath), path.resolve(tmpDir));
    assert.ok(backup.bytes > 0);
    assert.ok(!Number.isNaN(Date.parse(backup.createdAt)));

    const raw = fs.readFileSync(backup.filePath, 'utf8');
    assert.equal(Buffer.byteLength(raw, 'utf8'), backup.bytes);
    const parsed = JSON.parse(raw) as { users: Array<{ pin: string }>; config: { tenantId: string } };
    assert.ok(Array.isArray(parsed.users) && parsed.users.length > 0);
    assert.equal(parsed.users.filter((u) => u.pin !== '').length, 0);
    assert.equal(parsed.config.tenantId, process.env.TENANT_ID?.trim() || 'razd-tenant-01');

    const files = fs.readdirSync(tmpDir);
    assert.equal(files.some((f) => f.endsWith('.tmp')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseCsv handles BOM, quoted commas, and escaped quotes', () => {
  const csv = '\uFEFFsku,nameAr,price\r\n"SKU-1","قهوة, ""مختصة""",18.50\nSKU-2,كرواسون,12\n';
  const rows = parseCsv(csv);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[1], ['SKU-1', 'قهوة, "مختصة"', '18.50']);
  assert.deepEqual(rows[2], ['SKU-2', 'كرواسون', '12']);
});

test('importProductsBatch, importCustomersBatch, and cleanStartStore behave safely', () => {
  const store = makeStore();
  const prodRes = store.importProductsBatch([
    { sku: 'IMP-101', nameAr: 'شاي ماتشا', priceMinor: 2200, stockQty: 15 },
    { sku: '', nameAr: 'Invalid', priceMinor: 100 },
  ]);
  assert.equal(prodRes.added, 1);
  assert.equal(prodRes.skipped, 1);
  assert.ok(store.getState().products.some((p) => p.sku === 'IMP-101'));

  const custRes = store.importCustomersBatch([
    { name: 'سارة أحمد', phone: '0551234567' },
    { name: 'ناقص', phone: '' },
  ]);
  assert.equal(custRes.added, 1);
  assert.equal(custRes.skipped, 1);
  assert.ok(store.getState().customers.some((c) => c.phone === '0551234567'));

  const cleaned = store.cleanStartStore({ sellerName: 'مقهى الاختبار', country: 'EGY' });
  assert.equal(cleaned.config.sellerName, 'مقهى الاختبار');
  assert.equal(cleaned.config.currency, 'EGP');
  assert.equal(cleaned.products.length, 0);
  assert.equal(cleaned.invoices.length, 0);
  assert.equal(cleaned.journalEntries.length, 0);
  assert.ok(cleaned.tables.every((t) => t.status === 'AVAILABLE' && !t.activeOrderLabel));
  assert.ok(cleaned.users.length > 0);
  assert.ok(cleaned.accounts.length > 0);
});

test('issueCreditNote releases dine-in table and closes active KDS ticket', () => {
  const store = makeStore();
  const inv = store.finalizeSale({
    userId: 'u-owner',
    items: [{ productId: 'p-1', qty: 1 }],
    payments: [{ method: 'CASH', amountMinor: 2760 }],
    orderType: 'DINE_IN',
    tableNo: 'T1',
  });
  const tableDuring = store.getState().tables.find((t) => t.number === 'T1');
  assert.equal(tableDuring?.status, 'OCCUPIED');
  const kdsDuring = store.getState().kdsOrders.find((k) => k.invoiceId === inv.id);
  assert.equal(kdsDuring?.status, 'NEW');

  store.issueCreditNote({ origInvoiceId: inv.id, reason: 'إلغاء الطلب', userId: 'u-owner' });
  const tableAfter = store.getState().tables.find((t) => t.number === 'T1');
  assert.equal(tableAfter?.status, 'AVAILABLE');
  assert.equal(tableAfter?.activeOrderLabel, undefined);
  const kdsAfter = store.getState().kdsOrders.find((k) => k.invoiceId === inv.id);
  assert.equal(kdsAfter?.status, 'SERVED');
});

test('issueCreditNote reverses customer loyalty points, lifetime spend, visits, and BOM raw materials', () => {
  const store = new ErpStore({ persist: false });
  const before = store.getState();
  const prodWithRecipe = before.products.find((p) => p.recipe && p.recipe.length > 0 && p.stockQty >= 2);
  assert.ok(prodWithRecipe);
  const ing = prodWithRecipe.recipe![0];
  const rawBefore = before.rawMaterials.find((r) => r.id === ing.rawMaterialId)!.stockQty;
  const cust = before.customers[0];
  const pointsBefore = cust.loyaltyPoints;
  const spentBefore = cust.totalSpentMinor;
  const visitsBefore = cust.visitsCount;

  const totals = computeCartTotals({
    items: [{ qty: 2, unitPriceMinor: prodWithRecipe.priceMinor }],
    vatBps: before.config.vatBps,
  });
  const sale = store.finalizeSale({
    userId: 'u-owner',
    customerId: cust.id,
    items: [{ productId: prodWithRecipe.id, qty: 2 }],
    payments: [{ method: 'CASH', amountMinor: totals.grandTotalMinor }],
  });

  const afterSale = store.getState();
  const rawAfterSale = afterSale.rawMaterials.find((r) => r.id === ing.rawMaterialId)!.stockQty;
  assert.ok(rawAfterSale < rawBefore);

  store.issueCreditNote({
    origInvoiceId: sale.id,
    reason: 'عميل غيّر رأيه',
    refundMethod: 'CASH',
    userId: 'u-owner',
  });

  const afterReturn = store.getState();
  const rawAfterReturn = afterReturn.rawMaterials.find((r) => r.id === ing.rawMaterialId)!.stockQty;
  const custAfterReturn = afterReturn.customers.find((c) => c.id === cust.id)!;
  assert.equal(rawAfterReturn, rawBefore);
  assert.equal(custAfterReturn.loyaltyPoints, pointsBefore);
  assert.equal(custAfterReturn.totalSpentMinor, spentBefore);
  assert.equal(custAfterReturn.visitsCount, visitsBefore);
});

test('switchBranch sets uninitialized branch stock to 0 instead of duplicating previous branch stock', () => {
  const store = new ErpStore({ persist: false });
  const newBr = store.addBranch({
    code: 'DMM-01',
    nameAr: 'فرع الدمام',
    city: 'الدمام',
    type: 'STORE',
    userId: 'u-owner',
  });
  const prod = store.upsertProduct({
    sku: 'TEST-BR-01',
    nameAr: 'منتج اختبار فروع',
    priceMinor: 2500,
    stockQty: 15,
  });
  store.switchBranch(newBr.id, 'u-owner');
  const switchedProd = store.getState().products.find((p) => p.id === prod.id)!;
  assert.equal(switchedProd.stockQty, 0);
});

test('toggleProductActive, toggleStaffActive, and cleanStartStore attendance reset work safely', () => {
  const store = new ErpStore({ persist: false });
  const prod = store.getState().products[0];
  const archived = store.toggleProductActive(prod.id, 'u-owner');
  assert.equal(archived.active, false);
  const restored = store.toggleProductActive(prod.id, 'u-owner');
  assert.equal(restored.active, true);

  // Cannot deactivate the only active OWNER
  assert.throws(() => store.toggleStaffActive('u-owner', 'u-owner'), /المالك الوحيد/);
  const cashier = store.getState().users.find((u) => u.role === 'CASHIER')!;
  const disabled = store.toggleStaffActive(cashier.id, 'u-owner');
  assert.equal(disabled.active, false);
  assert.equal(store.verifyStaffPin(cashier.id, '3333'), null);

  // Clock in owner then cleanStartStore should clear clockedInAt
  store.toggleClockInOut('u-owner');
  const cleaned = store.cleanStartStore();
  assert.equal(cleaned.users.every((u) => u.clockedInAt === undefined), true);
});
