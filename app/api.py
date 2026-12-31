"""HTTP API for 糊涂账."""

from __future__ import annotations

import csv
import io
import os
import subprocess
import re
import sqlite3
import tempfile
from pathlib import Path
from urllib.parse import quote
from calendar import monthrange
from datetime import date, datetime, timedelta
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field

from . import db, importer, rules
from .version import __version__

router = APIRouter(prefix="/api")

MONTH_RE = re.compile(r"^\d{4}-\d{2}$")
TIME_RE = re.compile(r"^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$")


# --------------------------------------------------------------------------- db dep

def get_con():
    con, gen = db.acquire_connection()
    before = con.total_changes
    try:
        yield con
    finally:
        changed = con.total_changes != before
        db.release_connection(con, gen)
        if changed:
            db.bump_data_version()


# --------------------------------------------------------------------------- helpers

def yuan(cents: int) -> float:
    return round((cents or 0) / 100, 2)


def parse_month(month: str) -> tuple[str, str]:
    if not MONTH_RE.match(month or ""):
        raise HTTPException(422, "月份格式应为 YYYY-MM")
    y, m = int(month[:4]), int(month[5:7])
    start = f"{y:04d}-{m:02d}-01"
    ny, nm = (y + 1, 1) if m == 12 else (y, m + 1)
    return start, f"{ny:04d}-{nm:02d}-01"


def shift_month(month: str, delta: int) -> str:
    y, m = int(month[:4]), int(month[5:7])
    n = y * 12 + (m - 1) + delta
    return f"{n // 12:04d}-{n % 12 + 1:02d}"


ENTRY_SQL = """
SELECT e.*,
       c.name  AS category_name,
       c.parent_id AS category_parent,
       COALESCE(p.name, c.name)  AS parent_name,
       COALESCE(p.icon, c.icon, '')  AS icon,
       COALESCE(p.color, c.color, '#94A3B8') AS color,
       a.name  AS account_name,
       a.kind  AS account_kind
FROM entries e
LEFT JOIN categories c ON c.id = e.category_id
LEFT JOIN categories p ON p.id = c.parent_id
LEFT JOIN accounts a   ON a.id = e.account_id
"""


def entry_dict(r) -> dict:
    if r["kind"] == "income":
        status = "income"
    elif r["usage"] == "work":
        status = "work"
    else:
        status = "personal"

    label = r["parent_name"] or "未分类"
    if r["category_parent"] and r["category_name"] and r["category_parent"] != r["category_id"]:
        label = f"{r['parent_name']} · {r['category_name']}"
    return {
        "id": r["id"],
        "kind": r["kind"],
        "occurred_at": r["occurred_at"],
        "date": r["occurred_at"][:10],
        "amount_cents": r["amount_cents"],
        "amount": yuan(r["amount_cents"]),
        "category_id": r["category_id"],
        "category_label": label,
        "category_icon": r["icon"] or "🧾",
        "category_color": r["color"],
        "account_id": r["account_id"],
        "account_name": r["account_name"] or "",
        "note": r["note"],
        "usage": r["usage"],
        "status": status,
        "project": r["project"],
        "invoice": r["invoice"],
        "invoice_no": r["invoice_no"],
        "refund_cents": r["refund_cents"],
        "refund": yuan(r["refund_cents"]),
        "exclude_stats": bool(r["exclude_stats"]),
        "exclude_daily": bool(r["exclude_daily"]),
        "exclude_budget": bool(r["exclude_budget"]),
        "source": r["source"],
        "external_id": r["external_id"],
    }


# --------------------------------------------------------------------------- models

class EntryBody(BaseModel):
    kind: Literal["expense", "income"] = "expense"
    occurred_at: str
    amount: float = Field(gt=0)
    category_id: Optional[int] = None
    account_id: Optional[int] = None
    note: str = ""
    usage: Literal["personal", "work"] = "personal"
    project: str = ""
    invoice: Literal["none", "have", "submitted"] = "none"
    invoice_no: str = ""
    exclude_stats: bool = False
    exclude_daily: bool = False
    exclude_budget: bool = False


class EntryPatch(BaseModel):
    kind: Optional[Literal["expense", "income"]] = None
    occurred_at: Optional[str] = None
    amount: Optional[float] = Field(default=None, gt=0)
    category_id: Optional[int] = None
    account_id: Optional[int] = None
    note: Optional[str] = None
    usage: Optional[Literal["personal", "work"]] = None
    project: Optional[str] = None
    invoice: Optional[Literal["none", "have", "submitted"]] = None
    invoice_no: Optional[str] = None
    exclude_stats: Optional[bool] = None
    exclude_daily: Optional[bool] = None
    exclude_budget: Optional[bool] = None


class BulkBody(BaseModel):
    ids: list[int]
    usage: Optional[Literal["personal", "work"]] = None
    project: Optional[str] = None
    category_id: Optional[int] = None
    exclude_stats: Optional[bool] = None
    exclude_daily: Optional[bool] = None
    exclude_budget: Optional[bool] = None


class IdsBody(BaseModel):
    ids: list[int]


class DeleteRangeBody(BaseModel):
    date_from: str
    date_to: str
    dry_run: bool = False


class ApplyRulesBody(BaseModel):
    dry_run: bool = False


class NamedBody(BaseModel):
    name: str
    parent_id: Optional[int] = None
    icon: str = ""
    color: str = ""


class NamedPatch(BaseModel):
    name: Optional[str] = None
    icon: Optional[str] = None
    color: Optional[str] = None
    archived: Optional[bool] = None


class AccountBody(BaseModel):
    name: str
    kind: str = "other"
    type: Literal["asset", "investment", "liability"] = "asset"
    color: str = ""
    current_balance: Optional[float] = None


class AccountPatch(BaseModel):
    name: Optional[str] = None
    kind: Optional[str] = None
    type: Optional[Literal["asset", "investment", "liability"]] = None
    color: Optional[str] = None
    archived: Optional[bool] = None
    current_balance: Optional[float] = None


class TransferBody(BaseModel):
    date: str
    from_account_id: int
    to_account_id: int
    amount: float = Field(gt=0)
    note: str = ""


class BudgetBody(BaseModel):
    category_id: Optional[int] = None
    amount: float = Field(ge=0)


class ReconcileBody(BaseModel):
    balances: dict[int, float]
    reason: str = ""


class ExportBody(BaseModel):
    scope: Literal["all", "year", "month"] = "all"
    month: str = ""
    year: str = ""


class WorkRuleBody(BaseModel):
    keywords: list[str] = []
    exclude: list[str] = []


class FixedRuleBody(BaseModel):
    keywords: list[str] = []


class RulesBody(BaseModel):
    work: WorkRuleBody
    fixed: FixedRuleBody


class PathImportBody(BaseModel):
    path: str
    mode: Literal["merge", "replace"] = "merge"


# --------------------------------------------------------------------------- meta

@router.get("/meta")
def meta(con=Depends(get_con)):
    cats = [dict(r) for r in con.execute(
        "SELECT id, parent_id, name, icon, color, sort, archived FROM categories ORDER BY sort, id"
    )]
    accs = [dict(r) for r in con.execute(
        "SELECT id, name, kind, color, sort, archived FROM accounts ORDER BY sort, id"
    )]
    projects = [r[0] for r in con.execute(
        "SELECT DISTINCT project FROM entries WHERE project != '' ORDER BY 1"
    )]
    ms_rows = con.execute(
        "SELECT month, entry_count FROM monthly_summary WHERE entry_count > 0 ORDER BY month DESC"
    ).fetchall()
    months = [r["month"] for r in ms_rows]
    entry_count = sum(r["entry_count"] for r in ms_rows)
    return {
        "categories": cats,
        "accounts": accs,
        "projects": projects,
        "months": months,
        "entry_count": entry_count,
        "today": date.today().isoformat(),
        "account_kinds": db.ACCOUNT_KIND_LABEL,
        "rules": rules.load(con),
        "data_version": db.get_data_version(),
    }


@router.get("/bootstrap")
def bootstrap(month: str = Query(default=""), con=Depends(get_con)):
    """Single round-trip cold-boot payload: meta + overview + budget."""
    m = meta(con=con)
    target = month
    if not target:
        cur_m = date.today().strftime("%Y-%m")
        target = cur_m if (not m["months"] or cur_m in m["months"]) else m["months"][0]
    ov = overview(month=target, con=con)
    bg = get_budget(month=target, con=con)
    return {
        "month": target,
        "meta": m,
        "overview": ov,
        "budget": bg,
        "data_version": db.get_data_version(),
    }


# --------------------------------------------------------------------------- overview

