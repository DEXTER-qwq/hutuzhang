"""SQLite storage layer for 糊涂账.

Local-first: one SQLite file under
~/Library/Application Support/hutuzhang/hutuzhang.db
"""

from __future__ import annotations

import os
import queue
import sqlite3
import threading
import time
from pathlib import Path

APP_SUPPORT = Path(
    os.environ.get("HUTUZHANG_HOME")
    or os.environ.get("JINGZHI_HOME")
    or (Path.home() / "Library" / "Application Support" / "hutuzhang")
)
DB_PATH = APP_SUPPORT / "hutuzhang.db"
LEGACY_DB = Path.home() / "Library" / "Application Support" / "JingZhi" / "jingzhi.db"

_MIGRATED = False
_MIGRATE_LOCK = threading.Lock()
_ENSURED_DIRS: set[str] = set()

# Bounded LIFO connection pool: keeps 1-2 hot connections warm (preserving SQLite
# page cache) without ever leaking FDs when anyio rotates worker threads.
_POOL_MAX = 8
_POOL_LOCK = threading.Lock()
_POOL: queue.LifoQueue[tuple[str, sqlite3.Connection]] = queue.LifoQueue(maxsize=_POOL_MAX)
_POOL_GENERATION = 0

# Monotonic data version bumped on every write for O(1) frontend SWR cache invalidation.
_VERSION_LOCK = threading.Lock()
_DATA_VERSION = 1

ROLLUPS_VERSION = "1"


def get_data_version() -> int:
    return _DATA_VERSION


def bump_data_version() -> int:
    global _DATA_VERSION
    with _VERSION_LOCK:
        _DATA_VERSION += 1
        return _DATA_VERSION


def _legacy_paths() -> list[Path]:
    paths = [APP_SUPPORT / "jingzhi.db"]
    if not (os.environ.get("HUTUZHANG_HOME") or os.environ.get("JINGZHI_HOME")):
        paths.append(LEGACY_DB)
    seen, out = set(), []
    for p in paths:
        if p not in seen:
            seen.add(p)
            out.append(p)
    return out


def _ensure_db() -> None:
    """Move the old JingZhi database into the hutuzhang path once."""
    global _MIGRATED
    if _MIGRATED:
        return
    with _MIGRATE_LOCK:
        if _MIGRATED:
            return
        _MIGRATED = True
        if DB_PATH.exists():
            return
        old = next((p for p in _legacy_paths() if p.exists()), None)
        if not old:
            return
        APP_SUPPORT.mkdir(parents=True, exist_ok=True)
        tmp = APP_SUPPORT / ".hutuzhang-migrating.db"
        tmp.unlink(missing_ok=True)
        try:
            src = sqlite3.connect(str(old), timeout=5)
            dst = sqlite3.connect(str(tmp))
            try:
                src.backup(dst)
            finally:
                dst.close()
                src.close()
            os.replace(tmp, DB_PATH)
            print(f"[db] migrated {old} -> {DB_PATH}")
        except (sqlite3.Error, OSError) as exc:
            tmp.unlink(missing_ok=True)
            print(f"[db] migration failed ({exc}); starting with a new database, old file kept at {old}")


