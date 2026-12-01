"""SQLite WAL database layer with append-only immutable invoice triggers, CRM, purchasing, expenses, and hot backup."""
from __future__ import annotations

from datetime import datetime, timezone
import os
from pathlib import Path
import sqlite3

SCHEMA_SQL = """
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS terminal_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    tenant_id TEXT NOT NULL,
    terminal_id TEXT NOT NULL,
    branch_name TEXT NOT NULL,
    country TEXT NOT NULL CHECK (country IN ('KSA', 'EGY')),
    currency TEXT NOT NULL CHECK (currency IN ('SAR', 'EGP')),
    vat_bps INTEGER NOT NULL,
    vertical_mode TEXT NOT NULL CHECK (vertical_mode IN ('Retail', 'QuickCafe', 'MobileApparel')),
    seller_name TEXT NOT NULL,
    vat_number TEXT NOT NULL,
    loyalty_unit_minor INTEGER NOT NULL DEFAULT 1000,
    loyalty_point_value_minor INTEGER NOT NULL DEFAULT 100,
    license_token TEXT NOT NULL DEFAULT '',
    onboarding_done INTEGER NOT NULL DEFAULT 0,
    demo_mode INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS terminal_crypto (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    private_key_pem TEXT NOT NULL,
    public_key_der_b64 TEXT NOT NULL,
    csid_cert_pem TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('OWNER', 'MANAGER', 'CASHIER')),
    pin_hash TEXT NOT NULL,
    must_change_pin INTEGER NOT NULL DEFAULT 1,
    active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS customers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT UNIQUE NOT NULL,
    vat_number TEXT NOT NULL DEFAULT '',
    loyalty_points INTEGER NOT NULL DEFAULT 0,
    credit_balance_minor INTEGER NOT NULL DEFAULT 0,
    credit_limit_minor INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS suppliers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL DEFAULT '',
    vat_number TEXT NOT NULL DEFAULT '',
    balance_minor INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    sku TEXT UNIQUE NOT NULL,
    barcode TEXT UNIQUE,
    name_ar TEXT NOT NULL,
    name_en TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'general',
    price_minor INTEGER NOT NULL CHECK (price_minor >= 0),
    cost_minor INTEGER NOT NULL DEFAULT 0,
    stock_milli INTEGER NOT NULL DEFAULT 0,
    min_stock_milli INTEGER NOT NULL DEFAULT 5000,
    is_weighted INTEGER NOT NULL DEFAULT 0,
    unit_factor INTEGER NOT NULL DEFAULT 1,
    modifiers_json TEXT NOT NULL DEFAULT '[]',
    printer_route TEXT NOT NULL DEFAULT 'CASHIER',
    active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS product_variants (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id),
    label TEXT NOT NULL,
    serial_imei TEXT UNIQUE,
    barcode TEXT UNIQUE,
    price_minor INTEGER NOT NULL CHECK (price_minor >= 0),
    stock_milli INTEGER NOT NULL DEFAULT 1000,
    sold INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS purchase_orders (
    id TEXT PRIMARY KEY,
    supplier_id TEXT NOT NULL REFERENCES suppliers(id),
    reference TEXT NOT NULL DEFAULT '',
    total_minor INTEGER NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS purchase_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    purchase_id TEXT NOT NULL REFERENCES purchase_orders(id),
    product_id TEXT NOT NULL REFERENCES products(id),
    qty_milli INTEGER NOT NULL,
    unit_cost_minor INTEGER NOT NULL,
    line_total_minor INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS expenses (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    user_id TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS held_carts (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    items_json TEXT NOT NULL,
    customer_id TEXT,
    discount_minor INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shifts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    opened_at TEXT NOT NULL,
    closed_at TEXT,
    opening_cash_minor INTEGER NOT NULL,
    declared_cash_minor INTEGER,
    declared_card_minor INTEGER,
    declared_instapay_minor INTEGER,
    expected_cash_minor INTEGER,
    expected_card_minor INTEGER,
    expected_instapay_minor INTEGER,
    cash_variance_minor INTEGER,
    card_variance_minor INTEGER,
    instapay_variance_minor INTEGER,
    closed_by_user_id TEXT REFERENCES users(id),
    status TEXT NOT NULL CHECK (status IN ('OPEN', 'CLOSED')) DEFAULT 'OPEN'
);

CREATE TABLE IF NOT EXISTS invoices (
    id TEXT PRIMARY KEY,
    icv INTEGER UNIQUE NOT NULL,
    shift_id TEXT REFERENCES shifts(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    customer_id TEXT REFERENCES customers(id),
    doc_type TEXT NOT NULL CHECK (doc_type IN ('INVOICE', 'CREDIT_NOTE')),
    invoice_subtype TEXT NOT NULL CHECK (invoice_subtype IN ('B2C', 'B2B')) DEFAULT 'B2C',
    orig_invoice_id TEXT REFERENCES invoices(id),
    reason TEXT,
    refund_method TEXT NOT NULL DEFAULT 'CASH',
    buyer_name TEXT,
    buyer_vat TEXT,
    status TEXT NOT NULL CHECK (status IN ('FINALIZED')) DEFAULT 'FINALIZED',
    subtotal_minor INTEGER NOT NULL,
    discount_minor INTEGER NOT NULL DEFAULT 0,
    vat_minor INTEGER NOT NULL,
    total_minor INTEGER NOT NULL,
    cogs_minor INTEGER NOT NULL DEFAULT 0,
    points_earned INTEGER NOT NULL DEFAULT 0,
    points_redeemed INTEGER NOT NULL DEFAULT 0,
    prev_hash TEXT NOT NULL,
    hash TEXT NOT NULL,
    qr_code TEXT NOT NULL DEFAULT '',
    tax_payload TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    synced INTEGER NOT NULL DEFAULT 0,
    idempotency_key TEXT
);

CREATE TABLE IF NOT EXISTS invoice_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id TEXT NOT NULL REFERENCES invoices(id),
    product_id TEXT NOT NULL REFERENCES products(id),
    variant_id TEXT REFERENCES product_variants(id),
    uom_id TEXT REFERENCES product_uoms(id),
    uom_factor_milli INTEGER NOT NULL DEFAULT 1000,
    name_ar TEXT NOT NULL,
    qty_milli INTEGER NOT NULL,
    unit_price_minor INTEGER NOT NULL,
    unit_cost_minor INTEGER NOT NULL DEFAULT 0,
    line_total_minor INTEGER NOT NULL,
    serial_imei TEXT,
    notes TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS invoice_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id TEXT NOT NULL REFERENCES invoices(id),
    method TEXT NOT NULL CHECK (method IN ('CASH', 'CARD_MADA', 'INSTAPAY', 'WALLET', 'CREDIT')),
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    reference TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS tax_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id TEXT UNIQUE NOT NULL REFERENCES invoices(id),
    icv INTEGER NOT NULL,
    country TEXT NOT NULL CHECK (country IN ('KSA', 'EGY')),
    status TEXT NOT NULL CHECK (status IN ('PENDING', 'SUBMITTED', 'FAILED')) DEFAULT 'PENDING',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    submitted_at TEXT
);

CREATE TABLE IF NOT EXISTS print_jobs (
    id TEXT PRIMARY KEY,
    invoice_id TEXT NOT NULL REFERENCES invoices(id),
    target TEXT NOT NULL DEFAULT 'CASHIER',
    payload_bytes BLOB NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('PENDING', 'PENDING_RETRY', 'PRINTED')) DEFAULT 'PENDING',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    printed_at TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    details_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_invoices_shift_doc ON invoices(shift_id, doc_type);
CREATE INDEX IF NOT EXISTS idx_invoices_created_doc ON invoices(created_at, doc_type);
CREATE INDEX IF NOT EXISTS idx_invoices_orig ON invoices(orig_invoice_id);
CREATE INDEX IF NOT EXISTS idx_inv_items_inv ON invoice_items(invoice_id);
CREATE INDEX IF NOT EXISTS idx_inv_pay_inv ON invoice_payments(invoice_id);
CREATE INDEX IF NOT EXISTS idx_products_active_cat ON products(active, category);
CREATE INDEX IF NOT EXISTS idx_tax_outbox_status_icv ON tax_outbox(status, icv);
CREATE INDEX IF NOT EXISTS idx_print_jobs_status_created ON print_jobs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_shifts_user_status ON shifts(user_id, status);


CREATE TABLE IF NOT EXISTS shift_cash_movements (
    id TEXT PRIMARY KEY,
    shift_id TEXT NOT NULL REFERENCES shifts(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK (kind IN ('CASH_IN', 'CASH_OUT')),
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS coupons (
    code TEXT PRIMARY KEY,
    discount_type TEXT NOT NULL CHECK (discount_type IN ('PERCENT_BPS', 'FIXED_MINOR')),
    value INTEGER NOT NULL CHECK (value > 0),
    min_subtotal_minor INTEGER NOT NULL DEFAULT 0,
    max_uses INTEGER NOT NULL DEFAULT 0,
    used_count INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_batches (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id),
    batch_no TEXT NOT NULL,
    expiry_date TEXT NOT NULL,
    qty_milli INTEGER NOT NULL CHECK (qty_milli >= 0),
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stocktake_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    status TEXT NOT NULL CHECK (status IN ('OPEN', 'FINALIZED')) DEFAULT 'OPEN',
    notes TEXT NOT NULL DEFAULT '',
    opened_at TEXT NOT NULL,
    closed_at TEXT
);

CREATE TABLE IF NOT EXISTS stocktake_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES stocktake_sessions(id),
    product_id TEXT NOT NULL REFERENCES products(id),
    expected_milli INTEGER NOT NULL,
    counted_milli INTEGER NOT NULL,
    variance_milli INTEGER NOT NULL,
    UNIQUE(session_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_cash_mov_shift ON shift_cash_movements(shift_id);
CREATE INDEX IF NOT EXISTS idx_batches_expiry ON product_batches(expiry_date);

CREATE TABLE IF NOT EXISTS product_recipes (
    product_id TEXT NOT NULL REFERENCES products(id),
    ingredient_id TEXT NOT NULL REFERENCES products(id),
    qty_milli INTEGER NOT NULL CHECK (qty_milli > 0),
    PRIMARY KEY (product_id, ingredient_id)
);

CREATE TABLE IF NOT EXISTS kds_orders (
    id TEXT PRIMARY KEY,
    invoice_id TEXT NOT NULL REFERENCES invoices(id),
    icv INTEGER NOT NULL,
    station TEXT NOT NULL,
    items_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('PENDING', 'READY')) DEFAULT 'PENDING',
    created_at TEXT NOT NULL,
    completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_kds_status_station ON kds_orders(status, station, created_at);

DROP TRIGGER IF EXISTS trg_invoices_no_update;
CREATE TRIGGER trg_invoices_no_update
BEFORE UPDATE ON invoices
WHEN OLD.status = 'FINALIZED' AND (
    NEW.icv != OLD.icv OR
    NEW.doc_type != OLD.doc_type OR
    NEW.invoice_subtype != OLD.invoice_subtype OR
    NEW.order_type != OLD.order_type OR
    NEW.table_no != OLD.table_no OR
    NEW.subtotal_minor != OLD.subtotal_minor OR
    NEW.discount_minor != OLD.discount_minor OR
    NEW.vat_minor != OLD.vat_minor OR
    NEW.total_minor != OLD.total_minor OR
    NEW.cogs_minor != OLD.cogs_minor OR
    NEW.prev_hash != OLD.prev_hash OR
    NEW.hash != OLD.hash OR
    NEW.qr_code != OLD.qr_code OR
    NEW.tax_payload != OLD.tax_payload OR
    COALESCE(NEW.buyer_name, '') != COALESCE(OLD.buyer_name, '') OR
    COALESCE(NEW.buyer_vat, '') != COALESCE(OLD.buyer_vat, '') OR
    NEW.created_at != OLD.created_at OR
    NEW.status != OLD.status
)
BEGIN
    SELECT RAISE(ABORT, 'FINALIZED_INVOICE_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_invoices_no_delete
BEFORE DELETE ON invoices
WHEN OLD.status = 'FINALIZED'
BEGIN
    SELECT RAISE(ABORT, 'FINALIZED_INVOICE_IMMUTABLE');
END;
CREATE TABLE IF NOT EXISTS accounts (
    code TEXT PRIMARY KEY,
    name_ar TEXT NOT NULL,
    name_en TEXT NOT NULL,
    account_type TEXT NOT NULL CHECK (account_type IN ('ASSET','LIABILITY','EQUITY','REVENUE','EXPENSE'))
);

CREATE TABLE IF NOT EXISTS journal_entries (
    id TEXT PRIMARY KEY,
    ref_type TEXT NOT NULL,
    ref_id TEXT NOT NULL,
    memo TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS journal_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id TEXT NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
    account_code TEXT NOT NULL REFERENCES accounts(code),
    debit_minor INTEGER NOT NULL DEFAULT 0,
    credit_minor INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_jl_account ON journal_lines(account_code);
CREATE INDEX IF NOT EXISTS idx_je_created ON journal_entries(created_at);

CREATE TABLE IF NOT EXISTS quotations (
    id TEXT PRIMARY KEY,
    quote_no TEXT UNIQUE NOT NULL,
    customer_id TEXT,
    buyer_name TEXT NOT NULL DEFAULT '',
    buyer_vat TEXT NOT NULL DEFAULT '',
    subtotal_minor INTEGER NOT NULL DEFAULT 0,
    vat_minor INTEGER NOT NULL DEFAULT 0,
    total_minor INTEGER NOT NULL DEFAULT 0,
    items_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'SENT',
    converted_invoice_id TEXT,
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_uoms (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    name_ar TEXT NOT NULL,
    barcode TEXT NOT NULL DEFAULT '',
    factor_milli INTEGER NOT NULL,
    price_minor INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_uoms_barcode ON product_uoms(barcode);

CREATE TABLE IF NOT EXISTS stock_transfers (
    id TEXT PRIMARY KEY,
    transfer_no TEXT UNIQUE NOT NULL,
    from_branch TEXT NOT NULL,
    to_branch TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'IN_TRANSIT',
    items_json TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    received_at TEXT
);

CREATE TABLE IF NOT EXISTS ecommerce_events (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    external_order_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'APPLIED',
    created_at TEXT NOT NULL,
    UNIQUE(provider, external_order_id)
);


CREATE TABLE IF NOT EXISTS bank_reconciliations (
    id TEXT PRIMARY KEY,
    statement_date TEXT NOT NULL,
    reference TEXT NOT NULL DEFAULT '',
    bank_amount_minor INTEGER NOT NULL,
    bank_fee_minor INTEGER NOT NULL DEFAULT 0,
    matched_journal_id TEXT REFERENCES journal_entries(id),
    matched_amount_minor INTEGER,
    variance_minor INTEGER,
    status TEXT NOT NULL DEFAULT 'UNMATCHED',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS price_lists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    discount_bps INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS price_list_items (
    id TEXT PRIMARY KEY,
    price_list_id TEXT NOT NULL REFERENCES price_lists(id) ON DELETE CASCADE,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    fixed_price_minor INTEGER NOT NULL,
    min_qty_milli INTEGER NOT NULL DEFAULT 1000,
    UNIQUE(price_list_id, product_id, min_qty_milli)
);

CREATE TABLE IF NOT EXISTS promotions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    promo_type TEXT NOT NULL,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    buy_qty INTEGER NOT NULL DEFAULT 2,
    free_qty INTEGER NOT NULL DEFAULT 1,
    bundle_price_minor INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wallets (
    id TEXT PRIMARY KEY,
    code TEXT UNIQUE NOT NULL,
    wallet_type TEXT NOT NULL DEFAULT 'GIFT_CARD',
    customer_id TEXT REFERENCES customers(id),
    balance_minor INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wallet_txns (
    id TEXT PRIMARY KEY,
    wallet_id TEXT NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
    delta_minor INTEGER NOT NULL,
    reason TEXT NOT NULL,
    ref_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS staff_attendance (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    clock_in_at TEXT NOT NULL,
    clock_out_at TEXT,
    worked_minutes INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS staff_advances (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    amount_minor INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS terminal_transactions (
    id TEXT PRIMARY KEY,
    invoice_id TEXT REFERENCES invoices(id),
    request_key TEXT,
    provider TEXT NOT NULL,
    amount_minor INTEGER NOT NULL,
    rrn TEXT NOT NULL DEFAULT '',
    auth_code TEXT NOT NULL DEFAULT '',
    card_scheme TEXT NOT NULL DEFAULT '',
    masked_pan TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'PENDING',
    mode TEXT NOT NULL DEFAULT 'LIVE_TCP',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS delivery_orders (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    external_order_id TEXT NOT NULL,
    customer_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'NEW',
    total_minor INTEGER NOT NULL,
    commission_bps INTEGER NOT NULL DEFAULT 0,
    commission_minor INTEGER NOT NULL DEFAULT 0,
    items_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(provider, external_order_id)
);

CREATE TABLE IF NOT EXISTS user_sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_name TEXT NOT NULL,
    role TEXT NOT NULL,
    expires_at REAL NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_products_active_name ON products(active, name_ar);
CREATE INDEX IF NOT EXISTS idx_invoices_synced_icv ON invoices(synced, icv) WHERE synced = 0;
CREATE INDEX IF NOT EXISTS idx_delivery_orders_status_created ON delivery_orders(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_staff_att_user_in ON staff_attendance(user_id, clock_in_at);
CREATE INDEX IF NOT EXISTS idx_staff_adv_user_created ON staff_advances(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_wallet_txns_wallet ON wallet_txns(wallet_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pli_list_prod ON price_list_items(price_list_id, product_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions(expires_at);
"""