@router.get("/overview")
def overview(month: str = Query(default=""), con=Depends(get_con)):
    today = date.today()
    month = month or today.strftime("%Y-%m")
    start, end = parse_month(month)
    prev = shift_month(month, -1)

    trend_end = today.strftime("%Y-%m")
    trend_start = shift_month(trend_end, -11)

    # Single O(1) lookup against materialized monthly_summary covers cur, prev, and 12m trend!
    ms_rows = con.execute(
        """SELECT month, personal_cents, personal_count, nobudget_cents, nobudget_count,
                  fixed_cents, fixed_count, work_cents, work_count, income_cents, expense_cents
           FROM monthly_summary
           WHERE month IN (?, ?) OR (month >= ? AND month <= ?)""",
        (month, prev, trend_start, trend_end),
    ).fetchall()
    by_month = {r["month"]: r for r in ms_rows}

    def _mget(m_key: str, col: str) -> int:
        r = by_month.get(m_key)
        return r[col] if r else 0

    personal_cents = _mget(month, "personal_cents")

    cats = [dict(r) for r in con.execute(
        """SELECT p.id, p.name, p.icon, p.color,
                  COALESCE(SUM(e.amount_cents), 0) AS amount_cents
           FROM entries e
           JOIN categories c ON c.id = e.category_id
           JOIN categories p ON p.id = COALESCE(c.parent_id, c.id)
           WHERE e.kind='expense' AND e.usage='personal' AND e.exclude_stats=0
             AND e.exclude_daily=0 AND e.exclude_budget=0
             AND e.occurred_at >= ? AND e.occurred_at < ?
           GROUP BY p.id HAVING amount_cents > 0
           ORDER BY amount_cents DESC""",
        (start, end),
    )]

    trend = []
    m = trend_start
    for _ in range(12):
        r = by_month.get(m)
        trend.append({
            "month": m,
            "personal_cents": r["personal_cents"] if r else 0,
            "nobudget_cents": r["nobudget_cents"] if r else 0,
            "fixed_cents": r["fixed_cents"] if r else 0,
            "work_cents": r["work_cents"] if r else 0,
        })
        m = shift_month(m, 1)

    recent = [entry_dict(r) for r in con.execute(
        ENTRY_SQL + " ORDER BY e.occurred_at DESC, e.id DESC LIMIT 6"
    )]

    work_recent = [entry_dict(r) for r in con.execute(
        ENTRY_SQL + """ WHERE e.kind='expense' AND e.usage='work' AND e.exclude_stats=0
                        AND e.occurred_at >= ? AND e.occurred_at < ?
                        ORDER BY e.occurred_at DESC, e.id DESC LIMIT 6""",
        (start, end),
    )]

    return {
        "month": month,
        "today": today.isoformat(),
        "personal_cents": personal_cents,
        "personal_count": _mget(month, "personal_count"),
        "nobudget_cents": _mget(month, "nobudget_cents"),
        "nobudget_count": _mget(month, "nobudget_count"),
        "fixed_cents": _mget(month, "fixed_cents"),
        "fixed_count": _mget(month, "fixed_count"),
        "work_cents": _mget(month, "work_cents"),
        "work_count": _mget(month, "work_count"),
        "income_cents": _mget(month, "income_cents"),
        "expense_cents": _mget(month, "expense_cents"),
        "prev_personal_cents": _mget(prev, "personal_cents"),
        "prev_work_cents": _mget(prev, "work_cents"),
        "prev_income_cents": _mget(prev, "income_cents"),
        "categories": [
            {"id": c["id"], "name": c["name"], "icon": c["icon"], "color": c["color"],
             "amount_cents": c["amount_cents"],
             "share": round(c["amount_cents"] / personal_cents, 4) if personal_cents else 0}
            for c in cats
        ],
        "trend": trend,
        "daily": [],
        "recent": recent,
        "work_recent": work_recent,
    }


# --------------------------------------------------------------------------- entries

@router.get("/entries")
def list_entries(
    month: str = "",
    date_from: str = "",
    date_to: str = "",
    usage: str = "",
    status: str = "",
    kind: str = "",
    scope: str = "",
    category_id: Optional[int] = None,
    exact_category: bool = False,
    uncategorized: bool = False,
    account_id: Optional[int] = None,
    q: str = "",
    limit: int = Query(default=100, le=500),
    offset: int = 0,
    before_occurred_at: str = "",
    before_id: Optional[int] = None,
    include_summary: bool = True,
    con=Depends(get_con),
):
    where, params = ["1=1"], []
    need_cat_join = False
    if month and month != "all":
        m_start, m_end = parse_month(month)
        where.append("e.occurred_at >= ? AND e.occurred_at < ?")
        params += [m_start, m_end]
    if date_from:
        where.append("e.occurred_at >= ?")
        params.append(date_from)
    if date_to:
        where.append("e.occurred_at < ?")
        params.append(date_to + " 99")
    if kind:
        where.append("e.kind = ?")
        params.append(kind)
    if account_id:
        where.append("e.account_id = ?")
        params.append(account_id)
    if uncategorized:
        where.append("e.category_id IS NULL")
    elif category_id:
        if exact_category:
            where.append("e.category_id = ?")
            params.append(category_id)
        else:
            need_cat_join = True
            where.append("(e.category_id = ? OR c.parent_id = ?)")
            params += [category_id, category_id]
    if q:
        where.append("(e.note LIKE ? OR e.project LIKE ?)")
        params += [f"%{q}%", f"%{q}%"]
    if usage in ("personal", "work"):
        where.append("e.usage = ?")
        params.append(usage)
    if status in ("work", "reimbursed", "pending", "draft", "submitted"):
        where.append("e.usage = 'work' AND e.kind = 'expense'")
    elif status == "personal":
        where.append("e.usage='personal'")
    if scope == "budget":
        where.append(
            "e.kind = 'expense' AND e.usage = 'personal' AND e.exclude_budget = 0 AND e.exclude_daily = 0"
        )
    elif scope == "stats_all":
        where.append("e.exclude_stats = 0")
    elif scope == "stats_personal":
        where.append(
            "e.exclude_stats = 0 AND e.usage = 'personal' AND e.exclude_daily = 0 AND e.exclude_budget = 0"
        )
    elif scope == "stats_nobudget":
        where.append(
            "e.exclude_stats = 0 AND e.usage = 'personal' AND e.exclude_daily = 0 AND e.exclude_budget = 1"
        )
    elif scope == "stats_work":
        where.append("e.exclude_stats = 0 AND e.usage = 'work'")
    elif scope == "meals":
        where.append("e.kind = 'expense' AND e.usage = 'personal' AND e.exclude_stats = 0")

    w = " AND ".join(where)

    if include_summary:
        cat_join = "LEFT JOIN categories c ON c.id = e.category_id" if need_cat_join else ""
        sums = con.execute(
            f"""SELECT COUNT(*) AS total,
                       COALESCE(SUM(CASE WHEN e.kind='expense' THEN e.amount_cents END), 0) AS expense,
                       COALESCE(SUM(CASE WHEN e.kind='income' THEN e.amount_cents END), 0) AS income
                FROM entries e {cat_join}
                WHERE {w}""",
            params,
        ).fetchone()
        total = sums["total"]
        expense_cents = sums["expense"]
        income_cents = sums["income"]
    else:
        total = -1
        expense_cents = 0
        income_cents = 0

    page_where = list(where)
    page_params = list(params)
    if before_occurred_at and before_id is not None:
        page_where.append("(e.occurred_at < ? OR (e.occurred_at = ? AND e.id < ?))")
        page_params += [before_occurred_at, before_occurred_at, before_id]
        rows = con.execute(
            ENTRY_SQL + f" WHERE {' AND '.join(page_where)} ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?",
            page_params + [limit],
        ).fetchall()
    else:
        rows = con.execute(
            ENTRY_SQL + f" WHERE {w} ORDER BY e.occurred_at DESC, e.id DESC LIMIT ? OFFSET ?",
            params + [limit, offset],
        ).fetchall()

    items = [entry_dict(r) for r in rows]
    next_cursor = (
        {"before_occurred_at": items[-1]["occurred_at"], "before_id": items[-1]["id"]}
        if items and len(items) == limit
        else None
    )
    return {
        "items": items,
        "total": total,
        "expense_cents": expense_cents,
        "income_cents": income_cents,
        "next_cursor": next_cursor,
    }


def _validate_time(s: str) -> str:
    if not TIME_RE.match(s or ""):
        raise HTTPException(422, "时间格式应为 YYYY-MM-DD 或 YYYY-MM-DD HH:MM")
    return s if len(s) == 16 else s + " 00:00"


@router.post("/entries", status_code=201)
def create_entry(body: EntryBody, con=Depends(get_con)):
    occurred = _validate_time(body.occurred_at)
    now = db.now_iso()
    cur = con.execute(
        """INSERT INTO entries(kind, occurred_at, amount_cents, category_id, account_id, note,
               usage, project, invoice, invoice_no, exclude_stats, exclude_daily,
               exclude_budget, source, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'manual', ?, ?)""",
        (
            body.kind, occurred, int(round(body.amount * 100)), body.category_id,
            body.account_id, body.note.strip(), body.usage,
            body.project.strip(), body.invoice, body.invoice_no.strip(),
            int(body.exclude_stats), int(body.exclude_daily), int(body.exclude_budget), now, now,
        ),
    )
    con.commit()
    row = con.execute(ENTRY_SQL + " WHERE e.id = ?", (cur.lastrowid,)).fetchone()
    return entry_dict(row)


@router.patch("/entries/{entry_id}")
def patch_entry(entry_id: int, body: EntryPatch, con=Depends(get_con)):
    row = con.execute("SELECT * FROM entries WHERE id=?", (entry_id,)).fetchone()
    if not row:
        raise HTTPException(404, "账目不存在")
    sets, params = [], []
    data = body.model_dump(exclude_unset=True)

    if "occurred_at" in data and data["occurred_at"]:
        data["occurred_at"] = _validate_time(data["occurred_at"])
    if "amount" in data and data["amount"] is not None:
        sets.append("amount_cents = ?")
        params.append(int(round(data["amount"] * 100)))
    for field in ("kind", "occurred_at", "category_id", "account_id", "note", "usage",
                  "project", "invoice", "invoice_no"):
        if field in data and data[field] is not None:
            sets.append(f"{field} = ?")
            params.append(data[field].strip() if isinstance(data[field], str) else data[field])
    for field in ("exclude_stats", "exclude_daily", "exclude_budget"):
        if field in data and data[field] is not None:
            sets.append(f"{field} = ?")
            params.append(int(data[field]))

    if not sets:
        return entry_dict(con.execute(ENTRY_SQL + " WHERE e.id = ?", (entry_id,)).fetchone())

    sets.append("updated_at = ?")
    params.append(db.now_iso())
    params.append(entry_id)
    con.execute(f"UPDATE entries SET {', '.join(sets)} WHERE id = ?", params)
    con.commit()
    return entry_dict(con.execute(ENTRY_SQL + " WHERE e.id = ?", (entry_id,)).fetchone())


@router.delete("/entries/{entry_id}")
def delete_entry(entry_id: int, con=Depends(get_con)):
    cur = con.execute("DELETE FROM entries WHERE id=?", (entry_id,))
    con.commit()
    if not cur.rowcount:
        raise HTTPException(404, "账目不存在")
    return {"ok": True}


@router.post("/entries/bulk")
def bulk_entries(body: BulkBody, con=Depends(get_con)):
    if not body.ids:
        return {"updated": 0}
    placeholders = ",".join("?" * len(body.ids))
    sets, params = [], []
    if body.usage:
        sets.append("usage = ?")
        params.append(body.usage)
    if body.project is not None:
        sets.append("project = ?")
        params.append(body.project)
    if body.category_id is not None:
        sets.append("category_id = ?")
        params.append(body.category_id)
    if body.exclude_stats is not None:
        sets.append("exclude_stats = ?")
        params.append(int(body.exclude_stats))
    if body.exclude_daily is not None:
        sets.append("exclude_daily = ?")
        params.append(int(body.exclude_daily))
    if body.exclude_budget is not None:
        sets.append("exclude_budget = ?")
        params.append(int(body.exclude_budget))
    if not sets:
        return {"updated": 0}
    sets.append("updated_at = ?")
    params.append(db.now_iso())
    con.execute(
        f"UPDATE entries SET {', '.join(sets)} WHERE id IN ({placeholders})",
        params + body.ids,
    )
    con.commit()
    return {"updated": len(body.ids)}


