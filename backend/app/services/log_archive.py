"""Rolling time windows for operational records. The source records remain available."""

from datetime import datetime, timedelta
from typing import Literal

from sqlalchemy.orm import InstrumentedAttribute
from sqlalchemy.sql.elements import ColumnElement

from app.db.utils import utc_now

LogWindow = Literal["recent", "archived"]


def in_log_window(
    timestamp: InstrumentedAttribute[datetime], window: LogWindow
) -> ColumnElement[bool]:
    cutoff = utc_now() - timedelta(days=7)
    return timestamp < cutoff if window == "archived" else timestamp >= cutoff