SCHEMA = """
CREATE TABLE IF NOT EXISTS categories (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id INTEGER REFERENCES categories(id) ON DELETE CASCADE,
    name      TEXT    NOT NULL,
    icon      TEXT    NOT NULL DEFAULT '',
    color     TEXT    NOT NULL DEFAULT '',
    sort      INTEGER NOT NULL DEFAULT 0,
    archived  INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_name
    ON categories(COALESCE(parent_id, 0), name);

CREATE TABLE IF NOT EXISTS accounts (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT    NOT NULL UNIQUE,
    kind          TEXT    NOT NULL DEFAULT 'other',
    type          TEXT    NOT NULL DEFAULT 'asset'
                  CHECK (type IN ('asset', 'investment', 'liability')),
    opening_cents INTEGER NOT NULL DEFAULT 0,
    color         TEXT    NOT NULL DEFAULT '',
    sort          INTEGER NOT NULL DEFAULT 0,
    archived      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS claims (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    title         TEXT    NOT NULL DEFAULT '',
    project       TEXT    NOT NULL DEFAULT '',
    status        TEXT    NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft', 'submitted', 'reimbursed')),
    submitted_at  TEXT,
    reimbursed_at TEXT,
    note          TEXT    NOT NULL DEFAULT '',
    created_at    TEXT    NOT NULL,
    updated_at    TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS entries (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    kind           TEXT    NOT NULL DEFAULT 'expense'
                   CHECK (kind IN ('expense', 'income')),
    occurred_at    TEXT    NOT NULL,
    amount_cents   INTEGER NOT NULL CHECK (amount_cents >= 0),
    category_id    INTEGER REFERENCES categories(id) ON DELETE SET NULL,
    account_id     INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    note           TEXT    NOT NULL DEFAULT '',
    usage          TEXT    NOT NULL DEFAULT 'personal'
                   CHECK (usage IN ('personal', 'work')),
    claim_id       INTEGER REFERENCES claims(id) ON DELETE SET NULL,
    project        TEXT    NOT NULL DEFAULT '',
    invoice        TEXT    NOT NULL DEFAULT 'none'
                   CHECK (invoice IN ('none', 'have', 'submitted')),
    invoice_no     TEXT    NOT NULL DEFAULT '',
    refund_cents   INTEGER NOT NULL DEFAULT 0,
    exclude_stats  INTEGER NOT NULL DEFAULT 0,
    exclude_daily  INTEGER NOT NULL DEFAULT 0,
    exclude_budget INTEGER NOT NULL DEFAULT 0,
    source         TEXT    NOT NULL DEFAULT 'manual',
    import_batch   TEXT,
    external_id    TEXT,
    created_at     TEXT    NOT NULL,
    updated_at     TEXT    NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_external
    ON entries(external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_entries_date     ON entries(occurred_at);
CREATE INDEX IF NOT EXISTS idx_entries_claim    ON entries(claim_id);
CREATE INDEX IF NOT EXISTS idx_entries_category ON entries(category_id);

CREATE TABLE IF NOT EXISTS transfers (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    date            TEXT    NOT NULL,
    from_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    to_account_id   INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
    note            TEXT    NOT NULL DEFAULT '',
    created_at      TEXT    NOT NULL,
    updated_at      TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transfers_date ON transfers(date);

CREATE TABLE IF NOT EXISTS budgets (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    category_id  INTEGER REFERENCES categories(id) ON DELETE CASCADE,
    amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
    created_at   TEXT    NOT NULL,
    updated_at   TEXT    NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_budgets_cat
    ON budgets(COALESCE(category_id, 0));

CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS import_batches (
    id             TEXT PRIMARY KEY,
    source         TEXT NOT NULL DEFAULT '',
    filename       TEXT NOT NULL DEFAULT '',
    imported       INTEGER NOT NULL DEFAULT 0,
    skipped        INTEGER NOT NULL DEFAULT 0,
    refunds        INTEGER NOT NULL DEFAULT 0,
    refunded_cents INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS import_refunds (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id     TEXT NOT NULL,
    entry_id     INTEGER NOT NULL,
    amount_cents INTEGER NOT NULL,
    old_note     TEXT NOT NULL DEFAULT '',
    external_id  TEXT UNIQUE,
    created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_import_refunds_batch ON import_refunds(batch_id);
CREATE INDEX IF NOT EXISTS idx_import_refunds_entry ON import_refunds(entry_id);

-- O(1) materialized rollup tables maintained atomically by triggers (< 30 KB for 50k rows)
CREATE TABLE IF NOT EXISTS account_rollups (
    account_id  INTEGER PRIMARY KEY,
    flow_cents  INTEGER NOT NULL DEFAULT 0,
    entry_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS monthly_account_deltas (
    month       TEXT    NOT NULL,
    account_id  INTEGER NOT NULL,
    delta_cents INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (month, account_id)
);

CREATE TABLE IF NOT EXISTS monthly_summary (
    month          TEXT    PRIMARY KEY,
    entry_count    INTEGER NOT NULL DEFAULT 0,
    personal_cents INTEGER NOT NULL DEFAULT 0,
    personal_count INTEGER NOT NULL DEFAULT 0,
    nobudget_cents INTEGER NOT NULL DEFAULT 0,
    nobudget_count INTEGER NOT NULL DEFAULT 0,
    fixed_cents    INTEGER NOT NULL DEFAULT 0,
    fixed_count    INTEGER NOT NULL DEFAULT 0,
    work_cents     INTEGER NOT NULL DEFAULT 0,
    work_count     INTEGER NOT NULL DEFAULT 0,
    income_cents   INTEGER NOT NULL DEFAULT 0,
    expense_cents  INTEGER NOT NULL DEFAULT 0
);
"""

PERF_INDEXES = """
DROP INDEX IF EXISTS idx_entries_usage;
CREATE INDEX IF NOT EXISTS idx_entries_occurred_id
    ON entries(occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_entries_usage_date
    ON entries(usage, occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_entries_account_date
    ON entries(account_id, occurred_at, kind, amount_cents);
CREATE INDEX IF NOT EXISTS idx_entries_stats_cover
    ON entries(occurred_at, kind, usage, exclude_stats, exclude_daily, exclude_budget, amount_cents, category_id, account_id);
CREATE INDEX IF NOT EXISTS idx_entries_kind_date_cover
    ON entries(kind, occurred_at, usage, exclude_stats, exclude_daily, exclude_budget, amount_cents, category_id);
DROP INDEX IF EXISTS idx_entries_kind_usage_cover;
CREATE INDEX IF NOT EXISTS idx_entries_project
    ON entries(project) WHERE project != '';
CREATE INDEX IF NOT EXISTS idx_transfers_from
    ON transfers(from_account_id, date, amount_cents);
CREATE INDEX IF NOT EXISTS idx_transfers_to
    ON transfers(to_account_id, date, amount_cents);
"""