@router.get("/rules")
def get_rules(con=Depends(get_con)):
    return rules.load(con)


@router.put("/rules")
def put_rules(body: RulesBody, con=Depends(get_con)):
    data = body.model_dump() if hasattr(body, "model_dump") else body.dict()
    return rules.save(con, data)


@router.post("/rules/reset")
def reset_rules(con=Depends(get_con)):
    return rules.save(con, rules.defaults())


@router.post("/entries/apply-work-rules")
def apply_work_rules(body: ApplyRulesBody, con=Depends(get_con)):
    cfg = rules.load(con)
    rows = con.execute(
        """SELECT e.id, e.note,
                  COALESCE(p.name, c.name) AS parent,
                  CASE WHEN c.parent_id IS NOT NULL THEN c.name ELSE '' END AS child
           FROM entries e
           LEFT JOIN categories c ON c.id = e.category_id
           LEFT JOIN categories p ON p.id = c.parent_id
           WHERE e.kind = 'expense' AND e.usage = 'personal'"""
    ).fetchall()
    ids = [
        r["id"] for r in rows
        if rules.is_work(r["parent"] or "", r["child"] or "",
                         " ".join([r["note"] or "", r["parent"] or "", r["child"] or ""]),
                         cfg=cfg)
    ]
    if not body.dry_run and ids:
        now = db.now_iso()
        for i in range(0, len(ids), 400):
            chunk = ids[i:i + 400]
            con.execute(
                f"UPDATE entries SET usage='work', updated_at=? "
                f"WHERE id IN ({','.join('?' * len(chunk))})",
                [now] + chunk,
            )
        con.commit()
    return {"matched": len(ids), "updated": 0 if body.dry_run else len(ids)}


@router.post("/entries/apply-daily-rules")
def apply_daily_rules(body: ApplyRulesBody, con=Depends(get_con)):
    cfg = rules.load(con)
    rows = con.execute(
        """SELECT e.id, e.note,
                  COALESCE(p.name, c.name) AS parent,
                  CASE WHEN c.parent_id IS NOT NULL THEN c.name ELSE '' END AS child
           FROM entries e
           LEFT JOIN categories c ON c.id = e.category_id
           LEFT JOIN categories p ON p.id = c.parent_id
           WHERE e.kind = 'expense' AND e.usage = 'personal'
             AND e.exclude_daily = 0 AND e.exclude_stats = 0"""
    ).fetchall()
    ids = []
    for r in rows:
        text = " ".join([r["note"] or "", r["parent"] or "", r["child"] or ""])
        if rules.is_fixed(r["parent"] or "", r["child"] or "", text, cfg=cfg):
            ids.append(r["id"])
    if not body.dry_run and ids:
        now = db.now_iso()
        for i in range(0, len(ids), 400):
            chunk = ids[i:i + 400]
            con.execute(
                f"UPDATE entries SET exclude_daily=1, updated_at=? "
                f"WHERE id IN ({','.join('?' * len(chunk))})",
                [now] + chunk,
            )
        con.commit()
    return {"matched": len(ids), "updated": 0 if body.dry_run else len(ids)}


@router.post("/entries/delete")
def bulk_delete(body: IdsBody, con=Depends(get_con)):
    if not body.ids:
        return {"deleted": 0}
    placeholders = ",".join("?" * len(body.ids))
    cur = con.execute(f"DELETE FROM entries WHERE id IN ({placeholders})", body.ids)
    con.commit()
    return {"deleted": cur.rowcount}


DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


@router.post("/entries/delete-range")
def delete_entries_range(body: DeleteRangeBody, con=Depends(get_con)):
    """Preview (dry_run=True) or delete all entries within an inclusive [date_from, date_to] range.

    Safety guard: if deleting this range empties one or more import_batches completely
    (0 remaining entries outside the range), any cross-range import_refunds created by
    those emptied batches are automatically rolled back and the empty batches are cleaned up.
    """
    if not DATE_RE.match(body.date_from or "") or not DATE_RE.match(body.date_to or ""):
        raise HTTPException(422, "日期格式应为 YYYY-MM-DD")
    if body.date_from > body.date_to:
        raise HTTPException(422, "开始日期不能晚于结束日期")

    end_bound = body.date_to + " 99"
    stats = con.execute(
        """SELECT COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN kind='expense' THEN amount_cents END), 0) AS expense,
                  COALESCE(SUM(CASE WHEN kind='income' THEN amount_cents END), 0) AS income
           FROM entries
           WHERE occurred_at >= ? AND occurred_at < ?""",
        (body.date_from, end_bound),
    ).fetchone()
    count = stats["total"]

    # Detect import batches that will be completely emptied by this deletion
    batch_rows = con.execute(
        """SELECT DISTINCT import_batch
           FROM entries
           WHERE occurred_at >= ? AND occurred_at < ?
             AND import_batch IS NOT NULL AND import_batch != ''""",
        (body.date_from, end_bound),
    ).fetchall()
    emptied_batches: list[str] = []
    for br in batch_rows:
        bid = br["import_batch"]
        outside = con.execute(
            """SELECT COUNT(*) FROM entries
               WHERE import_batch = ? AND (occurred_at < ? OR occurred_at >= ?)""",
            (bid, body.date_from, end_bound),
        ).fetchone()[0]
        if outside == 0:
            emptied_batches.append(bid)

    cross_refunds = []
    if emptied_batches:
        ph = ",".join("?" * len(emptied_batches))
        cross_refunds = con.execute(
            f"""SELECT ir.id, ir.batch_id, ir.entry_id, ir.amount_cents, ir.old_note
                FROM import_refunds ir
                JOIN entries e ON e.id = ir.entry_id
                WHERE ir.batch_id IN ({ph})
                  AND (e.occurred_at < ? OR e.occurred_at >= ?)""",
            emptied_batches + [body.date_from, end_bound],
        ).fetchall()

    restored_refunds = len(cross_refunds)
    restored_cents = sum(r["amount_cents"] for r in cross_refunds)
    cleaned_batches = len(emptied_batches)

    if body.dry_run or count == 0:
        return {
            "count": count,
            "deleted": 0,
            "expense_cents": stats["expense"],
            "income_cents": stats["income"],
            "restored_refunds": restored_refunds,
            "restored_cents": restored_cents,
            "cleaned_batches": cleaned_batches,
            "date_from": body.date_from,
            "date_to": body.date_to,
        }

    now = db.now_iso()
    for log in cross_refunds:
        con.execute(
            """UPDATE entries SET amount_cents=amount_cents+?,
                  refund_cents=CASE WHEN refund_cents >= ? THEN refund_cents-? ELSE 0 END,
                  note=?, updated_at=? WHERE id=?""",
            (log["amount_cents"], log["amount_cents"], log["amount_cents"],
             log["old_note"], now, log["entry_id"]),
        )
    if emptied_batches:
        ph = ",".join("?" * len(emptied_batches))
        con.execute(f"DELETE FROM import_refunds WHERE batch_id IN ({ph})", emptied_batches)
    con.execute(
        """DELETE FROM import_refunds
           WHERE entry_id IN (
               SELECT id FROM entries WHERE occurred_at >= ? AND occurred_at < ?
           )""",
        (body.date_from, end_bound),
    )
    cur = con.execute(
        "DELETE FROM entries WHERE occurred_at >= ? AND occurred_at < ?",
        (body.date_from, end_bound),
    )
    if emptied_batches:
        ph = ",".join("?" * len(emptied_batches))
        con.execute(f"DELETE FROM import_batches WHERE id IN ({ph})", emptied_batches)
    con.commit()
    return {
        "count": count,
        "deleted": cur.rowcount,
        "expense_cents": stats["expense"],
        "income_cents": stats["income"],
        "restored_refunds": restored_refunds,
        "restored_cents": restored_cents,
        "cleaned_batches": cleaned_batches,
        "date_from": body.date_from,
        "date_to": body.date_to,
    }


# --------------------------------------------------------------------------- categories & accounts

@router.get("/categories")
def list_categories(con=Depends(get_con)):
    rows = con.execute(
        """WITH direct AS (
               SELECT category_id, COUNT(*) AS n FROM entries GROUP BY category_id
           )
           SELECT c.*,
                  COALESCE(d.n, 0) + COALESCE((
                      SELECT SUM(d2.n)
                      FROM categories ch
                      JOIN direct d2 ON d2.category_id = ch.id
                      WHERE ch.parent_id = c.id
                  ), 0) AS used
           FROM categories c
           LEFT JOIN direct d ON d.category_id = c.id
           ORDER BY c.sort, c.id"""
    ).fetchall()
    return {"items": [dict(r) for r in rows]}


@router.post("/categories", status_code=201)
def create_category(body: NamedBody, con=Depends(get_con)):
    name = body.name.strip()
    if not name:
        raise HTTPException(422, "分类名不能为空")
    try:
        cid = db._insert_category(con, name, body.parent_id, body.icon, body.color, 99)
        con.commit()
    except Exception:
        raise HTTPException(409, "同名分类已存在")
    return dict(con.execute("SELECT * FROM categories WHERE id=?", (cid,)).fetchone())


@router.patch("/categories/{cat_id}")
def patch_category(cat_id: int, body: NamedPatch, con=Depends(get_con)):
    if not con.execute("SELECT 1 FROM categories WHERE id=?", (cat_id,)).fetchone():
        raise HTTPException(404, "分类不存在")
    sets, params = [], []
    for field in ("name", "icon", "color"):
        val = getattr(body, field)
        if val is not None:
            sets.append(f"{field} = ?")
            params.append(val.strip())
    if body.archived is not None:
        sets.append("archived = ?")
        params.append(int(body.archived))
    if sets:
        params.append(cat_id)
        con.execute(f"UPDATE categories SET {', '.join(sets)} WHERE id = ?", params)
        con.commit()
    return dict(con.execute("SELECT * FROM categories WHERE id=?", (cat_id,)).fetchone())


@router.delete("/categories/{cat_id}")
def delete_category(cat_id: int, con=Depends(get_con)):
    used = con.execute("SELECT COUNT(*) FROM entries WHERE category_id=?", (cat_id,)).fetchone()[0]
    if used:
        con.execute("UPDATE categories SET archived = 1 WHERE id=?", (cat_id,))
        con.commit()
        return {"archived": True}
    con.execute("DELETE FROM categories WHERE id=?", (cat_id,))
    con.commit()
    return {"archived": False}


