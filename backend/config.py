"""
Configuration & shared constants for the Collaborative Whiteboard backend.
"""

import random
from datetime import datetime, timezone

# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------

DATABASE_PATH = "whiteboard.db"

# ---------------------------------------------------------------------------
# Validation limits
# ---------------------------------------------------------------------------

MAX_ROOM_ID_LENGTH = 64
MAX_USERNAME_LENGTH = 24
MAX_POINTS_PER_STROKE = 5000
MIN_STROKE_WIDTH = 1.0
MAX_STROKE_WIDTH = 100.0
MAX_REDO_STACK_SIZE = 50

# ---------------------------------------------------------------------------
# Random identity generation (color + username assigned per connection)
# ---------------------------------------------------------------------------

USER_COLORS = [
    "#E63946", "#F4A261", "#2A9D8F", "#264653", "#E76F51",
    "#8E44AD", "#3498DB", "#16A085", "#D35400", "#C0392B",
    "#2980B9", "#27AE60", "#F39C12", "#9B59B6", "#1ABC9C",
]

ADJECTIVES = [
    "Swift", "Silent", "Clever", "Brave", "Calm", "Eager",
    "Gentle", "Jolly", "Keen", "Lively", "Nimble", "Witty",
]

ANIMALS = [
    "Fox", "Owl", "Wolf", "Falcon", "Otter", "Lynx",
    "Heron", "Panda", "Tiger", "Whale", "Hawk", "Badger",
]


def generate_username() -> str:
    """Generate a random, friendly display name for anonymous users."""
    return f"{random.choice(ADJECTIVES)}{random.choice(ANIMALS)}{random.randint(10, 99)}"


def generate_color() -> str:
    """Assign a random color from the fixed palette to a new connection."""
    return random.choice(USER_COLORS)


def now_iso() -> str:
    """Current UTC timestamp in ISO-8601 format."""
    return datetime.now(timezone.utc).isoformat()