# Atomic SQLite triggers keeping account_rollups, monthly_account_deltas, and monthly_summary
# 100% consistent across INSERT, UPDATE, DELETE, bulk edits, imports, refunds, and undos.
ROLLUP_TRIGGERS = """
DROP TRIGGER IF EXISTS trg_entries_ai_rollup;
DROP TRIGGER IF EXISTS trg_entries_ad_rollup;
DROP TRIGGER IF EXISTS trg_entries_au_rollup;
DROP TRIGGER IF EXISTS trg_transfers_ai_rollup;
DROP TRIGGER IF EXISTS trg_transfers_ad_rollup;
DROP TRIGGER IF EXISTS trg_transfers_au_rollup;
DROP TRIGGER IF EXISTS trg_accounts_ad_rollup;

CREATE TRIGGER trg_entries_ai_rollup AFTER INSERT ON entries
BEGIN
    -- 1) account_rollups
    INSERT INTO account_rollups(account_id, flow_cents, entry_count)
    SELECT NEW.account_id,
           CASE WHEN NEW.kind='income' THEN NEW.amount_cents ELSE -NEW.amount_cents END,
           1
    WHERE NEW.account_id IS NOT NULL
    ON CONFLICT(account_id) DO UPDATE SET
        flow_cents  = flow_cents + excluded.flow_cents,
        entry_count = entry_count + 1;

    -- 2) monthly_account_deltas
    INSERT INTO monthly_account_deltas(month, account_id, delta_cents)
    SELECT substr(NEW.occurred_at, 1, 7),
           NEW.account_id,
           CASE WHEN NEW.kind='income' THEN NEW.amount_cents ELSE -NEW.amount_cents END
    WHERE NEW.account_id IS NOT NULL
    ON CONFLICT(month, account_id) DO UPDATE SET
        delta_cents = delta_cents + excluded.delta_cents;

    -- 3) monthly_summary
    INSERT INTO monthly_summary(
        month, entry_count,
        personal_cents, personal_count,
        nobudget_cents, nobudget_count,
        fixed_cents, fixed_count,
        work_cents, work_count,
        income_cents, expense_cents
    ) VALUES (
        substr(NEW.occurred_at, 1, 7),
        1,
        CASE WHEN NEW.kind='expense' AND NEW.usage='personal' AND NEW.exclude_stats=0 AND NEW.exclude_daily=0 AND NEW.exclude_budget=0 THEN NEW.amount_cents ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.usage='personal' AND NEW.exclude_stats=0 AND NEW.exclude_daily=0 AND NEW.exclude_budget=0 THEN 1 ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.usage='personal' AND NEW.exclude_stats=0 AND NEW.exclude_daily=0 AND NEW.exclude_budget=1 THEN NEW.amount_cents ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.usage='personal' AND NEW.exclude_stats=0 AND NEW.exclude_daily=0 AND NEW.exclude_budget=1 THEN 1 ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.usage='personal' AND NEW.exclude_stats=0 AND NEW.exclude_daily=1 THEN NEW.amount_cents ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.usage='personal' AND NEW.exclude_stats=0 AND NEW.exclude_daily=1 THEN 1 ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.usage='work' AND NEW.exclude_stats=0 THEN NEW.amount_cents ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.usage='work' AND NEW.exclude_stats=0 THEN 1 ELSE 0 END,
        CASE WHEN NEW.kind='income' AND NEW.exclude_stats=0 THEN NEW.amount_cents ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.exclude_stats=0 THEN NEW.amount_cents ELSE 0 END
    )
    ON CONFLICT(month) DO UPDATE SET
        entry_count    = entry_count + 1,
        personal_cents = personal_cents + excluded.personal_cents,
        personal_count = personal_count + excluded.personal_count,
        nobudget_cents = nobudget_cents + excluded.nobudget_cents,
        nobudget_count = nobudget_count + excluded.nobudget_count,
        fixed_cents    = fixed_cents + excluded.fixed_cents,
        fixed_count    = fixed_count + excluded.fixed_count,
        work_cents     = work_cents + excluded.work_cents,
        work_count     = work_count + excluded.work_count,
        income_cents   = income_cents + excluded.income_cents,
        expense_cents  = expense_cents + excluded.expense_cents;
END;

CREATE TRIGGER trg_entries_ad_rollup AFTER DELETE ON entries
BEGIN
    UPDATE account_rollups
    SET flow_cents  = flow_cents - (CASE WHEN OLD.kind='income' THEN OLD.amount_cents ELSE -OLD.amount_cents END),
        entry_count = entry_count - 1
    WHERE OLD.account_id IS NOT NULL AND account_id = OLD.account_id;

    UPDATE monthly_account_deltas
    SET delta_cents = delta_cents - (CASE WHEN OLD.kind='income' THEN OLD.amount_cents ELSE -OLD.amount_cents END)
    WHERE OLD.account_id IS NOT NULL
      AND month = substr(OLD.occurred_at, 1, 7)
      AND account_id = OLD.account_id;

    UPDATE monthly_summary SET
        entry_count    = entry_count - 1,
        personal_cents = personal_cents - (CASE WHEN OLD.kind='expense' AND OLD.usage='personal' AND OLD.exclude_stats=0 AND OLD.exclude_daily=0 AND OLD.exclude_budget=0 THEN OLD.amount_cents ELSE 0 END),
        personal_count = personal_count - (CASE WHEN OLD.kind='expense' AND OLD.usage='personal' AND OLD.exclude_stats=0 AND OLD.exclude_daily=0 AND OLD.exclude_budget=0 THEN 1 ELSE 0 END),
        nobudget_cents = nobudget_cents - (CASE WHEN OLD.kind='expense' AND OLD.usage='personal' AND OLD.exclude_stats=0 AND OLD.exclude_daily=0 AND OLD.exclude_budget=1 THEN OLD.amount_cents ELSE 0 END),
        nobudget_count = nobudget_count - (CASE WHEN OLD.kind='expense' AND OLD.usage='personal' AND OLD.exclude_stats=0 AND OLD.exclude_daily=0 AND OLD.exclude_budget=1 THEN 1 ELSE 0 END),
        fixed_cents    = fixed_cents - (CASE WHEN OLD.kind='expense' AND OLD.usage='personal' AND OLD.exclude_stats=0 AND OLD.exclude_daily=1 THEN OLD.amount_cents ELSE 0 END),
        fixed_count    = fixed_count - (CASE WHEN OLD.kind='expense' AND OLD.usage='personal' AND OLD.exclude_stats=0 AND OLD.exclude_daily=1 THEN 1 ELSE 0 END),
        work_cents     = work_cents - (CASE WHEN OLD.kind='expense' AND OLD.usage='work' AND OLD.exclude_stats=0 THEN OLD.amount_cents ELSE 0 END),
        work_count     = work_count - (CASE WHEN OLD.kind='expense' AND OLD.usage='work' AND OLD.exclude_stats=0 THEN 1 ELSE 0 END),
        income_cents   = income_cents - (CASE WHEN OLD.kind='income' AND OLD.exclude_stats=0 THEN OLD.amount_cents ELSE 0 END),
        expense_cents  = expense_cents - (CASE WHEN OLD.kind='expense' AND OLD.exclude_stats=0 THEN OLD.amount_cents ELSE 0 END)
    WHERE month = substr(OLD.occurred_at, 1, 7);

    DELETE FROM monthly_summary
    WHERE month = substr(OLD.occurred_at, 1, 7) AND entry_count <= 0;
END;

CREATE TRIGGER trg_entries_au_rollup AFTER UPDATE OF
    kind, occurred_at, amount_cents, account_id, usage, exclude_stats, exclude_daily, exclude_budget
ON entries
BEGIN
    -- Subtract OLD contribution
    UPDATE account_rollups
    SET flow_cents  = flow_cents - (CASE WHEN OLD.kind='income' THEN OLD.amount_cents ELSE -OLD.amount_cents END),
        entry_count = entry_count - 1
    WHERE OLD.account_id IS NOT NULL AND account_id = OLD.account_id;

    UPDATE monthly_account_deltas
    SET delta_cents = delta_cents - (CASE WHEN OLD.kind='income' THEN OLD.amount_cents ELSE -OLD.amount_cents END)
    WHERE OLD.account_id IS NOT NULL
      AND month = substr(OLD.occurred_at, 1, 7)
      AND account_id = OLD.account_id;

    UPDATE monthly_summary SET
        entry_count    = entry_count - 1,
        personal_cents = personal_cents - (CASE WHEN OLD.kind='expense' AND OLD.usage='personal' AND OLD.exclude_stats=0 AND OLD.exclude_daily=0 AND OLD.exclude_budget=0 THEN OLD.amount_cents ELSE 0 END),
        personal_count = personal_count - (CASE WHEN OLD.kind='expense' AND OLD.usage='personal' AND OLD.exclude_stats=0 AND OLD.exclude_daily=0 AND OLD.exclude_budget=0 THEN 1 ELSE 0 END),
        nobudget_cents = nobudget_cents - (CASE WHEN OLD.kind='expense' AND OLD.usage='personal' AND OLD.exclude_stats=0 AND OLD.exclude_daily=0 AND OLD.exclude_budget=1 THEN OLD.amount_cents ELSE 0 END),
        nobudget_count = nobudget_count - (CASE WHEN OLD.kind='expense' AND OLD.usage='personal' AND OLD.exclude_stats=0 AND OLD.exclude_daily=0 AND OLD.exclude_budget=1 THEN 1 ELSE 0 END),
        fixed_cents    = fixed_cents - (CASE WHEN OLD.kind='expense' AND OLD.usage='personal' AND OLD.exclude_stats=0 AND OLD.exclude_daily=1 THEN OLD.amount_cents ELSE 0 END),
        fixed_count    = fixed_count - (CASE WHEN OLD.kind='expense' AND OLD.usage='personal' AND OLD.exclude_stats=0 AND OLD.exclude_daily=1 THEN 1 ELSE 0 END),
        work_cents     = work_cents - (CASE WHEN OLD.kind='expense' AND OLD.usage='work' AND OLD.exclude_stats=0 THEN OLD.amount_cents ELSE 0 END),
        work_count     = work_count - (CASE WHEN OLD.kind='expense' AND OLD.usage='work' AND OLD.exclude_stats=0 THEN 1 ELSE 0 END),
        income_cents   = income_cents - (CASE WHEN OLD.kind='income' AND OLD.exclude_stats=0 THEN OLD.amount_cents ELSE 0 END),
        expense_cents  = expense_cents - (CASE WHEN OLD.kind='expense' AND OLD.exclude_stats=0 THEN OLD.amount_cents ELSE 0 END)
    WHERE month = substr(OLD.occurred_at, 1, 7);

    DELETE FROM monthly_summary
    WHERE month = substr(OLD.occurred_at, 1, 7) AND entry_count <= 0;

    -- Add NEW contribution
    INSERT INTO account_rollups(account_id, flow_cents, entry_count)
    SELECT NEW.account_id,
           CASE WHEN NEW.kind='income' THEN NEW.amount_cents ELSE -NEW.amount_cents END,
           1
    WHERE NEW.account_id IS NOT NULL
    ON CONFLICT(account_id) DO UPDATE SET
        flow_cents  = flow_cents + excluded.flow_cents,
        entry_count = entry_count + 1;

    INSERT INTO monthly_account_deltas(month, account_id, delta_cents)
    SELECT substr(NEW.occurred_at, 1, 7),
           NEW.account_id,
           CASE WHEN NEW.kind='income' THEN NEW.amount_cents ELSE -NEW.amount_cents END
    WHERE NEW.account_id IS NOT NULL
    ON CONFLICT(month, account_id) DO UPDATE SET
        delta_cents = delta_cents + excluded.delta_cents;

    INSERT INTO monthly_summary(
        month, entry_count,
        personal_cents, personal_count,
        nobudget_cents, nobudget_count,
        fixed_cents, fixed_count,
        work_cents, work_count,
        income_cents, expense_cents
    ) VALUES (
        substr(NEW.occurred_at, 1, 7),
        1,
        CASE WHEN NEW.kind='expense' AND NEW.usage='personal' AND NEW.exclude_stats=0 AND NEW.exclude_daily=0 AND NEW.exclude_budget=0 THEN NEW.amount_cents ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.usage='personal' AND NEW.exclude_stats=0 AND NEW.exclude_daily=0 AND NEW.exclude_budget=0 THEN 1 ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.usage='personal' AND NEW.exclude_stats=0 AND NEW.exclude_daily=0 AND NEW.exclude_budget=1 THEN NEW.amount_cents ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.usage='personal' AND NEW.exclude_stats=0 AND NEW.exclude_daily=0 AND NEW.exclude_budget=1 THEN 1 ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.usage='personal' AND NEW.exclude_stats=0 AND NEW.exclude_daily=1 THEN NEW.amount_cents ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.usage='personal' AND NEW.exclude_stats=0 AND NEW.exclude_daily=1 THEN 1 ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.usage='work' AND NEW.exclude_stats=0 THEN NEW.amount_cents ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.usage='work' AND NEW.exclude_stats=0 THEN 1 ELSE 0 END,
        CASE WHEN NEW.kind='income' AND NEW.exclude_stats=0 THEN NEW.amount_cents ELSE 0 END,
        CASE WHEN NEW.kind='expense' AND NEW.exclude_stats=0 THEN NEW.amount_cents ELSE 0 END
    )
    ON CONFLICT(month) DO UPDATE SET
        entry_count    = entry_count + 1,
        personal_cents = personal_cents + excluded.personal_cents,
        personal_count = personal_count + excluded.personal_count,
        nobudget_cents = nobudget_cents + excluded.nobudget_cents,
        nobudget_count = nobudget_count + excluded.nobudget_count,
        fixed_cents    = fixed_cents + excluded.fixed_cents,
        fixed_count    = fixed_count + excluded.fixed_count,
        work_cents     = work_cents + excluded.work_cents,
        work_count     = work_count + excluded.work_count,
        income_cents   = income_cents + excluded.income_cents,
        expense_cents  = expense_cents + excluded.expense_cents;
END;

CREATE TRIGGER trg_transfers_ai_rollup AFTER INSERT ON transfers
BEGIN
    INSERT INTO account_rollups(account_id, flow_cents, entry_count)
    SELECT NEW.from_account_id, -NEW.amount_cents, 0
    WHERE NEW.from_account_id IS NOT NULL
    ON CONFLICT(account_id) DO UPDATE SET flow_cents = flow_cents + excluded.flow_cents;

    INSERT INTO account_rollups(account_id, flow_cents, entry_count)
    SELECT NEW.to_account_id, NEW.amount_cents, 0
    WHERE NEW.to_account_id IS NOT NULL
    ON CONFLICT(account_id) DO UPDATE SET flow_cents = flow_cents + excluded.flow_cents;

    INSERT INTO monthly_account_deltas(month, account_id, delta_cents)
    SELECT substr(NEW.date, 1, 7), NEW.from_account_id, -NEW.amount_cents
    WHERE NEW.from_account_id IS NOT NULL
    ON CONFLICT(month, account_id) DO UPDATE SET delta_cents = delta_cents + excluded.delta_cents;

    INSERT INTO monthly_account_deltas(month, account_id, delta_cents)
    SELECT substr(NEW.date, 1, 7), NEW.to_account_id, NEW.amount_cents
    WHERE NEW.to_account_id IS NOT NULL
    ON CONFLICT(month, account_id) DO UPDATE SET delta_cents = delta_cents + excluded.delta_cents;
END;

CREATE TRIGGER trg_transfers_ad_rollup AFTER DELETE ON transfers
BEGIN
    UPDATE account_rollups
    SET flow_cents = flow_cents + OLD.amount_cents
    WHERE OLD.from_account_id IS NOT NULL AND account_id = OLD.from_account_id;

    UPDATE account_rollups
    SET flow_cents = flow_cents - OLD.amount_cents
    WHERE OLD.to_account_id IS NOT NULL AND account_id = OLD.to_account_id;

    UPDATE monthly_account_deltas
    SET delta_cents = delta_cents + OLD.amount_cents
    WHERE OLD.from_account_id IS NOT NULL
      AND month = substr(OLD.date, 1, 7) AND account_id = OLD.from_account_id;

    UPDATE monthly_account_deltas
    SET delta_cents = delta_cents - OLD.amount_cents
    WHERE OLD.to_account_id IS NOT NULL
      AND month = substr(OLD.date, 1, 7) AND account_id = OLD.to_account_id;
END;

CREATE TRIGGER trg_transfers_au_rollup AFTER UPDATE OF date, from_account_id, to_account_id, amount_cents ON transfers
BEGIN
    UPDATE account_rollups
    SET flow_cents = flow_cents + OLD.amount_cents
    WHERE OLD.from_account_id IS NOT NULL AND account_id = OLD.from_account_id;

    UPDATE account_rollups
    SET flow_cents = flow_cents - OLD.amount_cents
    WHERE OLD.to_account_id IS NOT NULL AND account_id = OLD.to_account_id;

    UPDATE monthly_account_deltas
    SET delta_cents = delta_cents + OLD.amount_cents
    WHERE OLD.from_account_id IS NOT NULL
      AND month = substr(OLD.date, 1, 7) AND account_id = OLD.from_account_id;

    UPDATE monthly_account_deltas
    SET delta_cents = delta_cents - OLD.amount_cents
    WHERE OLD.to_account_id IS NOT NULL
      AND month = substr(OLD.date, 1, 7) AND account_id = OLD.to_account_id;

    INSERT INTO account_rollups(account_id, flow_cents, entry_count)
    SELECT NEW.from_account_id, -NEW.amount_cents, 0
    WHERE NEW.from_account_id IS NOT NULL
    ON CONFLICT(account_id) DO UPDATE SET flow_cents = flow_cents + excluded.flow_cents;

    INSERT INTO account_rollups(account_id, flow_cents, entry_count)
    SELECT NEW.to_account_id, NEW.amount_cents, 0
    WHERE NEW.to_account_id IS NOT NULL
    ON CONFLICT(account_id) DO UPDATE SET flow_cents = flow_cents + excluded.flow_cents;

    INSERT INTO monthly_account_deltas(month, account_id, delta_cents)
    SELECT substr(NEW.date, 1, 7), NEW.from_account_id, -NEW.amount_cents
    WHERE NEW.from_account_id IS NOT NULL
    ON CONFLICT(month, account_id) DO UPDATE SET delta_cents = delta_cents + excluded.delta_cents;

    INSERT INTO monthly_account_deltas(month, account_id, delta_cents)
    SELECT substr(NEW.date, 1, 7), NEW.to_account_id, NEW.amount_cents
    WHERE NEW.to_account_id IS NOT NULL
    ON CONFLICT(month, account_id) DO UPDATE SET delta_cents = delta_cents + excluded.delta_cents;
END;

CREATE TRIGGER trg_accounts_ad_rollup AFTER DELETE ON accounts
BEGIN
    DELETE FROM account_rollups WHERE account_id = OLD.id;
    DELETE FROM monthly_account_deltas WHERE account_id = OLD.id;
END;
"""