def _flow_map(con, as_of: str = "9999-12-31"):
    if as_of == "9999-12-31":
        return {
            r["account_id"]: r["flow_cents"]
            for r in con.execute("SELECT account_id, flow_cents FROM account_rollups")
        }
    flows: dict[int, int] = {}
    for r in con.execute(
        """SELECT account_id AS id,
                  SUM(CASE WHEN kind='income' THEN amount_cents ELSE -amount_cents END) AS v
           FROM entries
           WHERE account_id IS NOT NULL AND occurred_at < ?
           GROUP BY account_id""",
        (as_of,),
    ):
        flows[r["id"]] = r["v"]
    for r in con.execute(
        "SELECT from_account_id AS id, -SUM(amount_cents) AS v FROM transfers "
        "WHERE from_account_id IS NOT NULL AND date < ? GROUP BY from_account_id",
        (as_of,),
    ):
        flows[r["id"]] = flows.get(r["id"], 0) + r["v"]
    for r in con.execute(
        "SELECT to_account_id AS id, SUM(amount_cents) AS v FROM transfers "
        "WHERE to_account_id IS NOT NULL AND date < ? GROUP BY to_account_id",
        (as_of,),
    ):
        flows[r["id"]] = flows.get(r["id"], 0) + r["v"]
    return flows


def _balance_map(con, as_of: str = "9999-12-31") -> dict[int, int]:
    if as_of == "9999-12-31":
        return {
            r["id"]: r["opening_cents"] + r["flow_cents"]
            for r in con.execute(
                """SELECT a.id, a.opening_cents, COALESCE(r.flow_cents, 0) AS flow_cents
                   FROM accounts a
                   LEFT JOIN account_rollups r ON r.account_id = a.id"""
            )
        }
    flows = _flow_map(con, as_of)
    out = {}
    for a in con.execute("SELECT id, opening_cents FROM accounts"):
        out[a["id"]] = a["opening_cents"] + flows.get(a["id"], 0)
    return out


def _account_item(r, balance_cents: int) -> dict:
    return {
        "id": r["id"],
        "name": r["name"],
        "kind": r["kind"],
        "type": r["type"],
        "color": r["color"],
        "archived": r["archived"],
        "sort": r["sort"],
        "used": r["used"] if "used" in r.keys() else 0,
        "opening_cents": r["opening_cents"],
        "balance_cents": balance_cents,
        "balance": yuan(balance_cents),
    }


@router.get("/accounts")
def list_accounts(con=Depends(get_con)):
    rows = con.execute(
        """SELECT a.*,
                  COALESCE(r.flow_cents, 0) AS flow_cents,
                  COALESCE(r.entry_count, 0) AS used
           FROM accounts a
           LEFT JOIN account_rollups r ON r.account_id = a.id
           ORDER BY a.sort, a.id"""
    ).fetchall()
    return {"items": [_account_item(r, r["opening_cents"] + r["flow_cents"]) for r in rows]}


@router.get("/accounts/{acc_id}/detail")
def account_detail(acc_id: int, con=Depends(get_con)):
    row = con.execute("SELECT * FROM accounts WHERE id=?", (acc_id,)).fetchone()
    if not row:
        raise HTTPException(404, "账户不存在")
    estats = con.execute(
        """SELECT COALESCE(SUM(CASE WHEN kind='income' THEN amount_cents END), 0) AS income,
                  COALESCE(SUM(CASE WHEN kind='expense' THEN amount_cents END), 0) AS expense,
                  COUNT(*) AS used
           FROM entries WHERE account_id = ?""",
        (acc_id,),
    ).fetchone()
    transfer_in = con.execute(
        "SELECT COALESCE(SUM(amount_cents),0) FROM transfers WHERE to_account_id=?", (acc_id,)
    ).fetchone()[0]
    transfer_out = con.execute(
        "SELECT COALESCE(SUM(amount_cents),0) FROM transfers WHERE from_account_id=?", (acc_id,)
    ).fetchone()[0]
    income = estats["income"]
    expense = estats["expense"]
    used = estats["used"]
    balance = row["opening_cents"] + income - expense + transfer_in - transfer_out
    return {
        "account": _account_item(dict(row) | {"used": used}, balance),
        "opening_cents": row["opening_cents"],
        "income_cents": income,
        "expense_cents": expense,
        "transfer_in_cents": transfer_in,
        "transfer_out_cents": transfer_out,
        "balance_cents": balance,
        "entry_count": used,
    }


@router.post("/accounts", status_code=201)
def create_account(body: AccountBody, con=Depends(get_con)):
    name = body.name.strip()
    if not name:
        raise HTTPException(422, "账户名不能为空")
    opening = int(round((body.current_balance or 0) * 100))
    try:
        cur = con.execute(
            "INSERT INTO accounts(name, kind, type, opening_cents, color, sort) "
            "VALUES (?, ?, ?, ?, ?, 99)",
            (name, body.kind, body.type, opening, body.color),
        )
        con.commit()
    except Exception:
        raise HTTPException(409, "同名账户已存在")
    row = con.execute(
        """SELECT a.*, 0 AS used FROM accounts a WHERE a.id = ?""", (cur.lastrowid,)
    ).fetchone()
    return _account_item(row, opening)


@router.patch("/accounts/{acc_id}")
def patch_account(acc_id: int, body: AccountPatch, con=Depends(get_con)):
    row = con.execute("SELECT * FROM accounts WHERE id=?", (acc_id,)).fetchone()
    if not row:
        raise HTTPException(404, "账户不存在")
    sets, params = [], []
    for field in ("name", "kind", "type", "color"):
        val = getattr(body, field)
        if val is not None:
            sets.append(f"{field} = ?")
            params.append(val.strip() if isinstance(val, str) else val)
    if body.archived is not None:
        sets.append("archived = ?")
        params.append(int(body.archived))
    if body.current_balance is not None:
        target = int(round(body.current_balance * 100))
        flows = _flow_map(con).get(acc_id, 0)
        sets.append("opening_cents = ?")
        params.append(target - flows)
    if sets:
        params.append(acc_id)
        con.execute(f"UPDATE accounts SET {', '.join(sets)} WHERE id = ?", params)
        con.commit()
    row = con.execute(
        """SELECT a.*,
                  COALESCE(r.flow_cents, 0) AS flow_cents,
                  COALESCE(r.entry_count, 0) AS used
           FROM accounts a
           LEFT JOIN account_rollups r ON r.account_id = a.id
           WHERE a.id = ?""", (acc_id,)
    ).fetchone()
    return _account_item(row, row["opening_cents"] + row["flow_cents"])


@router.delete("/accounts/{acc_id}")
def delete_account(acc_id: int, con=Depends(get_con)):
    bal = _balance_map(con).get(acc_id, 0)
    if bal != 0:
        raise HTTPException(422, "账户还有余额，先转账或校准到 0 再删除")
    used = con.execute("SELECT COUNT(*) FROM entries WHERE account_id=?", (acc_id,)).fetchone()[0]
    used += con.execute(
        "SELECT COUNT(*) FROM transfers WHERE from_account_id=? OR to_account_id=?", (acc_id, acc_id)
    ).fetchone()[0]
    if used:
        con.execute("UPDATE accounts SET archived = 1 WHERE id=?", (acc_id,))
        con.commit()
        return {"archived": True}
    con.execute("DELETE FROM accounts WHERE id=?", (acc_id,))
    con.commit()
    return {"archived": False}


# --------------------------------------------------------------------------- transfers

@router.get("/transfers")
def list_transfers(month: str = "", limit: int = Query(default=50, le=200), con=Depends(get_con)):
    where, params = ["1=1"], []
    if month and month != "all":
        m_start, m_end = parse_month(month)
        where.append("t.date >= ? AND t.date < ?")
        params += [m_start, m_end]
    rows = con.execute(
        f"""SELECT t.*, fa.name AS from_name, ta.name AS to_name
            FROM transfers t
            LEFT JOIN accounts fa ON fa.id = t.from_account_id
            LEFT JOIN accounts ta ON ta.id = t.to_account_id
            WHERE {' AND '.join(where)}
            ORDER BY t.date DESC, t.id DESC LIMIT ?""",
        params + [limit],
    ).fetchall()
    return {"items": [dict(r) | {"amount": yuan(r["amount_cents"])} for r in rows]}


@router.post("/transfers", status_code=201)
def create_transfer(body: TransferBody, con=Depends(get_con)):
    if body.from_account_id == body.to_account_id:
        raise HTTPException(422, "转出和转入账户不能相同")
    ids = {r["id"] for r in con.execute("SELECT id FROM accounts WHERE archived = 0")}
    if body.from_account_id not in ids or body.to_account_id not in ids:
        raise HTTPException(404, "账户不存在")
    if not TIME_RE.match(body.date or ""):
        raise HTTPException(422, "日期格式应为 YYYY-MM-DD")
    now = db.now_iso()
    cur = con.execute(
        """INSERT INTO transfers(date, from_account_id, to_account_id, amount_cents, note,
                                 created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)""",
        (body.date[:10], body.from_account_id, body.to_account_id,
         int(round(body.amount * 100)), body.note.strip(), now, now),
    )
    con.commit()
    row = con.execute(
        """SELECT t.*, fa.name AS from_name, ta.name AS to_name
           FROM transfers t LEFT JOIN accounts fa ON fa.id=t.from_account_id
           LEFT JOIN accounts ta ON ta.id=t.to_account_id WHERE t.id=?""",
        (cur.lastrowid,),
    ).fetchone()
    return dict(row) | {"amount": yuan(row["amount_cents"])}


@router.delete("/transfers/{transfer_id}")
def delete_transfer(transfer_id: int, con=Depends(get_con)):
    cur = con.execute("DELETE FROM transfers WHERE id=?", (transfer_id,))
    con.commit()
    if not cur.rowcount:
        raise HTTPException(404, "转账记录不存在")
    return {"ok": True}


# --------------------------------------------------------------------------- net worth

