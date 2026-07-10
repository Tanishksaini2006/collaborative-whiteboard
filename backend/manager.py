"""
In-memory connection management for the Collaborative Whiteboard backend.

Tracks active WebSocket connections per room, user presence metadata,
and per-user redo stacks. This state is intentionally NOT persisted to
SQLite — it only needs to live as long as the process does, since it
reflects "who is currently connected," not "what has been drawn."
"""

import asyncio
import json
from typing import Dict, List, Optional

from fastapi import WebSocket

from config import MAX_REDO_STACK_SIZE


class ConnectionManager:
    def __init__(self) -> None:
        # room_id -> { client_id -> WebSocket }
        self.active_connections: Dict[str, Dict[str, WebSocket]] = {}
        # room_id -> { client_id -> {userId, username, color} }
        self.user_meta: Dict[str, Dict[str, dict]] = {}
        # room_id -> { client_id -> [stroke, stroke, ...] }
        self.redo_stacks: Dict[str, Dict[str, List[dict]]] = {}
        self._lock = asyncio.Lock()

    async def connect(
        self,
        room_id: str,
        client_id: str,
        websocket: WebSocket,
        username: str,
        color: str,
    ) -> None:
        """Accept the WebSocket handshake and register the client in-memory."""
        await websocket.accept()
        async with self._lock:
            self.active_connections.setdefault(room_id, {})[client_id] = websocket
            self.user_meta.setdefault(room_id, {})[client_id] = {
                "userId": client_id,
                "username": username,
                "color": color,
            }
            self.redo_stacks.setdefault(room_id, {}).setdefault(client_id, [])

    async def disconnect(self, room_id: str, client_id: str) -> None:
        """Remove a client from all in-memory tracking structures."""
        async with self._lock:
            if room_id in self.active_connections:
                self.active_connections[room_id].pop(client_id, None)
                if not self.active_connections[room_id]:
                    del self.active_connections[room_id]
            if room_id in self.user_meta:
                self.user_meta[room_id].pop(client_id, None)
                if not self.user_meta[room_id]:
                    del self.user_meta[room_id]
            if room_id in self.redo_stacks:
                self.redo_stacks[room_id].pop(client_id, None)
                if not self.redo_stacks[room_id]:
                    del self.redo_stacks[room_id]

    def get_room_users(self, room_id: str) -> List[dict]:
        """Return presence metadata for all currently connected users in a room."""
        return list(self.user_meta.get(room_id, {}).values())

    async def broadcast(
        self, room_id: str, message: dict, exclude: Optional[str] = None
    ) -> None:
        """Send a JSON message to every connected client in a room, optionally
        skipping one client_id (typically the sender)."""
        connections = self.active_connections.get(room_id, {})
        stale: List[str] = []
        payload = json.dumps(message)
        for client_id, websocket in list(connections.items()):
            if client_id == exclude:
                continue
            try:
                await websocket.send_text(payload)
            except Exception:
                stale.append(client_id)
        for client_id in stale:
            await self.disconnect(room_id, client_id)

    async def send_personal(self, websocket: WebSocket, message: dict) -> None:
        """Send a JSON message to a single client, ignoring send failures."""
        try:
            await websocket.send_text(json.dumps(message))
        except Exception:
            pass

    def push_redo(self, room_id: str, user_id: str, stroke: dict) -> None:
        """Push an undone stroke onto that user's redo stack."""
        stack = self.redo_stacks.setdefault(room_id, {}).setdefault(user_id, [])
        stack.append(stroke)
        if len(stack) > MAX_REDO_STACK_SIZE:
            stack.pop(0)

    def pop_redo(self, room_id: str, user_id: str) -> Optional[dict]:
        """Pop the most recently undone stroke for redo. None if stack empty."""
        stack = self.redo_stacks.get(room_id, {}).get(user_id, [])
        if stack:
            return stack.pop()
        return None

    def clear_redo(self, room_id: str, user_id: str) -> None:
        """Clear a user's redo stack (called whenever a new stroke is drawn)."""
        if room_id in self.redo_stacks and user_id in self.redo_stacks[room_id]:
            self.redo_stacks[room_id][user_id] = []


# Single shared instance used across the app (imported by main.py)
manager = ConnectionManager()