# (parent, [(child, icon), ...], color)
SEED_CATEGORIES = [
    ("食品餐饮", ["早餐", "午餐", "晚餐", "饮料酒水", "奶茶", "休闲零食", "生鲜食品", "外卖"], "#F97316", "🍜"),
    ("出行交通", ["公共交通", "打车", "火车", "飞机", "加油停车"], "#3B82F6", "🚇"),
    ("购物消费", ["手机数码", "虚拟充值", "日用百货", "服饰鞋包", "美妆护肤"], "#EC4899", "🛍️"),
    ("居家生活", ["房租", "水电燃气", "物业", "家具家电", "家政维修"], "#10B981", "🏠"),
    ("休闲娱乐", ["电影演出", "游戏", "运动健身", "旅游", "聚会"], "#8B5CF6", "🎮"),
    ("文化教育", ["书籍", "课程", "考试"], "#06B6D4", "📚"),
    ("健康医疗", ["药品", "门诊", "体检", "保险"], "#EF4444", "💊"),
    ("送礼人情", ["礼物", "红包", "请客"], "#F43F5E", "🎁"),
    ("其他", [], "#94A3B8", "🧾"),
]

SEED_INCOME = ("收入", ["工资", "奖金", "兼职", "理财", "报销回款", "其他"], "#22C55E", "💰")