@router.get("/networth")
def networth(con=Depends(get_con)):
    accounts = []
    rows = con.execute(
        """SELECT a.*,
                  COALESCE(r.flow_cents, 0) AS flow_cents,
                  COALESCE(r.entry_count, 0) AS used
           FROM accounts a
           LEFT JOIN account_rollups r ON r.account_id = a.id
           WHERE a.archived = 0
           ORDER BY a.sort, a.id"""
    )
    for r in rows:
        accounts.append(_account_item(r, r["opening_cents"] + r["flow_cents"]))

    assets = sum(a["balance_cents"] for a in accounts if a["type"] != "liability")
    debt = sum(-a["balance_cents"] for a in accounts if a["type"] == "liability")
    net = assets - debt

    today = date.today()
    months = []
    m = today.strftime("%Y-%m")
    for _ in range(12):
        months.append(m)
        m = shift_month(m, -1)[:7]
    months.reverse()

    flows = {
        r["month"]: r
        for r in con.execute(
            """SELECT month, income_cents AS income, expense_cents AS expense
               FROM monthly_summary
               WHERE month >= ? AND month <= ?""",
            (months[0], months[-1]),
        )
    }
    trend = []
    for m in months:
        r = flows.get(m)
        income = r["income"] if r else 0
        expense = r["expense"] if r else 0
        trend.append({
            "month": m,
            "income_cents": income,
            "expense_cents": expense,
            "change_cents": income - expense,
        })

    return {
        "net_cents": net,
        "assets_cents": assets,
        "liabilities_cents": debt,
        "month_change_cents": trend[-1]["change_cents"] if trend else 0,
        "accounts": accounts,
        "trend": trend,
        "transfers": list_transfers(month="", limit=5, con=con)["items"],
    }


# --------------------------------------------------------------------------- budgets

def _month_bounds(month: str) -> tuple[str, str]:
    if month and month != "all":
        return parse_month(month)
    start = date.today().strftime("%Y-%m-01")
    return start, shift_month(start[:7], 1) + "-01"


@router.get("/budget")
def get_budget(month: str = "", con=Depends(get_con)):
    start, end = _month_bounds(month)
    today = date.today()
    month_key = start[:7]
    current_key = today.strftime("%Y-%m")
    y, m = int(month_key[:4]), int(month_key[5:7])
    days_in_month = monthrange(y, m)[1]
    is_current = month_key == current_key
    is_future = month_key > current_key
    today_start = today.isoformat()
    today_end = (today + timedelta(days=1)).isoformat()

    # Single-pass range query covering per-category spend, total spend (incl. uncategorized), and today spend!
    rows = con.execute(
        """SELECT p.id AS category_id, p.name, p.icon, p.color,
                  COALESCE(SUM(e.amount_cents), 0) AS spent_cents,
                  COALESCE(SUM(CASE WHEN e.occurred_at >= ? AND e.occurred_at < ?
                                    THEN e.amount_cents ELSE 0 END), 0) AS today_cents
           FROM entries e
           LEFT JOIN categories c ON c.id = e.category_id
           LEFT JOIN categories p ON p.id = COALESCE(c.parent_id, c.id)
           WHERE e.kind = 'expense' AND e.usage = 'personal' AND e.exclude_budget = 0
             AND e.exclude_daily = 0
             AND e.occurred_at >= ? AND e.occurred_at < ?
           GROUP BY p.id""",
        (today_start, today_end, start, end),
    ).fetchall()
    spent_by_cat = {r["category_id"]: r["spent_cents"] for r in rows if r["category_id"] is not None}
    total_spent = sum(r["spent_cents"] for r in rows)
    today_spent = sum(r["today_cents"] for r in rows) if is_current else 0

    budgets = con.execute(
        """SELECT b.*, p.name, p.icon, p.color
           FROM budgets b LEFT JOIN categories p ON p.id = b.category_id"""
    ).fetchall()
    total_budget = 0
    items = []
    for b in budgets:
        if b["category_id"] is None:
            total_budget = b["amount_cents"]
            continue
        spent = spent_by_cat.get(b["category_id"], 0)
        items.append({
            "category_id": b["category_id"],
            "name": b["name"] or "未分类",
            "icon": b["icon"] or "🧾",
            "color": b["color"] or "#94A3B8",
            "budget_cents": b["amount_cents"],
            "spent_cents": spent,
            "remaining_cents": b["amount_cents"] - spent,
            "pct": round(spent / b["amount_cents"], 4) if b["amount_cents"] else 0,
        })
    items.sort(key=lambda x: x["pct"], reverse=True)

    elapsed = today.day if is_current else (0 if is_future else days_in_month)
    remaining_days = (days_in_month - today.day + 1) if is_current else (days_in_month if is_future else 0)
    daily_budget = round(total_budget / days_in_month) if total_budget else 0
    daily_spent = round(total_spent / elapsed) if elapsed else 0
    remaining_cents = total_budget - total_spent
    remaining_daily = (
        round(remaining_cents / remaining_days)
        if total_budget and remaining_days and remaining_cents > 0 else 0
    )

    allocated_cents = sum(i["budget_cents"] for i in items)

    budgeted_ids = {i["category_id"] for i in items}
    suggestions = [
        {"category_id": r["category_id"], "name": r["name"], "icon": r["icon"],
         "color": r["color"], "spent_cents": r["spent_cents"]}
        for r in rows if r["category_id"] is not None and r["category_id"] not in budgeted_ids
    ]
    suggestions.sort(key=lambda x: x["spent_cents"], reverse=True)

    return {
        "month": start[:7],
        "total": {
            "budget_cents": total_budget,
            "spent_cents": total_spent,
            "remaining_cents": remaining_cents,
            "allocated_cents": allocated_cents,
            "unallocated_cents": total_budget - allocated_cents,
            "pct": round(total_spent / total_budget, 4) if total_budget else 0,
            "daily": {
                "days_in_month": days_in_month,
                "elapsed_days": elapsed,
                "remaining_days": remaining_days,
                "budget_cents": daily_budget,
                "spent_cents": daily_spent,
                "today_spent_cents": today_spent,
                "today_remaining_cents": daily_budget - today_spent,
                "remaining_daily_cents": remaining_daily,
                "is_current": is_current,
                "is_future": is_future,
            },
        },
        "items": items,
        "suggestions": suggestions,
    }


@router.put("/budgets")
def put_budget(body: BudgetBody, con=Depends(get_con)):
    if body.category_id is not None:
        cat = con.execute("SELECT id, parent_id FROM categories WHERE id=?", (body.category_id,)).fetchone()
        if not cat:
            raise HTTPException(404, "分类不存在")
        if cat["parent_id"] is not None:
            raise HTTPException(422, "预算请设在一级分类上")
    amount = int(round(body.amount * 100))
    now = db.now_iso()
    row = con.execute(
        "SELECT id FROM budgets WHERE COALESCE(category_id, 0) = COALESCE(?, 0)",
        (body.category_id,),
    ).fetchone()
    if amount <= 0:
        if row:
            con.execute("DELETE FROM budgets WHERE id=?", (row["id"],))
            con.commit()
        return {"ok": True, "deleted": True}
    if row:
        con.execute(
            "UPDATE budgets SET amount_cents=?, updated_at=? WHERE id=?",
            (amount, now, row["id"]),
        )
    else:
        con.execute(
            "INSERT INTO budgets(category_id, amount_cents, created_at, updated_at) VALUES (?, ?, ?, ?)",
            (body.category_id, amount, now, now),
        )
    con.commit()
    return {"ok": True, "amount_cents": amount}


# --------------------------------------------------------------------------- import / export

@router.get("/import/suggestions")
def import_suggestions():
    return {"files": importer.guess_export_files()}


@router.post("/import/preview")
async def import_preview(
    request: Request, filename: str = Query(...), con=Depends(get_con)
):
    data = await request.body()
    try:
        parsed = importer.parse_file(data, filename)
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    result = importer.preview(parsed["rows"], parsed, cfg=rules.load(con))
    result["filename"] = filename
    result["sample"] = parsed["rows"][:6]
    return result


@router.post("/import")
async def import_file(
    request: Request,
    filename: str = Query(...),
    mode: Literal["merge", "replace"] = "merge",
    con=Depends(get_con),
):
    data = await request.body()
    try:
        parsed = importer.parse_file(data, filename)
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    return importer.import_rows(con, parsed["rows"], mode, parsed["source"], filename=filename)


class PathPreviewBody(BaseModel):
    path: str


BACKUP_TABLES = {"entries", "categories", "accounts", "transfers", "budgets", "settings"}


def _inspect_backup(path: Path) -> dict:
    try:
        con = sqlite3.connect(str(path))
        con.execute("PRAGMA query_only = ON")
    except sqlite3.DatabaseError as exc:
        raise HTTPException(422, f"不是有效的 SQLite 文件：{exc}")
    try:
        try:
            tables = {r[0] for r in con.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )}
            missing = BACKUP_TABLES - tables
            if missing:
                raise HTTPException(422, "不像是糊涂账的备份（缺少数据表）")
            cols = {r[1] for r in con.execute("PRAGMA table_info(entries)")}
            if "amount_cents" not in cols:
                raise HTTPException(422, "备份结构不兼容（账目表缺少 amount_cents）")
            integrity = con.execute("PRAGMA integrity_check").fetchone()[0]
            if integrity != "ok":
                raise HTTPException(422, f"备份文件损坏：{integrity}")
            counts = {
                "entries": con.execute("SELECT COUNT(*) FROM entries").fetchone()[0],
                "accounts": con.execute("SELECT COUNT(*) FROM accounts").fetchone()[0],
                "transfers": con.execute("SELECT COUNT(*) FROM transfers").fetchone()[0],
                "budgets": con.execute("SELECT COUNT(*) FROM budgets").fetchone()[0],
            }
        except sqlite3.DatabaseError as exc:
            raise HTTPException(422, f"不是有效的 SQLite 备份：{exc}")
    finally:
        con.close()
    return counts


def _restore_temp(data: bytes) -> Path:
    folder = db.APP_SUPPORT
    folder.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix="restore-", suffix=".db", dir=folder)
    with os.fdopen(fd, "wb") as fh:
        fh.write(data)
    return Path(name)


@router.post("/import/preview-path")
def import_preview_path(body: PathPreviewBody, con=Depends(get_con)):
    try:
        data = open(body.path, "rb").read()
        parsed = importer.parse_file(data, body.path)
    except (OSError, ValueError) as exc:
        raise HTTPException(422, str(exc))
    result = importer.preview(parsed["rows"], parsed, cfg=rules.load(con))
    result["filename"] = body.path.split("/")[-1]
    result["sample"] = parsed["rows"][:6]
    return result


