"""One queue per resource class, exercised via the actual Celery router."""

from pathlib import Path
from queue import Empty
from uuid import uuid4

import pytest
import yaml
from celery import current_app
from pydantic import ValidationError

from app.core.config import Settings
from app.worker import celery_app as worker
from app.worker.tasks.ai_workspace import execute_workspace


@pytest.mark.parametrize("queue", ["default", "ocr", "parse", "notifications", "ai,default"])
def test_ai_queue_must_be_independent(queue):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, celery_ai_queue=queue)


def test_workers_are_isolated(monkeypatch):
    root = Path(__file__).resolve().parents[2]
    services = yaml.safe_load((root / "docker-compose.yml").read_text(encoding="utf8"))["services"]
    consumer = services["ai_worker"]
    queue = services["worker"]["environment"]["CELERY_AI_QUEUE"]
    assert f"--queues={queue}" in consumer["command"]
    assert "--concurrency=1" in consumer["command"]
    assert "--prefetch-multiplier=1" in consumer["command"]
    assert not consumer.get("ports")
    assert consumer["volumes"] == ["upload_storage:/data/uploads:ro"]
    assert consumer["environment"]["STORAGE_ROOT"] == "/data/uploads"
    assert f"--destination={queue}@$$HOSTNAME" in consumer["healthcheck"]["test"][1]
    settings = Settings(
        _env_file=None,
        celery_ai_queue=queue,
        celery_task_always_eager=False,
        celery_broker_url="memory://",
        celery_result_backend="cache+memory://",
        celery_default_queue=uuid4().hex,
    )
    monkeypatch.setattr(worker, "get_settings", lambda: settings)
    previous = current_app._get_current_object()
    app = worker._make_celery()
    previous.set_current()
    try:
        with app.connection_for_write() as conn:
            default = conn.SimpleQueue(settings.celery_default_queue)
            dedicated = conn.SimpleQueue(queue)
            try:
                app.tasks[execute_workspace.name].delay(str(uuid4()))
                app.send_task("ai_workspace.recover")
                app.send_task("ops.worker_heartbeat")
                for q, expected in (
                    (default, "ai_workspace.recover"),
                    (default, "ops.worker_heartbeat"),
                    (dedicated, execute_workspace.name),
                ):
                    message = q.get(block=False)
                    assert message.headers["task"] == expected
                    message.ack()
                for q in (default, dedicated):
                    with pytest.raises(Empty):
                        q.get(block=False)
            finally:
                default.close()
                dedicated.close()
    finally:
        app.close()