SEED_ACCOUNTS = [
    ("微信钱包", "wechat", "asset", "#07C160"),
    ("支付宝", "alipay", "asset", "#1677FF"),
    ("招商银行", "bank", "asset", "#B91C1C"),
    ("浦发银行", "bank", "asset", "#1D4ED8"),
    ("南京银行", "bank", "asset", "#0F766E"),
    ("信用卡", "credit", "liability", "#B45309"),
    ("现金", "cash", "asset", "#64748B"),
]

ACCOUNT_KIND_LABEL = {
    "wechat": "微信",
    "alipay": "支付宝",
    "bank": "银行卡",
    "credit": "信用卡",
    "cash": "现金",
    "other": "其他",
}


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S")


def _configure_connection(con: sqlite3.Connection) -> sqlite3.Connection:
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys = ON")
    con.execute("PRAGMA busy_timeout = 5000")
    con.execute("PRAGMA synchronous = NORMAL")
    con.execute("PRAGMA cache_size = -16000")
    con.execute("PRAGMA temp_store = MEMORY")
    con.execute("PRAGMA mmap_size = 67108864")
    return con


def _ensure_parent_dir() -> None:
    d = str(DB_PATH.parent)
    if d not in _ENSURED_DIRS:
        DB_PATH.parent.mkdir(parents=True, exist_ok=True)
        _ENSURED_DIRS.add(d)