@router.post("/import/path")
def import_path(body: PathImportBody, con=Depends(get_con)):
    p = body.path
    try:
        data = open(p, "rb").read()
        parsed = importer.parse_file(data, p)
    except (OSError, ValueError) as exc:
        raise HTTPException(422, str(exc))
    return importer.import_rows(con, parsed["rows"], body.mode, parsed["source"],
                                filename=p.split("/")[-1])


@router.get("/imports")
def list_imports(limit: int = Query(default=20, le=100), con=Depends(get_con)):
    rows = con.execute(
        """SELECT b.*, (SELECT COUNT(*) FROM entries e WHERE e.import_batch = b.id) AS remaining
           FROM import_batches b ORDER BY b.created_at DESC LIMIT ?""",
        (limit,),
    ).fetchall()
    return {"items": [dict(r) for r in rows]}


@router.delete("/imports/{batch_id}")
def undo_import(batch_id: str, con=Depends(get_con)):
    row = con.execute("SELECT id FROM import_batches WHERE id=?", (batch_id,)).fetchone()
    if not row:
        raise HTTPException(404, "导入记录不存在")
    restored = 0
    for log in con.execute(
        "SELECT entry_id, amount_cents, old_note FROM import_refunds WHERE batch_id=?",
        (batch_id,),
    ).fetchall():
        if con.execute("SELECT 1 FROM entries WHERE id=?", (log["entry_id"],)).fetchone():
            con.execute(
                """UPDATE entries SET amount_cents=amount_cents+?,
                   refund_cents=CASE WHEN refund_cents >= ? THEN refund_cents-? ELSE 0 END,
                   note=?, updated_at=? WHERE id=?""",
                (log["amount_cents"], log["amount_cents"], log["amount_cents"],
                 log["old_note"], db.now_iso(), log["entry_id"]),
            )
            restored += 1
    con.execute("DELETE FROM import_refunds WHERE batch_id=?", (batch_id,))
    cur = con.execute("DELETE FROM entries WHERE import_batch=?", (batch_id,))
    con.execute("DELETE FROM import_batches WHERE id=?", (batch_id,))
    con.commit()
    return {"ok": True, "deleted": cur.rowcount, "restored": restored}


@router.post("/import/backup/preview")
async def backup_preview(request: Request, filename: str = Query("backup.db")):
    data = await request.body()
    if not data:
        raise HTTPException(422, "文件为空")
    tmp = _restore_temp(data)
    try:
        counts = _inspect_backup(tmp)
    finally:
        tmp.unlink(missing_ok=True)
    return {"kind": "backup", "filename": filename, "size": len(data), **counts}


@router.post("/import/backup/preview-path")
def backup_preview_path(body: PathPreviewBody):
    try:
        data = open(body.path, "rb").read()
    except OSError as exc:
        raise HTTPException(422, str(exc))
    tmp = _restore_temp(data)
    try:
        counts = _inspect_backup(tmp)
    finally:
        tmp.unlink(missing_ok=True)
    return {"kind": "backup", "filename": body.path.split("/")[-1], "size": len(data), **counts}


@router.post("/import/backup")
async def import_backup(request: Request):
    data = await request.body()
    if not data:
        raise HTTPException(422, "文件为空")
    tmp = _restore_temp(data)
    try:
        _inspect_backup(tmp)
        saved = backup_db()
        db.close_all_connections()
        src = sqlite3.connect(str(tmp))
        dst = db.connect()
        try:
            src.backup(dst)
            dst.commit()
        finally:
            dst.close()
            src.close()
        db.init_db()
        # Always rebuild rollups after restoring a backup (which may be from an older schema or stale state).
        con = db.connect()
        try:
            db.rebuild_rollups(con)
            con.commit()
        finally:
            con.close()
        db.bump_data_version()
        after = _inspect_backup(db.DB_PATH)
    finally:
        tmp.unlink(missing_ok=True)
    return {"restored": True, "counts": after, "backup_path": saved["path"]}


STATUS_LABEL = {"work": "报销", "personal": "日常", "income": "收入"}
SOURCE_LABEL = {"manual": "手动", "import": "导入", "reconcile": "糊涂账"}


def _export_dir() -> Path:
    return Path(
        os.environ.get("HUTUZHANG_EXPORT_DIR")
        or os.environ.get("JINGZHI_EXPORT_DIR")
        or (Path.home() / "Downloads")
    )


def _export_rows(scope: str, month: str, year: str, con):
    where, params = ["1=1"], []
    if scope == "month":
        m_start, m_end = parse_month(month)
        where.append("e.occurred_at >= ? AND e.occurred_at < ?")
        params += [m_start, m_end]
    elif scope == "year":
        y = int(year)
        where.append("e.occurred_at >= ? AND e.occurred_at < ?")
        params += [f"{y:04d}-01-01", f"{y + 1:04d}-01-01"]
    return con.execute(
        ENTRY_SQL + f" WHERE {' AND '.join(where)} ORDER BY e.occurred_at", params
    ).fetchall()


def _csv_text(rows) -> str:
    buf = io.StringIO()
    buf.write("\ufeff")
    w = csv.writer(buf)
    w.writerow(["日期", "时间", "收支", "金额", "分类", "账户", "用途", "标记",
                "项目", "备注", "不计入收支", "不计入日常", "不计入预算", "来源"])
    for r in rows:
        d = entry_dict(r)
        when = d["occurred_at"] or ""
        day, _, clock = when.partition(" ")
        w.writerow([
            day, clock, "收入" if d["kind"] == "income" else "支出",
            f"{d['amount']:.2f}", d["category_label"], d["account_name"],
            "报销" if d["usage"] == "work" else "日常",
            STATUS_LABEL.get(d["status"], d["status"]),
            d["project"], d["note"], "是" if d["exclude_stats"] else "",
            "是" if d["exclude_daily"] else "", "是" if d["exclude_budget"] else "",
            SOURCE_LABEL.get(d["source"], d["source"]),
        ])
    return buf.getvalue()


def _save_text(text: str, prefix: str, suffix: str) -> Path:
    folder = _export_dir()
    folder.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    path = folder / f"{prefix}-{stamp}{suffix}"
    n = 2
    while path.exists():
        path = folder / f"{prefix}-{stamp}-{n}{suffix}"
        n += 1
    path.write_text(text, encoding="utf-8")
    return path


@router.post("/export")
def export_csv(body: "ExportBody", con=Depends(get_con)):
    scope = body.scope
    month = body.month or date.today().strftime("%Y-%m")
    year = body.year or date.today().strftime("%Y")
    if scope == "month" and not MONTH_RE.match(month):
        raise HTTPException(422, "月份格式应为 YYYY-MM")
    if scope == "year" and not re.match(r"^\d{4}$", year):
        raise HTTPException(422, "年份格式应为 YYYY")
    rows = _export_rows(scope, month, year, con)
    label = "全部" if scope == "all" else (month if scope == "month" else year)
    path = _save_text(_csv_text(rows), f"糊涂账-{label}", ".csv")
    return {
        "path": str(path),
        "filename": path.name,
        "count": len(rows),
        "scope": scope,
        "size": path.stat().st_size,
    }


@router.get("/export.csv")
def export_csv_download(month: str = "", year: str = "", con=Depends(get_con)):
    if month and month != "all":
        scope, label = "month", month
        rows = _export_rows("month", month, "", con)
    elif year:
        scope, label = "year", year
        rows = _export_rows("year", "", year, con)
    else:
        scope, label = "all", "全部"
        rows = _export_rows("all", "", "", con)
    text = _csv_text(rows)
    filename = f"糊涂账-{label}.csv"
    headers = {
        "Content-Disposition": (
            'attachment; filename="hutuzhang.csv"; '
            f"filename*=UTF-8''{quote(filename)}"
        )
    }
    return Response(text, media_type="text/csv; charset=utf-8", headers=headers)


class RevealBody(BaseModel):
    path: str


@router.post("/export/reveal")
def export_reveal(body: RevealBody):
    p = Path(body.path).resolve()
    folder = _export_dir().resolve()
    try:
        p.relative_to(folder)
    except ValueError:
        raise HTTPException(422, "只能打开导出目录里的文件")
    if not p.exists():
        raise HTTPException(404, "文件不存在")
    subprocess.run(["open", "-R", str(p)], check=False)
    return {"ok": True}


@router.post("/backup")
def backup_db():
    db.init_db()
    folder = _export_dir()
    folder.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    path = folder / f"糊涂账-备份-{stamp}.db"
    n = 2
    while path.exists():
        path = folder / f"糊涂账-备份-{stamp}-{n}.db"
        n += 1
    src = db.connect()
    dst = sqlite3.connect(str(path))
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
    return {"path": str(path), "filename": path.name, "size": path.stat().st_size}


# --------------------------------------------------------------------------- reconcile

@router.post("/reconcile")
def reconcile(body: ReconcileBody, con=Depends(get_con)):
    """Set each account to its real balance and record the differences."""
    balances = _balance_map(con)
    accounts = {
        r["id"]: r for r in con.execute("SELECT * FROM accounts WHERE archived = 0")
    }
    other_id = con.execute(
        "SELECT id FROM categories WHERE parent_id IS NULL AND name='其他'"
    ).fetchone()
    income_id = con.execute(
        "SELECT id FROM categories WHERE parent_id IS NULL AND name='收入'"
    ).fetchone()

    now = db.now_iso()
    occurred = date.today().isoformat() + " " + datetime.now().strftime("%H:%M")
    adjustments = []

    for acc_id, actual in body.balances.items():
        acc = accounts.get(int(acc_id))
        if not acc:
            continue
        before = balances.get(acc["id"], 0)
        target = int(round(float(actual) * 100))
        diff = target - before
        if diff == 0:
            continue
        kind = "income" if diff > 0 else "expense"
        note = (
            f"糊涂账调整 · {acc['name']}：原余额 ¥{before / 100:.2f} → "
            f"实际 ¥{target / 100:.2f}（{'补记' if diff > 0 else '冲减'} ¥{abs(diff) / 100:.2f}）"
        )
        if body.reason.strip():
            note += f"；说明：{body.reason.strip()}"
        cat = income_id if kind == "income" else other_id
        con.execute(
            """INSERT INTO entries(kind, occurred_at, amount_cents, category_id, account_id,
                   note, usage, project, invoice, invoice_no, exclude_stats, exclude_daily,
                   exclude_budget, source, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 'personal', '', 'none', '', 1, 1, 1, 'reconcile', ?, ?)""",
            (
                kind, occurred, abs(diff), cat["id"] if cat else None, acc["id"],
                note, now, now,
            ),
        )
        adjustments.append({
            "account_id": acc["id"],
            "name": acc["name"],
            "before_cents": before,
            "after_cents": target,
            "diff_cents": diff,
        })

    con.commit()
    return {
        "adjusted": len(adjustments),
        "total_diff_cents": sum(a["diff_cents"] for a in adjustments),
        "adjustments": adjustments,
    }


