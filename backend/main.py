"""
Collaborative Whiteboard Backend — FastAPI application entry point.

Wires together config, database, and the connection manager into the
REST + WebSocket API. Business logic lives in database.py (persistence)
and manager.py (in-memory fan-out); this file focuses on routing,
request validation, and orchestration.
"""

import json
import uuid
from contextlib import asynccontextmanager
from typing import Optional

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException, Query, status
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from config import (
    MAX_ROOM_ID_LENGTH,
    MAX_USERNAME_LENGTH,
    MAX_POINTS_PER_STROKE,
    MIN_STROKE_WIDTH,
    MAX_STROKE_WIDTH,
    generate_username,
    generate_color,
    now_iso,
)
from database import (
    init_db,
    ensure_room_exists,
    save_stroke,
    get_strokes,
    delete_stroke_by_id,
    get_last_stroke_by_user,
    clear_strokes,
    count_strokes,
    DATABASE_PATH,
)
import aiosqlite
from manager import manager

# ---------------------------------------------------------------------------
# App setup
# ---------------------------------------------------------------------------

@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    yield


app = FastAPI(
    title="Collaborative Whiteboard API",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class CreateRoomResponse(BaseModel):
    room_id: str
    created_at: str


class RoomInfoResponse(BaseModel):
    room_id: str
    stroke_count: int
    active_users: int


# ---------------------------------------------------------------------------
# REST endpoints
# ---------------------------------------------------------------------------

@app.get("/")
async def root():
    return {
        "service": "Collaborative Whiteboard API",
        "status": "running",
        "version": "1.0.0",
    }


@app.get("/api/health")
async def health_check():
    return {"status": "ok", "timestamp": now_iso()}


@app.post("/api/rooms", response_model=CreateRoomResponse, status_code=status.HTTP_201_CREATED)
async def create_room():
    room_id = uuid.uuid4().hex[:10]
    created_at = now_iso()
    async with aiosqlite.connect(DATABASE_PATH) as db:
        await db.execute(
            "INSERT INTO rooms (room_id, created_at) VALUES (?, ?)",
            (room_id, created_at),
        )
        await db.commit()
    return CreateRoomResponse(room_id=room_id, created_at=created_at)


@app.get("/api/rooms/{room_id}", response_model=RoomInfoResponse)
async def get_room_info(room_id: str):
    async with aiosqlite.connect(DATABASE_PATH) as db:
        cursor = await db.execute(
            "SELECT room_id FROM rooms WHERE room_id = ?", (room_id,)
        )
        row = await cursor.fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Room not found")

    stroke_count = await count_strokes(room_id)
    active_users = len(manager.get_room_users(room_id))
    return RoomInfoResponse(
        room_id=room_id,
        stroke_count=stroke_count,
        active_users=active_users,
    )


@app.get("/api/rooms/{room_id}/strokes")
async def get_room_strokes(room_id: str):
    strokes = await get_strokes(room_id)
    return {"room_id": room_id, "strokes": strokes}


@app.delete("/api/rooms/{room_id}/strokes", status_code=status.HTTP_204_NO_CONTENT)
async def clear_room_strokes(room_id: str):
    await clear_strokes(room_id)
    await manager.broadcast(
        room_id,
        {"type": "clear", "payload": {"userId": None, "username": "system"}},
    )
    return None


# ---------------------------------------------------------------------------
# WebSocket endpoint
# ---------------------------------------------------------------------------

@app.websocket("/ws/{room_id}")
async def websocket_endpoint(
    websocket: WebSocket,
    room_id: str,
    username: Optional[str] = Query(default=None),
):
    room_id = room_id.strip()
    if not room_id or len(room_id) > MAX_ROOM_ID_LENGTH:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return

    client_id = str(uuid.uuid4())
    display_name = (username or "").strip()[:MAX_USERNAME_LENGTH] or generate_username()
    color = generate_color()

   

    await manager.connect(room_id, client_id, websocket, display_name, color)
   

    try:
        await ensure_room_exists(room_id)
        history = await get_strokes(room_id)
        await manager.send_personal(
            websocket,
            {
                "type": "init",
                "payload": {
                    "clientId": client_id,
                    "username": display_name,
                    "color": color,
                    "users": manager.get_room_users(room_id),
                    "strokes": history,
                },
            },
        )

        await manager.broadcast(
            room_id,
            {
                "type": "user_joined",
                "payload": {"userId": client_id, "username": display_name, "color": color},
            },
            exclude=client_id,
        )

        while True:
            raw_message = await websocket.receive_text()

            try:
                message = json.loads(raw_message)
            except json.JSONDecodeError:
                await manager.send_personal(
                    websocket,
                    {"type": "error", "payload": {"message": "Invalid JSON"}},
                )
                continue

            if not isinstance(message, dict):
                continue

            msg_type = message.get("type")

            # --- Stroke: a completed pen/eraser path -----------------------
            if msg_type == "stroke":
                payload = message.get("payload", {})
                points = payload.get("points")
                tool = payload.get("tool")
                color_val = payload.get("color")
                width = payload.get("width")
                stroke_id = payload.get("strokeId") or str(uuid.uuid4())

                valid = (
                    isinstance(points, list)
                    and len(points) > 0
                    and tool in ("pen", "eraser")
                    and isinstance(color_val, str)
                    and isinstance(width, (int, float))
                )
                if not valid:
                    await manager.send_personal(
                        websocket,
                        {"type": "error", "payload": {"message": "Invalid stroke payload"}},
                    )
                    continue

                sanitized_points = []
                for point in points[:MAX_POINTS_PER_STROKE]:
                    try:
                        x = float(point["x"])
                        y = float(point["y"])
                    except (KeyError, TypeError, ValueError):
                        continue
                    sanitized_points.append({"x": x, "y": y})

                if not sanitized_points:
                    continue

                clamped_width = max(MIN_STROKE_WIDTH, min(MAX_STROKE_WIDTH, float(width)))

                stroke = {
                    "strokeId": stroke_id,
                    "userId": client_id,
                    "username": display_name,
                    "color": color_val,
                    "width": clamped_width,
                    "tool": tool,
                    "points": sanitized_points,
                    "createdAt": now_iso(),
                }

                await save_stroke(room_id, stroke)
                manager.clear_redo(room_id, client_id)
                await manager.broadcast(room_id, {"type": "stroke", "payload": stroke})

            # --- Live cursor position (not persisted) -----------------------
            elif msg_type == "cursor":
                payload = message.get("payload", {})
                try:
                    x = float(payload.get("x"))
                    y = float(payload.get("y"))
                except (TypeError, ValueError):
                    continue

                await manager.broadcast(
                    room_id,
                    {
                        "type": "cursor",
                        "payload": {
                            "userId": client_id,
                            "username": display_name,
                            "color": color,
                            "x": x,
                            "y": y,
                        },
                    },
                    exclude=client_id,
                )

            # --- Clear the whole board ---------------------------------------
            elif msg_type == "clear":
                await clear_strokes(room_id)
                manager.clear_redo(room_id, client_id)
                await manager.broadcast(
                    room_id,
                    {"type": "clear", "payload": {"userId": client_id, "username": display_name}},
                )

            # --- Undo the sender's last stroke ---------------------------------------
            elif msg_type == "undo":
                last_stroke = await get_last_stroke_by_user(room_id, client_id)
                if last_stroke is None:
                    await manager.send_personal(
                        websocket,
                        {"type": "error", "payload": {"message": "Nothing to undo"}},
                    )
                    continue
                await delete_stroke_by_id(room_id, last_stroke["strokeId"])
                manager.push_redo(room_id, client_id, last_stroke)
                await manager.broadcast(
                    room_id,
                    {"type": "undo", "payload": {"strokeId": last_stroke["strokeId"], "userId": client_id}},
                )

            # --- Redo the sender's last undone stroke --------------------------------
            elif msg_type == "redo":
                stroke = manager.pop_redo(room_id, client_id)
                if stroke is None:
                    await manager.send_personal(
                        websocket,
                        {"type": "error", "payload": {"message": "Nothing to redo"}},
                    )
                    continue
                await save_stroke(room_id, stroke)
                await manager.broadcast(room_id, {"type": "redo", "payload": stroke})

            # --- Keepalive ----------------------------------------------------------
            elif msg_type == "ping":
                await manager.send_personal(websocket, {"type": "pong", "payload": {}})

            else:
                await manager.send_personal(
                    websocket,
                    {"type": "error", "payload": {"message": f"Unknown message type: {msg_type}"}},
                )

    except WebSocketDisconnect:
        pass
    except Exception:
        await manager.send_personal(
            websocket,
            {"type": "error", "payload": {"message": "Server error"}},
        )
    finally:
        await manager.disconnect(room_id, client_id)
        await manager.broadcast(
            room_id,
            {"type": "user_left", "payload": {"userId": client_id, "username": display_name}},
        )


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "main:app",
        host="0.0.0.0",
        port=8000,
        reload=True,
        reload_excludes=[
            "*.db",
            "*.db-wal",
            "*.db-shm",
            "*.db-journal",
        ],
    )