def connect() -> sqlite3.Connection:
    """Open a new SQLite connection (caller owns closing it)."""
    _ensure_db()
    _ensure_parent_dir()
    con = sqlite3.connect(str(DB_PATH), timeout=5, check_same_thread=False)
    return _configure_connection(con)


def acquire_connection() -> tuple[sqlite3.Connection, int]:
    """Borrow a warm SQLite connection from the bounded LIFO pool."""
    _ensure_db()
    target = str(DB_PATH)
    gen = _POOL_GENERATION
    while True:
        try:
            path_str, con = _POOL.get_nowait()
        except queue.Empty:
            return connect(), gen
        if path_str == target:
            try:
                _ = con.in_transaction
                return con, gen
            except sqlite3.ProgrammingError:
                pass
        try:
            con.close()
        except sqlite3.Error:
            pass


def release_connection(con: sqlite3.Connection, gen: int) -> None:
    """Return a borrowed connection to the pool, or close it if pool is full/stale."""
    try:
        if con.in_transaction:
            con.rollback()
    except sqlite3.Error:
        try:
            con.close()
        except sqlite3.Error:
            pass
        return

    if gen != _POOL_GENERATION:
        try:
            con.close()
        except sqlite3.Error:
            pass
        return

    try:
        _POOL.put_nowait((str(DB_PATH), con))
    except queue.Full:
        try:
            con.close()
        except sqlite3.Error:
            pass