# --------------------------------------------------------------------------- statistics

def _scope_clause(scope: str) -> str:
    if scope == "work":
        return " AND usage = 'work'"
    if scope == "personal":
        return " AND usage = 'personal' AND exclude_daily = 0 AND exclude_budget = 0"
    if scope == "nobudget":
        return " AND usage = 'personal' AND exclude_daily = 0 AND exclude_budget = 1"
    return ""


def _period_totals(con, start: str, end: str, scope: str):
    extra = _scope_clause(scope)
    return con.execute(
        f"""SELECT
              COALESCE(SUM(CASE WHEN kind='expense' AND exclude_stats=0{extra}
                           THEN amount_cents END), 0) AS expense,
              COALESCE(SUM(CASE WHEN kind='income' AND exclude_stats=0{extra}
                           THEN amount_cents END), 0) AS income,
              COUNT(CASE WHEN kind='expense' AND exclude_stats=0{extra} THEN 1 END) AS expense_n,
              COUNT(CASE WHEN kind='income' AND exclude_stats=0{extra} THEN 1 END) AS income_n
            FROM entries WHERE occurred_at >= ? AND occurred_at < ?""",
        (start, end),
    ).fetchone()


@router.get("/stats")
def stats(period: str = "month", key: str = "", scope: str = "personal", con=Depends(get_con)):
    period = period if period in ("month", "year") else "month"
    scope = scope if scope in ("personal", "nobudget", "work", "all") else "personal"
    today = date.today()
    extra = _scope_clause(scope)

    if period == "year":
        if not re.match(r"^\d{4}$", key or ""):
            key = today.strftime("%Y")
        year = int(key)
        start, end = f"{year}-01-01", f"{year + 1}-01-01"
        series_rows = con.execute(
            f"""SELECT substr(occurred_at, 6, 2) AS k,
                       COALESCE(SUM(CASE WHEN kind='expense' AND exclude_stats=0{extra}
                                    THEN amount_cents END), 0) AS expense,
                       COALESCE(SUM(CASE WHEN kind='income' AND exclude_stats=0{extra}
                                    THEN amount_cents END), 0) AS income,
                       COUNT(CASE WHEN kind='expense' AND exclude_stats=0{extra} THEN 1 END) AS expense_n,
                       COUNT(CASE WHEN kind='income' AND exclude_stats=0{extra} THEN 1 END) AS income_n
                FROM entries WHERE occurred_at >= ? AND occurred_at < ?
                GROUP BY k""",
            (start, end),
        ).fetchall()
        by_k = {r["k"]: r for r in series_rows}
        series = []
        for m in range(1, 13):
            r = by_k.get(f"{m:02d}")
            series.append({
                "label": f"{m}月",
                "expense_cents": r["expense"] if r else 0,
                "income_cents": r["income"] if r else 0,
            })
        prev_start, prev_end = f"{year - 1}-01-01", start
        asset_dates = [f"{year}-{m:02d}-01" for m in range(1, 13)]
        if year == today.year:
            asset_dates = [d for d in asset_dates if d <= today.strftime("%Y-%m-%d")]
    else:
        if not MONTH_RE.match(key or ""):
            key = today.strftime("%Y-%m")
        start, end = parse_month(key)
        y, m = int(key[:4]), int(key[5:7])
        days = monthrange(y, m)[1]
        series_rows = con.execute(
            f"""SELECT substr(occurred_at, 9, 2) AS k,
                       COALESCE(SUM(CASE WHEN kind='expense' AND exclude_stats=0{extra}
                                    THEN amount_cents END), 0) AS expense,
                       COALESCE(SUM(CASE WHEN kind='income' AND exclude_stats=0{extra}
                                    THEN amount_cents END), 0) AS income,
                       COUNT(CASE WHEN kind='expense' AND exclude_stats=0{extra} THEN 1 END) AS expense_n,
                       COUNT(CASE WHEN kind='income' AND exclude_stats=0{extra} THEN 1 END) AS income_n
                FROM entries WHERE occurred_at >= ? AND occurred_at < ?
                GROUP BY k""",
            (start, end),
        ).fetchall()
        by_k = {r["k"]: r for r in series_rows}
        series = []
        for d in range(1, days + 1):
            r = by_k.get(f"{d:02d}")
            series.append({
                "label": str(d),
                "expense_cents": r["expense"] if r else 0,
                "income_cents": r["income"] if r else 0,
            })
        prev_start, prev_end = parse_month(shift_month(key, -1))
        asset_dates = []
        cur = date(y, m, 1)
        last_day = date(int(end[:4]), int(end[5:7]), 1)
        if key == today.strftime("%Y-%m"):
            last_day = min(last_day, today + timedelta(days=1))
        while cur < last_day:
            asset_dates.append(cur.isoformat())
            cur += timedelta(days=1)

    totals = {
        "expense": sum(r["expense"] for r in series_rows),
        "income": sum(r["income"] for r in series_rows),
        "expense_n": sum(r["expense_n"] for r in series_rows),
        "income_n": sum(r["income_n"] for r in series_rows),
    }
    prev = _period_totals(con, prev_start, prev_end, scope)

    cats = con.execute(
        f"""SELECT COALESCE(p.id, 0) AS id,
                   COALESCE(p.name, '未分类') AS name,
                   COALESCE(p.icon, '🧾') AS icon,
                   COALESCE(p.color, '#94A3B8') AS color,
                   COALESCE(SUM(e.amount_cents), 0) AS amount_cents,
                   COUNT(*) AS n
            FROM entries e
            LEFT JOIN categories c ON c.id = e.category_id
            LEFT JOIN categories p ON p.id = COALESCE(c.parent_id, c.id)
            WHERE e.kind='expense' AND e.exclude_stats=0{_scope_clause(scope).replace('usage', 'e.usage')}
              AND e.occurred_at >= ? AND e.occurred_at < ?
            GROUP BY COALESCE(p.id, 0) HAVING amount_cents > 0
            ORDER BY amount_cents DESC""",
        (start, end),
    ).fetchall()
    expense_total = totals["expense"]
    categories = [
        {
            "id": r["id"], "name": r["name"], "icon": r["icon"], "color": r["color"],
            "amount_cents": r["amount_cents"], "count": r["n"],
            "share": round(r["amount_cents"] / expense_total, 4) if expense_total else 0,
        }
        for r in cats
    ]

    income_rows = con.execute(
        f"""SELECT COALESCE(c.id, p.id, 0) AS id,
                  COALESCE(c.name, p.name, '收入') AS name,
                  COALESCE(c.icon, p.icon, '💰') AS icon,
                  COALESCE(c.color, p.color, '#22C55E') AS color,
                  COALESCE(SUM(e.amount_cents), 0) AS amount_cents,
                  COUNT(*) AS n
           FROM entries e
           LEFT JOIN categories c ON c.id = e.category_id
           LEFT JOIN categories p ON p.id = c.parent_id
           WHERE e.kind='income' AND e.exclude_stats=0{_scope_clause(scope).replace('usage', 'e.usage')}
             AND e.occurred_at >= ? AND e.occurred_at < ?
           GROUP BY COALESCE(c.id, p.id, 0)
           HAVING amount_cents > 0
           ORDER BY amount_cents DESC""",
        (start, end),
    ).fetchall()
    income_total = sum(r["amount_cents"] for r in income_rows)
    income_palette = ["#22C55E", "#0EA5E9", "#F59E0B", "#8B5CF6", "#EC4899",
                      "#14B8A6", "#F97316", "#64748B"]
    income_categories = [
        {
            "id": r["id"], "name": r["name"], "icon": r["icon"],
            "color": income_palette[i % len(income_palette)],
            "amount_cents": r["amount_cents"], "count": r["n"],
            "share": round(r["amount_cents"] / income_total, 4) if income_total else 0,
        }
        for i, r in enumerate(income_rows)
    ]

    meal_rows = con.execute(
        """SELECT c.id AS category_id, c.name AS category_name, p.name AS parent_name,
                  COALESCE(SUM(e.amount_cents), 0) AS amount_cents, COUNT(*) AS n
           FROM entries e
           LEFT JOIN categories c ON c.id = e.category_id
           LEFT JOIN categories p ON p.id = c.parent_id
           WHERE e.kind='expense' AND e.usage='personal' AND e.exclude_stats=0
             AND COALESCE(p.name, c.name) = '食品餐饮'
             AND e.occurred_at >= ? AND e.occurred_at < ?
           GROUP BY c.id""",
        (start, end),
    ).fetchall()
    meal_days = con.execute(
        """SELECT COUNT(DISTINCT substr(e.occurred_at, 1, 10)) AS n
           FROM entries e
           LEFT JOIN categories c ON c.id = e.category_id
           LEFT JOIN categories p ON p.id = c.parent_id
           WHERE e.kind='expense' AND e.usage='personal' AND e.exclude_stats=0
             AND COALESCE(p.name, c.name) = '食品餐饮'
             AND e.occurred_at >= ? AND e.occurred_at < ?""",
        (start, end),
    ).fetchone()["n"]

    meal_names = ("早餐", "午餐", "晚餐")
    meal_data = {
        name: {"name": name, "amount_cents": 0, "count": 0, "category_id": None}
        for name in meal_names
    }
    meal_data["奶茶"] = {"name": "奶茶", "amount_cents": 0, "count": 0, "category_id": None}
    meal_data["其他"] = {"name": "其他", "amount_cents": 0, "count": 0, "category_id": None}
    for r in meal_rows:
        is_food_parent = (r["parent_name"] is None and r["category_name"] == "食品餐饮")
        if not is_food_parent and r["category_name"] == "奶茶":
            mkey = "奶茶"
        else:
            mkey = r["category_name"] if (not is_food_parent and r["category_name"] in meal_names) else "其他"
        meal_data[mkey]["amount_cents"] += r["amount_cents"]
        meal_data[mkey]["count"] += r["n"]
        if mkey != "其他" and meal_data[mkey]["category_id"] is None:
            meal_data[mkey]["category_id"] = r["category_id"]
    for item in meal_data.values():
        item["avg_cents"] = round(item["amount_cents"] / item["count"]) if item["count"] else 0
    meal_total = sum(item["amount_cents"] for item in meal_data.values())
    meal_count = sum(item["count"] for item in meal_data.values())
    three_meal_cents = sum(meal_data[name]["avg_cents"] for name in meal_names)
    meals = {
        "total_cents": meal_total,
        "count": meal_count,
        "days": meal_days,
        "day_avg_cents": round(meal_total / meal_days) if meal_days else 0,
        "three_meal_cents": three_meal_cents,
        "items": [meal_data[name] for name in meal_names],
        "milk_tea": meal_data["奶茶"],
        "other": meal_data["其他"],
    }

    # O(1) materialized pre-period base + single-pass range deltas (eliminates 124 N+1 queries!).
    accounts = con.execute("SELECT id, type, opening_cents FROM accounts WHERE archived = 0").fetchall()
    acc_type = {a["id"]: a["type"] for a in accounts}
    bal = {a["id"]: a["opening_cents"] for a in accounts}
    start_month = start[:7]

    for r in con.execute(
        """SELECT account_id, SUM(delta_cents) AS v
           FROM monthly_account_deltas
           WHERE month < ?
           GROUP BY account_id""",
        (start_month,),
    ):
        if r["account_id"] in bal:
            bal[r["account_id"]] += r["v"]

    asset_series = []
    if asset_dates:
        if period == "year":
            today_month = today.strftime("%Y-%m")
            m_deltas: dict[str, list[tuple[int, int]]] = {}
            for r in con.execute(
                """SELECT month, account_id, delta_cents
                   FROM monthly_account_deltas
                   WHERE month >= ? AND month <= ?""",
                (start[:7], f"{int(key):04d}-12"),
            ):
                m_deltas.setdefault(r["month"], []).append((r["account_id"], r["delta_cents"]))

            # If viewing current year, cap current month strictly at `today` (excludes future-dated entries).
            if any(d[:7] == today_month for d in asset_dates):
                cm_start = today_month + "-01"
                cm_end = (today + timedelta(days=1)).isoformat()
                cm_list: list[tuple[int, int]] = []
                for r in con.execute(
                    """SELECT account_id,
                              SUM(CASE WHEN kind='income' THEN amount_cents ELSE -amount_cents END) AS v
                       FROM entries
                       WHERE account_id IS NOT NULL AND occurred_at >= ? AND occurred_at < ?
                       GROUP BY account_id""",
                    (cm_start, cm_end),
                ):
                    cm_list.append((r["account_id"], r["v"]))
                for r in con.execute(
                    "SELECT from_account_id AS id, -SUM(amount_cents) AS v FROM transfers "
                    "WHERE from_account_id IS NOT NULL AND date >= ? AND date < ? GROUP BY from_account_id",
                    (cm_start, cm_end),
                ):
                    cm_list.append((r["id"], r["v"]))
                for r in con.execute(
                    "SELECT to_account_id AS id, SUM(amount_cents) AS v FROM transfers "
                    "WHERE to_account_id IS NOT NULL AND date >= ? AND date < ? GROUP BY to_account_id",
                    (cm_start, cm_end),
                ):
                    cm_list.append((r["id"], r["v"]))
                m_deltas[today_month] = cm_list

            for d in asset_dates:
                for aid, dv in m_deltas.get(d[:7], ()):
                    if aid in bal:
                        bal[aid] += dv
                assets = sum(v for aid, v in bal.items() if acc_type[aid] != "liability")
                debt = sum(-v for aid, v in bal.items() if acc_type[aid] == "liability")
                asset_series.append({
                    "date": d,
                    "assets_cents": assets,
                    "liabilities_cents": debt,
                    "net_cents": assets - debt,
                })
        else:
            d_deltas: dict[str, list[tuple[int, int]]] = {}
            range_end = (date.fromisoformat(asset_dates[-1]) + timedelta(days=1)).isoformat()
            for r in con.execute(
                """SELECT substr(occurred_at, 1, 10) AS d, account_id,
                          SUM(CASE WHEN kind='income' THEN amount_cents ELSE -amount_cents END) AS v
                   FROM entries
                   WHERE account_id IS NOT NULL AND occurred_at >= ? AND occurred_at < ?
                   GROUP BY d, account_id""",
                (start, range_end),
            ):
                d_deltas.setdefault(r["d"], []).append((r["account_id"], r["v"]))
            for r in con.execute(
                """SELECT date AS d, from_account_id, to_account_id, amount_cents
                   FROM transfers
                   WHERE date >= ? AND date < ?""",
                (start, range_end),
            ):
                if r["from_account_id"] is not None:
                    d_deltas.setdefault(r["d"], []).append((r["from_account_id"], -r["amount_cents"]))
                if r["to_account_id"] is not None:
                    d_deltas.setdefault(r["d"], []).append((r["to_account_id"], r["amount_cents"]))

            for d in asset_dates:
                for aid, dv in d_deltas.get(d, ()):
                    if aid in bal:
                        bal[aid] += dv
                assets = sum(v for aid, v in bal.items() if acc_type[aid] != "liability")
                debt = sum(-v for aid, v in bal.items() if acc_type[aid] == "liability")
                asset_series.append({
                    "date": d,
                    "assets_cents": assets,
                    "liabilities_cents": debt,
                    "net_cents": assets - debt,
                })

    return {
        "period": period,
        "key": key,
        "scope": scope,
        "start": start,
        "end": end,
        "summary": {
            "expense_cents": totals["expense"],
            "income_cents": totals["income"],
            "balance_cents": totals["income"] - totals["expense"],
            "expense_count": totals["expense_n"],
            "income_count": totals["income_n"],
        },
        "prev": {
            "expense_cents": prev["expense"],
            "income_cents": prev["income"],
            "balance_cents": prev["income"] - prev["expense"],
        },
        "series": series,
        "categories": categories,
        "income_categories": income_categories,
        "income_total_cents": income_total,
        "meals": meals,
        "assets": asset_series,
    }