_ADDITIVE_MIGRATIONS: tuple[tuple[str, str, str], ...] = (
    ("invoices", "refund_method", "TEXT NOT NULL DEFAULT 'CASH'"),
    ("invoices", "order_type", "TEXT NOT NULL DEFAULT 'TAKEAWAY'"),
    ("invoices", "table_no", "TEXT NOT NULL DEFAULT ''"),
    ("invoices", "wht_bps", "INTEGER NOT NULL DEFAULT 0"),
    ("invoices", "wht_minor", "INTEGER NOT NULL DEFAULT 0"),
    ("shifts", "card_variance_minor", "INTEGER"),
    ("shifts", "instapay_variance_minor", "INTEGER"),
    ("shifts", "closed_by_user_id", "TEXT"),
    ("bank_reconciliations", "matched_amount_minor", "INTEGER"),
    ("bank_reconciliations", "variance_minor", "INTEGER"),
    ("invoices", "idempotency_key", "TEXT"),
    ("terminal_config", "license_token", "TEXT NOT NULL DEFAULT ''"),
    ("terminal_config", "fiscal_lock_date", "TEXT NOT NULL DEFAULT ''"),
    ("terminal_config", "company_logo", "TEXT NOT NULL DEFAULT ''"),
    ("terminal_config", "seller_phone", "TEXT NOT NULL DEFAULT ''"),
    ("terminal_config", "seller_address", "TEXT NOT NULL DEFAULT ''"),
    ("terminal_config", "cr_number", "TEXT NOT NULL DEFAULT ''"),
    ("terminal_config", "receipt_footer", "TEXT NOT NULL DEFAULT 'شكراً لتسوقكم معنا'"),
    ("terminal_config", "printer_mode", "TEXT NOT NULL DEFAULT 'AUTO'"),
    ("terminal_config", "printer_name", "TEXT NOT NULL DEFAULT ''"),
    ("terminal_config", "printer_host", "TEXT NOT NULL DEFAULT ''"),
    ("terminal_config", "printer_port", "INTEGER NOT NULL DEFAULT 9100"),
    ("terminal_config", "paper_width_mm", "INTEGER NOT NULL DEFAULT 80"),
    ("terminal_config", "auto_print", "INTEGER NOT NULL DEFAULT 1"),
    ("invoice_items", "returned_qty_milli", "INTEGER NOT NULL DEFAULT 0"),
    ("invoice_items", "discount_minor", "INTEGER NOT NULL DEFAULT 0"),
    ("invoice_items", "uom_id", "TEXT"),
    ("invoice_items", "uom_factor_milli", "INTEGER NOT NULL DEFAULT 1000"),
    ("tax_outbox", "authority_ref", "TEXT"),
    ("products", "image_data", "TEXT NOT NULL DEFAULT ''"),
    ("products", "reorder_point_milli", "INTEGER NOT NULL DEFAULT 5000"),
    ("products", "item_code_type", "TEXT NOT NULL DEFAULT 'EGS'"),
    ("users", "commission_bps", "INTEGER NOT NULL DEFAULT 0"),
    ("users", "base_salary_minor", "INTEGER NOT NULL DEFAULT 0"),
    ("users", "permissions_json", "TEXT NOT NULL DEFAULT '{}'"),
    ("users", "max_discount_bps", "INTEGER NOT NULL DEFAULT 10000"),
    ("product_variants", "price_delta_minor", "INTEGER NOT NULL DEFAULT 0"),
    ("purchase_orders", "vat_minor", "INTEGER NOT NULL DEFAULT 0"),
    ("expenses", "vat_minor", "INTEGER NOT NULL DEFAULT 0"),
    ("journal_entries", "is_opening", "INTEGER NOT NULL DEFAULT 0"),
    ("journal_lines", "cost_center", "TEXT NOT NULL DEFAULT 'MAIN'"),
    ("terminal_transactions", "request_key", "TEXT"),
    ("terminal_transactions", "mode", "TEXT NOT NULL DEFAULT 'LIVE_TCP'"),
)