def get_connection() -> sqlite3.Connection:
    """Convenience helper returning a warm connection (caller should call release_connection or close)."""
    con, _ = acquire_connection()
    return con


def close_all_connections() -> None:
    """Invalidate and close all idle pooled connections (used around DB restore/shutdown)."""
    global _POOL_GENERATION
    with _POOL_LOCK:
        _POOL_GENERATION += 1
        while True:
            try:
                _, con = _POOL.get_nowait()
            except queue.Empty:
                break
            try:
                con.close()
            except sqlite3.Error:
                pass


def _insert_category(con: sqlite3.Connection, name: str, parent_id, icon, color, sort) -> int:
    cur = con.execute(
        "INSERT INTO categories(parent_id, name, icon, color, sort) VALUES (?, ?, ?, ?, ?)",
        (parent_id, name, icon, color, sort),
    )
    return int(cur.lastrowid)


def rebuild_rollups(con: sqlite3.Connection) -> None:
    """Rebuild all O(1) rollup tables from ground-truth entries & transfers."""
    con.execute("DELETE FROM account_rollups")
    con.execute("DELETE FROM monthly_account_deltas")
    con.execute("DELETE FROM monthly_summary")

    con.execute(
        """INSERT INTO account_rollups(account_id, flow_cents, entry_count)
           SELECT account_id, SUM(flow), SUM(cnt)
           FROM (
               SELECT account_id,
                      SUM(CASE WHEN kind='income' THEN amount_cents ELSE -amount_cents END) AS flow,
                      COUNT(*) AS cnt
               FROM entries WHERE account_id IS NOT NULL GROUP BY account_id
               UNION ALL
               SELECT from_account_id AS account_id, -SUM(amount_cents) AS flow, 0 AS cnt
               FROM transfers WHERE from_account_id IS NOT NULL GROUP BY from_account_id
               UNION ALL
               SELECT to_account_id AS account_id, SUM(amount_cents) AS flow, 0 AS cnt
               FROM transfers WHERE to_account_id IS NOT NULL GROUP BY to_account_id
           )
           GROUP BY account_id"""
    )

    con.execute(
        """INSERT INTO monthly_account_deltas(month, account_id, delta_cents)
           SELECT m, account_id, SUM(delta)
           FROM (
               SELECT substr(occurred_at, 1, 7) AS m, account_id,
                      SUM(CASE WHEN kind='income' THEN amount_cents ELSE -amount_cents END) AS delta
               FROM entries WHERE account_id IS NOT NULL
               GROUP BY substr(occurred_at, 1, 7), account_id
               UNION ALL
               SELECT substr(date, 1, 7) AS m, from_account_id AS account_id, -SUM(amount_cents) AS delta
               FROM transfers WHERE from_account_id IS NOT NULL
               GROUP BY substr(date, 1, 7), from_account_id
               UNION ALL
               SELECT substr(date, 1, 7) AS m, to_account_id AS account_id, SUM(amount_cents) AS delta
               FROM transfers WHERE to_account_id IS NOT NULL
               GROUP BY substr(date, 1, 7), to_account_id
           )
           GROUP BY m, account_id"""
    )

    con.execute(
        """INSERT INTO monthly_summary(
               month, entry_count,
               personal_cents, personal_count,
               nobudget_cents, nobudget_count,
               fixed_cents, fixed_count,
               work_cents, work_count,
               income_cents, expense_cents
           )
           SELECT substr(occurred_at, 1, 7) AS m,
                  COUNT(*),
                  COALESCE(SUM(CASE WHEN kind='expense' AND usage='personal' AND exclude_stats=0
                               AND exclude_daily=0 AND exclude_budget=0 THEN amount_cents END), 0),
                  COUNT(CASE WHEN kind='expense' AND usage='personal' AND exclude_stats=0
                             AND exclude_daily=0 AND exclude_budget=0 THEN 1 END),
                  COALESCE(SUM(CASE WHEN kind='expense' AND usage='personal' AND exclude_stats=0
                               AND exclude_daily=0 AND exclude_budget=1 THEN amount_cents END), 0),
                  COUNT(CASE WHEN kind='expense' AND usage='personal' AND exclude_stats=0
                             AND exclude_daily=0 AND exclude_budget=1 THEN 1 END),
                  COALESCE(SUM(CASE WHEN kind='expense' AND usage='personal' AND exclude_stats=0
                               AND exclude_daily=1 THEN amount_cents END), 0),
                  COUNT(CASE WHEN kind='expense' AND usage='personal' AND exclude_stats=0
                             AND exclude_daily=1 THEN 1 END),
                  COALESCE(SUM(CASE WHEN kind='expense' AND usage='work' AND exclude_stats=0
                               THEN amount_cents END), 0),
                  COUNT(CASE WHEN kind='expense' AND usage='work' AND exclude_stats=0 THEN 1 END),
                  COALESCE(SUM(CASE WHEN kind='income' AND exclude_stats=0
                               THEN amount_cents END), 0),
                  COALESCE(SUM(CASE WHEN kind='expense' AND exclude_stats=0
                               THEN amount_cents END), 0)
           FROM entries
           GROUP BY m"""
    )

    con.execute(
        "INSERT OR REPLACE INTO settings(key, value) VALUES ('rollups_version', ?)",
        (ROLLUPS_VERSION,),
    )