# --------------------------------------------------------------------------- settings & danger zone

@router.get("/settings")
def settings(con=Depends(get_con)):
    counts = con.execute(
        """SELECT (SELECT COALESCE(SUM(entry_count), 0) FROM monthly_summary) AS entries,
                  (SELECT COUNT(*) FROM categories) AS categories,
                  (SELECT COUNT(*) FROM accounts) AS accounts"""
    ).fetchone()
    size = db.DB_PATH.stat().st_size if db.DB_PATH.exists() else 0
    return {
        "data_path": str(db.DB_PATH),
        "db_size": size,
        "counts": dict(counts),
        "version": __version__,
    }


@router.get("/settings/health-check")
def settings_health_check(con=Depends(get_con)):
    """Lightweight read-only data integrity & anomaly scan."""
    zero_total = con.execute(
        "SELECT COUNT(*) FROM entries WHERE amount_cents <= 0"
    ).fetchone()[0]
    zero_items = [
        entry_dict(r) for r in con.execute(
            ENTRY_SQL + " WHERE e.amount_cents <= 0 ORDER BY e.occurred_at DESC, e.id DESC LIMIT 20"
        ).fetchall()
    ]

    orphan_batches = [
        dict(r) for r in con.execute(
            """SELECT b.id, b.source, b.filename, b.imported, b.refunds, b.refunded_cents, b.created_at,
                      (SELECT COUNT(*) FROM import_refunds ir
                       JOIN entries e ON e.id = ir.entry_id
                       WHERE ir.batch_id = b.id) AS active_refunds,
                      (SELECT COALESCE(SUM(ir.amount_cents), 0) FROM import_refunds ir
                       JOIN entries e ON e.id = ir.entry_id
                       WHERE ir.batch_id = b.id) AS active_refund_cents
               FROM import_batches b
               WHERE NOT EXISTS (SELECT 1 FROM entries e WHERE e.import_batch = b.id)
               ORDER BY b.created_at DESC"""
        ).fetchall()
    ]

    uncategorized = con.execute(
        "SELECT COUNT(*) FROM entries WHERE category_id IS NULL AND source != 'reconcile'"
    ).fetchone()[0]

    # Verify account_rollups against raw entries + transfers
    raw_flow: dict[int, int] = {}
    for r in con.execute(
        """SELECT account_id,
                  COALESCE(SUM(CASE WHEN kind='income' THEN amount_cents ELSE -amount_cents END), 0) AS v
           FROM entries WHERE account_id IS NOT NULL GROUP BY account_id"""
    ):
        raw_flow[r["account_id"]] = raw_flow.get(r["account_id"], 0) + r["v"]
    for r in con.execute(
        "SELECT to_account_id AS aid, COALESCE(SUM(amount_cents), 0) AS v FROM transfers GROUP BY to_account_id"
    ):
        raw_flow[r["aid"]] = raw_flow.get(r["aid"], 0) + r["v"]
    for r in con.execute(
        "SELECT from_account_id AS aid, COALESCE(SUM(amount_cents), 0) AS v FROM transfers GROUP BY from_account_id"
    ):
        raw_flow[r["aid"]] = raw_flow.get(r["aid"], 0) - r["v"]

    rollup_flow = {
        r["account_id"]: r["flow_cents"]
        for r in con.execute("SELECT account_id, flow_cents FROM account_rollups")
    }
    acc_names = {r["id"]: r["name"] for r in con.execute("SELECT id, name FROM accounts")}
    drifted = []
    for aid in sorted(set(raw_flow) | set(rollup_flow)):
        diff = raw_flow.get(aid, 0) - rollup_flow.get(aid, 0)
        if diff != 0:
            drifted.append({
                "account_id": aid,
                "name": acc_names.get(aid, f"账户#{aid}"),
                "drift_cents": diff,
            })

    issues = zero_total + len(orphan_batches) + uncategorized + len(drifted)
    return {
        "ok": issues == 0,
        "issues": issues,
        "zero_count": zero_total,
        "zero_items": zero_items,
        "orphan_batches": orphan_batches,
        "uncategorized": uncategorized,
        "rollup_drift": drifted,
    }


@router.post("/settings/rebuild-rollups")
def settings_rebuild_rollups(con=Depends(get_con)):
    db.rebuild_rollups(con)
    return {"ok": True}


@router.post("/settings/reset")
def reset_data(con=Depends(get_con)):
    con.execute("DELETE FROM entries")
    con.execute("DELETE FROM import_batches")
    con.execute("DELETE FROM import_refunds")
    con.commit()
    return {"ok": True}
