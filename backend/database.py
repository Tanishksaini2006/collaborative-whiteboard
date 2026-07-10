"""
Persistence layer for the Collaborative Whiteboard backend.

All whiteboard state (rooms and strokes) is stored in SQLite via aiosqlite.
Each function opens and closes its own connection — this keeps the module
simple and safe to call concurrently from multiple WebSocket handlers,
since aiosqlite/SQLite (in WAL mode) handles concurrent access correctly
for this workload.
"""

import json
from typing import List, Optional

import aiosqlite

from config import DATABASE_PATH, now_iso


async def init_db() -> None:
    """Create tables and indexes if they don't already exist. Call at startup."""
    async with aiosqlite.connect(DATABASE_PATH) as db:
        await db.execute("PRAGMA journal_mode=WAL")
        await db.execute(
            """
            CREATE TABLE IF NOT EXISTS rooms (
                room_id TEXT PRIMARY KEY,
                created_at TEXT NOT NULL
            )
            """
        )
        await db.execute(
            """
            CREATE TABLE IF NOT EXISTS strokes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                room_id TEXT NOT NULL,
                stroke_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                username TEXT NOT NULL,
                color TEXT NOT NULL,
                width REAL NOT NULL,
                tool TEXT NOT NULL,
                points TEXT NOT NULL,
                created_at TEXT NOT NULL,
                FOREIGN KEY (room_id) REFERENCES rooms (room_id)
            )
            """
        )
        await db.execute(
            "CREATE INDEX IF NOT EXISTS idx_strokes_room_id ON strokes (room_id)"
        )
        await db.commit()


async def ensure_room_exists(room_id: str) -> None:
    """Insert a room row if one doesn't already exist for this room_id."""
    async with aiosqlite.connect(DATABASE_PATH) as db:
        cursor = await db.execute(
            "SELECT room_id FROM rooms WHERE room_id = ?", (room_id,)
        )
        row = await cursor.fetchone()
        if row is None:
            await db.execute(
                "INSERT INTO rooms (room_id, created_at) VALUES (?, ?)",
                (room_id, now_iso()),
            )
            await db.commit()


async def save_stroke(room_id: str, stroke: dict) -> None:
    """Persist a completed stroke to the database."""
    async with aiosqlite.connect(DATABASE_PATH) as db:
        await db.execute(
            """
            INSERT INTO strokes
                (room_id, stroke_id, user_id, username, color, width, tool, points, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                room_id,
                stroke["strokeId"],
                stroke["userId"],
                stroke["username"],
                stroke["color"],
                stroke["width"],
                stroke["tool"],
                json.dumps(stroke["points"]),
                stroke["createdAt"],
            ),
        )
        await db.commit()


async def get_strokes(room_id: str) -> List[dict]:
    """Return all strokes for a room, in creation order, for canvas replay."""
    async with aiosqlite.connect(DATABASE_PATH) as db:
        db.row_factory = aiosqlite.Row
        cursor = await db.execute(
            "SELECT * FROM strokes WHERE room_id = ? ORDER BY id ASC",
            (room_id,),
        )
        rows = await cursor.fetchall()
        strokes = []
        for row in rows:
            strokes.append(
                {
                    "strokeId": row["stroke_id"],
                    "userId": row["user_id"],
                    "username": row["username"],
                    "color": row["color"],
                    "width": row["width"],
                    "tool": row["tool"],
                    "points": json.loads(row["points"]),
                    "createdAt": row["created_at"],
                }
            )
        return strokes


async def delete_stroke_by_id(room_id: str, stroke_id: str) -> None:
    """Remove a single stroke by its stroke_id (used for undo)."""
    async with aiosqlite.connect(DATABASE_PATH) as db:
        await db.execute(
            "DELETE FROM strokes WHERE room_id = ? AND stroke_id = ?",
            (room_id, stroke_id),
        )
        await db.commit()


async def get_last_stroke_by_user(room_id: str, user_id: str) -> Optional[dict]:
    """Fetch the most recently created stroke by a specific user in a room."""
    async with aiosqlite.connect(DATABASE_PATH) as db:
        db.row_factory = aiosqlite.Row
        cursor = await db.execute(
            """
            SELECT * FROM strokes
            WHERE room_id = ? AND user_id = ?
            ORDER BY id DESC LIMIT 1
            """,
            (room_id, user_id),
        )
        row = await cursor.fetchone()
        if row is None:
            return None
        return {
            "strokeId": row["stroke_id"],
            "userId": row["user_id"],
            "username": row["username"],
            "color": row["color"],
            "width": row["width"],
            "tool": row["tool"],
            "points": json.loads(row["points"]),
            "createdAt": row["created_at"],
        }


async def clear_strokes(room_id: str) -> None:
    """Delete all strokes for a room (whiteboard clear action)."""
    async with aiosqlite.connect(DATABASE_PATH) as db:
        await db.execute("DELETE FROM strokes WHERE room_id = ?", (room_id,))
        await db.commit()


async def count_strokes(room_id: str) -> int:
    """Return the number of persisted strokes for a room."""
    async with aiosqlite.connect(DATABASE_PATH) as db:
        cursor = await db.execute(
            "SELECT COUNT(*) FROM strokes WHERE room_id = ?", (room_id,)
        )
        row = await cursor.fetchone()
        return row[0] if row else 0