def _migrate(con: sqlite3.Connection) -> None:
    """Add columns, indexes, and rollup triggers introduced after the first release."""
    cols = {r["name"] for r in con.execute("PRAGMA table_info(accounts)")}
    if "type" not in cols:
        con.execute("ALTER TABLE accounts ADD COLUMN type TEXT NOT NULL DEFAULT 'asset'")
        con.execute("UPDATE accounts SET type = 'liability' WHERE kind = 'credit'")
    if "opening_cents" not in cols:
        con.execute("ALTER TABLE accounts ADD COLUMN opening_cents INTEGER NOT NULL DEFAULT 0")
    ecols = {r["name"] for r in con.execute("PRAGMA table_info(entries)")}
    if "exclude_daily" not in ecols:
        con.execute("ALTER TABLE entries ADD COLUMN exclude_daily INTEGER NOT NULL DEFAULT 0")
    if "import_batch" not in ecols:
        con.execute("ALTER TABLE entries ADD COLUMN import_batch TEXT")
    con.execute("CREATE INDEX IF NOT EXISTS idx_entries_batch ON entries(import_batch)")
    bcols = {r["name"] for r in con.execute("PRAGMA table_info(import_batches)")}
    if "refunds" not in bcols:
        con.execute("ALTER TABLE import_batches ADD COLUMN refunds INTEGER NOT NULL DEFAULT 0")
    if "refunded_cents" not in bcols:
        con.execute("ALTER TABLE import_batches ADD COLUMN refunded_cents INTEGER NOT NULL DEFAULT 0")

    con.executescript(PERF_INDEXES)
    con.executescript(ROLLUP_TRIGGERS)

    ver_row = con.execute("SELECT value FROM settings WHERE key='rollups_version'").fetchone()
    if not ver_row or ver_row["value"] != ROLLUPS_VERSION:
        rebuild_rollups(con)


def init_db() -> None:
    _ensure_db()
    _ensure_parent_dir()
    con = connect()
    try:
        con.execute("PRAGMA journal_mode = WAL")
        con.executescript(SCHEMA)
        _migrate(con)
        if con.execute("SELECT COUNT(*) FROM categories").fetchone()[0] == 0:
            sort = 0
            for parent, children, color, icon in SEED_CATEGORIES + [SEED_INCOME]:
                pid = _insert_category(con, parent, None, icon, color, sort)
                sort += 1
                for idx, child in enumerate(children):
                    _insert_category(con, child, pid, "", color, idx)
        if con.execute("SELECT COUNT(*) FROM accounts").fetchone()[0] == 0:
            con.executemany(
                "INSERT INTO accounts(name, kind, type, color, sort) VALUES (?, ?, ?, ?, ?)",
                [(n, k, t, c, i) for i, (n, k, t, c) in enumerate(SEED_ACCOUNTS)],
            )
        food = con.execute(
            "SELECT id, color FROM categories WHERE parent_id IS NULL AND name='食品餐饮'"
        ).fetchone()
        if food and not con.execute(
            "SELECT 1 FROM categories WHERE parent_id=? AND name='奶茶'", (food["id"],)
        ).fetchone():
            con.execute(
                "INSERT INTO categories(parent_id, name, icon, color, sort) VALUES (?, '奶茶', '', ?, 99)",
                (food["id"], food["color"]),
            )
        con.execute("INSERT OR IGNORE INTO settings(key, value) VALUES ('currency', 'CNY')")
        con.commit()
    finally:
        con.close()
    bump_data_version()