def open_database(path: str | os.PathLike[str] = ":memory:") -> sqlite3.Connection:
    path_str = os.fspath(path)
    is_file_db = path_str != ":memory:" and not path_str.startswith("file::memory:")
    if is_file_db:
        Path(path_str).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path_str, timeout=5.0, check_same_thread=False)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON;")
        conn.execute("PRAGMA busy_timeout = 5000;")
        if is_file_db:
            conn.execute("PRAGMA journal_mode = WAL;")
            conn.execute("PRAGMA synchronous = NORMAL;")
            conn.execute("PRAGMA temp_store = MEMORY;")
            conn.execute("PRAGMA cache_size = -16000;")
            conn.execute("PRAGMA wal_autocheckpoint = 1000;")
    except BaseException:
        conn.close()
        raise
    return conn


def _migrate_ecommerce_event_tenant_scope(conn: sqlite3.Connection) -> None:
    """Replace the legacy global order-ID uniqueness with provider-scoped idempotency."""
    legacy_global_unique = False
    for index in conn.execute("PRAGMA index_list(ecommerce_events)").fetchall():
        if not int(index["unique"]):
            continue
        index_name = str(index["name"]).replace('"', '""')
        columns = [
            str(row["name"])
            for row in conn.execute(f'PRAGMA index_info("{index_name}")').fetchall()
        ]
        if columns == ["external_order_id"]:
            legacy_global_unique = True
            break
    if not legacy_global_unique:
        return
    conn.execute("DROP TABLE IF EXISTS ecommerce_events_provider_scope")
    conn.execute(
        """
        CREATE TABLE ecommerce_events_provider_scope (
            id TEXT PRIMARY KEY,
            provider TEXT NOT NULL,
            external_order_id TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'APPLIED',
            created_at TEXT NOT NULL,
            UNIQUE(provider, external_order_id)
        )
        """
    )
    conn.execute(
        """
        INSERT OR IGNORE INTO ecommerce_events_provider_scope
            (id, provider, external_order_id, payload_json, status, created_at)
        SELECT id, provider, external_order_id, payload_json, status, created_at
        FROM ecommerce_events ORDER BY created_at, id
        """
    )
    conn.execute("DROP TABLE ecommerce_events")
    conn.execute("ALTER TABLE ecommerce_events_provider_scope RENAME TO ecommerce_events")


def run_migrations(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA_SQL)
    # Additive column migrations for existing pre-v6 SQLite files
    table_cols: dict[str, set[str]] = {}
    with conn:
        _migrate_ecommerce_event_tenant_scope(conn)
        for table, column, definition in _ADDITIVE_MIGRATIONS:
            cols = table_cols.get(table)
            if cols is None:
                cols = {r[1] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}
                table_cols[table] = cols
            if column not in cols:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
                cols.add(column)
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_idempotency_key "
            "ON invoices(idempotency_key) WHERE idempotency_key IS NOT NULL"
        )
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_terminal_transactions_request_key "
            "ON terminal_transactions(request_key) WHERE request_key IS NOT NULL"
        )
        conn.execute(
            "UPDATE bank_reconciliations SET status = 'UNMATCHED' "
            "WHERE matched_journal_id IS NULL AND status = 'RECONCILED'"
        )


def create_hot_backup(conn: sqlite3.Connection, dest_path: str | os.PathLike[str]) -> str:
    """Safe online SQLite backup while WAL writes are active."""
    dest_str = os.fspath(dest_path)
    Path(dest_str).parent.mkdir(parents=True, exist_ok=True)
    dst = sqlite3.connect(dest_str, timeout=5.0)
    try:
        conn.backup(dst)
    finally:
        dst.close()
    return dest_str


def backup_database(db_path: str | os.PathLike[str], backup_dir: str | os.PathLike[str]) -> str:
    """Atomically back up a SQLite file under WAL mode into backup_dir."""
    db_str = os.fspath(db_path)
    src_path = Path(db_str)
    if db_str == ":memory:" or not src_path.is_file():
        raise FileNotFoundError(f"Database file not found: {db_str}")

    out_dir = Path(backup_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S_%fZ")
    dest_path = out_dir / f"{src_path.stem}_{stamp}.db"
    tmp_path = dest_path.with_suffix(".db.tmp")

    src = sqlite3.connect(str(src_path), timeout=5.0)
    try:
        src.execute("PRAGMA busy_timeout = 5000;")
        create_hot_backup(src, str(tmp_path))
        os.replace(tmp_path, dest_path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise
    finally:
        src.close()

    return str(dest_path)


def check_db_ready(conn: sqlite3.Connection) -> bool:
    try:
        row = conn.execute("SELECT 1").fetchone()
        return row is not None and row[0] == 1
    except sqlite3.Error:
        return False
