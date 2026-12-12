from __future__ import annotations

import asyncio
import io
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
MCP_ROOT = ROOT / "mcp_server"
if str(MCP_ROOT) not in sys.path:
    sys.path.insert(0, str(MCP_ROOT))

import server
import tools
import client as mcp_client
from config import Settings


def test_stdio_round_trips_utf8_over_windows_legacy_pipes(monkeypatch: pytest.MonkeyPatch) -> None:
    prompt = "Revisión de música 🎵"
    request = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": "echo", "arguments": {"text": prompt}}}
    sent = io.BytesIO((json.dumps(request, ensure_ascii=False) + "\n").encode())
    received = io.BytesIO()

    async def echo(text):
        assert text == prompt
        return "Listo ✅"

    monkeypatch.setitem(server.TOOL_FUNCTIONS, "echo", echo)
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(sent, encoding="cp1252"))
    monkeypatch.setattr(sys, "stdout", io.TextIOWrapper(received, encoding="cp1252"))
    server.main()
    result = json.loads(received.getvalue())["result"]
    assert not result["isError"] and result["content"][0]["text"] == "Listo ✅"


def test_tool_schema_resolves_future_annotations() -> None:
    schema = server._tool_schema(tools.context_workspace_spawn_agent)["inputSchema"]

    assert schema["properties"]["project_dir"] == {"type": "string"}
    assert schema["properties"]["task"] == {"type": "string"}
    assert schema["properties"]["agent_type"] == {"type": "string"}
    assert schema["properties"]["context_mode"] == {"type": "string"}
    assert schema["properties"]["context"] == {
        "anyOf": [{"type": "string"}, {"type": "null"}]
    }
    assert schema["properties"]["open_workspace"] == {"type": "boolean"}
    assert schema["properties"]["model"] == {
        "anyOf": [{"type": "string"}, {"type": "null"}]
    }
    # The legacy backend run path and its knobs are gone; spawns are always visible.
    for removed in ("visible_terminal", "memory_query", "timeout_seconds"):
        assert removed not in schema["properties"]
    assert schema["required"] == ["project_dir", "task"]


def test_stdio_server_exposes_the_shared_tool_list() -> None:
    assert list(server.TOOL_FUNCTIONS) == [tool.__name__ for tool in tools.TOOLS]
    for name in (
        "context_workspace_ask_hermes",
        "context_workspace_send_message",
        "context_workspace_list_messages",
        "context_workspace_read_agent_session",
    ):
        assert name in server.TOOL_FUNCTIONS
    for removed in (
        "context_workspace_create_context_bundle",
        "context_workspace_get_context_bundle",
        "context_workspace_list_runs",
        "context_workspace_get_run",
        "context_workspace_cancel_run",
        "context_workspace_read_artifact",
        "context_workspace_wait_for_run",
        "context_workspace_write_recall_cache",
        "context_workspace_read_recall_cache",
        "context_workspace_clear_recall_cache",
    ):
        assert removed not in server.TOOL_FUNCTIONS
        assert not hasattr(tools, removed)


def test_agent_session_tool_schema_includes_filters() -> None:
    schema = server._tool_schema(tools.context_workspace_list_agent_sessions)["inputSchema"]

    assert schema["properties"]["project_dir"] == {"type": "string"}
    assert schema["properties"]["provider"] == {
        "anyOf": [{"type": "string"}, {"type": "null"}]
    }
    assert schema["properties"]["query"] == {"type": "string"}
    assert schema["properties"]["limit"] == {"type": "integer"}
    assert schema["required"] == ["project_dir"]


def test_ask_hermes_tool_schema_requires_project_and_question() -> None:
    schema = server._tool_schema(tools.context_workspace_ask_hermes)["inputSchema"]

    assert schema["properties"]["project_dir"] == {"type": "string"}
    assert schema["properties"]["question"] == {"type": "string"}
    assert schema["properties"]["context"] == {
        "anyOf": [{"type": "string"}, {"type": "null"}]
    }
    assert schema["properties"]["session_id"] == {
        "anyOf": [{"type": "string"}, {"type": "null"}]
    }
    assert schema["properties"]["timeout_seconds"] == {"type": "number"}
    assert schema["required"] == ["project_dir", "question"]


def test_spawn_terminal_tool_schema_defaults_to_visible_terminal() -> None:
    schema = server._tool_schema(tools.context_workspace_spawn_terminal)["inputSchema"]

    assert schema["properties"]["project_dir"] == {"type": "string"}
    assert schema["properties"]["kind"] == {"type": "string"}
    assert schema["properties"]["count"] == {"type": "integer"}
    assert schema["properties"]["title"] == {
        "anyOf": [{"type": "string"}, {"type": "null"}]
    }
    assert schema["properties"]["task"] == {
        "anyOf": [{"type": "string"}, {"type": "null"}]
    }
    assert schema["properties"]["resume_session_id"] == {
        "anyOf": [{"type": "string"}, {"type": "null"}]
    }
    assert schema["properties"]["context_mode"] == {
        "anyOf": [{"type": "string"}, {"type": "null"}]
    }
    assert schema["properties"]["context"] == {
        "anyOf": [{"type": "string"}, {"type": "null"}]
    }
    assert schema["properties"]["open_workspace"] == {"type": "boolean"}
    assert schema["properties"]["model"] == {
        "anyOf": [{"type": "string"}, {"type": "null"}]
    }
    assert schema["required"] == ["project_dir"]


def test_open_workspace_tool_schema() -> None:
    schema = server._tool_schema(tools.context_workspace_open_workspace)["inputSchema"]

    assert schema["properties"]["project_dir"] == {"type": "string"}
    assert schema["properties"]["select"] == {"type": "boolean"}
    assert schema["required"] == ["project_dir"]


def test_spawn_terminals_batch_tool_schema() -> None:
    schema = server._tool_schema(tools.context_workspace_spawn_terminals_batch)["inputSchema"]

    assert schema["properties"]["project_dir"] == {"type": "string"}
    assert schema["properties"]["specs"] == {"type": "array", "items": {"type": "object"}}
    assert schema["properties"]["open_workspace"] == {"type": "boolean"}
    assert schema["required"] == ["project_dir", "specs"]


def test_list_live_terminals_tool_schema_accepts_optional_project_dir() -> None:
    schema = server._tool_schema(tools.context_workspace_list_live_terminals)["inputSchema"]

    assert schema["properties"]["project_dir"] == {
        "anyOf": [{"type": "string"}, {"type": "null"}]
    }
    assert "required" not in schema


def test_inject_terminal_input_tool_schema_requires_target_and_text() -> None:
    schema = server._tool_schema(tools.context_workspace_inject_terminal_input)["inputSchema"]

    assert schema["properties"]["target"] == {"type": "string"}
    assert schema["properties"]["text"] == {"type": "string"}
    assert schema["required"] == ["target", "text"]


def test_kill_terminal_tool_schema_requires_target() -> None:
    schema = server._tool_schema(tools.context_workspace_kill_terminal)["inputSchema"]

    assert schema["properties"]["target"] == {"type": "string"}
    assert schema["required"] == ["target"]


def test_close_workspace_tool_schema_requires_project_dir() -> None:
    schema = server._tool_schema(tools.context_workspace_close_workspace)["inputSchema"]

    assert schema["properties"]["project_dir"] == {"type": "string"}
    assert schema["required"] == ["project_dir"]


def test_read_agent_session_tool_schema() -> None:
    schema = server._tool_schema(tools.context_workspace_read_agent_session)["inputSchema"]

    assert schema["properties"]["provider"] == {"type": "string"}
    assert schema["properties"]["session_id"] == {"type": "string"}
    assert schema["properties"]["max_bytes"] == {"type": "integer"}
    assert schema["required"] == ["provider", "session_id"]


def test_spawn_agent_defaults_to_visible_terminal(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[dict[str, object]] = []

    async def fake_spawn_terminal(**kwargs: object) -> dict[str, object]:
        calls.append(kwargs)
        return {"sessions": [{"id": "terminal-1"}]}

    monkeypatch.setattr(tools, "context_workspace_spawn_terminal", fake_spawn_terminal)

    result = asyncio.run(tools.context_workspace_spawn_agent(str(tmp_path), "Optimize About page", agent_type="opencode"))

    assert result["mode"] == "visible_terminal"
    assert calls == [
        {
            "project_dir": str(tmp_path),
            "kind": "opencode",
            "count": 1,
            "title": "OpenCode: Optimize About page",
            "session_label": "New",
            "task": "Optimize About page",
            "context_mode": "task",
            "context": None,
            "open_workspace": False,
            "model": None,
        }
    ]


def test_spawn_agent_can_request_workspace_open(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[dict[str, object]] = []

    async def fake_spawn_terminal(**kwargs: object) -> dict[str, object]:
        calls.append(kwargs)
        return {"sessions": [{"id": "terminal-1"}]}

    monkeypatch.setattr(tools, "context_workspace_spawn_terminal", fake_spawn_terminal)

    asyncio.run(
        tools.context_workspace_spawn_agent(
            str(tmp_path),
            "Investigate",
            agent_type="codex",
            open_workspace=True,
        )
    )

    assert calls[0]["open_workspace"] is True


@pytest.mark.parametrize("agent_type", ["gemini", "Gemini", "agy", "antigravity"])
def test_spawn_agent_launches_gemini(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, agent_type: str) -> None:
    calls: list[dict[str, object]] = []

    async def fake_spawn_terminal(**kwargs: object) -> dict[str, object]:
        calls.append(kwargs)
        return {"sessions": [{"id": "terminal-1"}]}

    monkeypatch.setattr(tools, "context_workspace_spawn_terminal", fake_spawn_terminal)

    asyncio.run(
        tools.context_workspace_spawn_agent(
            str(tmp_path), "Review MCP routing", agent_type=agent_type, model="gemini-4-neon-high"
        )
    )

    assert calls[0]["kind"] == "gemini"
    assert calls[0]["title"] == "Gemini: Review MCP routing"
    assert calls[0]["session_label"] == "New"
    assert calls[0]["model"] == "gemini-4-neon-high"


def test_spawn_terminals_batch_labels_new_gemini_panes(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[dict[str, object]] = []

    async def fake_spawn_terminal(**kwargs: object) -> dict[str, object]:
        calls.append(kwargs)
        return {"sessions": [{"id": f"terminal-{len(calls)}"}]}

    monkeypatch.setattr(tools, "context_workspace_spawn_terminal", fake_spawn_terminal)

    asyncio.run(tools.context_workspace_spawn_terminals_batch(str(tmp_path), [{"kind": "gemini", "count": 2}]))

    assert [(call["kind"], call["count"], call["session_label"]) for call in calls] == [("gemini", 2, "New")]


@pytest.mark.parametrize("agent_type", ["athena", "athena-code", "Athena Code"])
def test_spawn_agent_rejects_athena_code(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, agent_type: str) -> None:
    calls: list[dict[str, object]] = []

    async def fake_spawn_terminal(**kwargs: object) -> dict[str, object]:
        calls.append(kwargs)
        return {"sessions": [{"id": "terminal-1"}]}

    monkeypatch.setattr(tools, "context_workspace_spawn_terminal", fake_spawn_terminal)

    with pytest.raises(ValueError, match="Unsupported agent type"):
        asyncio.run(tools.context_workspace_spawn_agent(str(tmp_path), "Review MCP routing", agent_type=agent_type))

    assert calls == []


def test_spawn_terminal_rejects_athena_code_kind(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[tuple[str, dict[str, object]]] = []

    class FakeElectronClient:
        async def post(self, path: str, json_body: dict[str, object]) -> dict[str, object]:
            calls.append((path, json_body))
            return {"sessions": [{"id": "terminal-1"}]}

    monkeypatch.setattr(tools, "ContextWorkspaceElectronClient", FakeElectronClient)

    with pytest.raises(ValueError, match="Unsupported agent type"):
        asyncio.run(tools.context_workspace_spawn_terminal(str(tmp_path), kind="Athena Code"))

    assert calls == []


def test_open_workspace_posts_to_electron_control(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[tuple[str, dict[str, object]]] = []

    class FakeElectronClient:
        async def post(self, path: str, json_body: dict[str, object]) -> dict[str, object]:
            calls.append((path, json_body))
            return {"workspace": {"nativePath": json_body["project_dir"]}, "selected": json_body["select"]}

    monkeypatch.setattr(tools, "ContextWorkspaceElectronClient", FakeElectronClient)

    result = asyncio.run(tools.context_workspace_open_workspace(str(tmp_path), select=False))

    assert result["selected"] is False
    assert calls == [("/workspaces/open", {"project_dir": str(tmp_path), "select": False})]


def test_kill_terminal_posts_to_electron_control(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, dict[str, object]]] = []

    class FakeElectronClient:
        async def post(self, path: str, json_body: dict[str, object]) -> dict[str, object]:
            calls.append((path, json_body))
            return {"killed": True}

    monkeypatch.setattr(tools, "ContextWorkspaceElectronClient", FakeElectronClient)

    result = asyncio.run(tools.context_workspace_kill_terminal("terminal-1"))

    assert result["killed"] is True
    assert calls == [("/terminals/kill", {"target": "terminal-1"})]


def test_close_workspace_posts_to_electron_control(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[tuple[str, dict[str, object]]] = []

    class FakeElectronClient:
        async def post(self, path: str, json_body: dict[str, object]) -> dict[str, object]:
            calls.append((path, json_body))
            return {"closed": True}

    monkeypatch.setattr(tools, "ContextWorkspaceElectronClient", FakeElectronClient)

    result = asyncio.run(tools.context_workspace_close_workspace(str(tmp_path)))

    assert result["closed"] is True
    assert calls == [("/workspaces/close", {"project_dir": str(tmp_path)})]


@pytest.mark.parametrize("count", [0, -1, 1.5, True, 9])
def test_invalid_spawn_count_fails_before_any_workspace_or_terminal_action(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, count,
) -> None:
    monkeypatch.setattr(tools, "ContextWorkspaceElectronClient", lambda: pytest.fail("unexpected control request"))
    with pytest.raises(ValueError, match="count"):
        asyncio.run(tools.context_workspace_spawn_terminal(str(tmp_path), count=count))
    with pytest.raises(ValueError, match="count"):
        asyncio.run(tools.context_workspace_spawn_terminals_batch(
            str(tmp_path), [{"kind": "codex"}, {"kind": "codex", "count": count}], open_workspace=True,
        ))


def test_compatible_batch_specs_do_not_merge_past_electron_request_limit() -> None:
    specs = [{"kind": "codex", "count": n} for n in (5, 5, 3)]
    assert [group["count"] for group in tools._group_batch_spawn_specs(specs)] == [5, 8]


def test_live_terminal_filter_handles_equivalent_paths(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    class FakeControl:
        async def get(self, path):
            return {"terminals": [
                {"id": "wanted", "workspace": tmp_path.as_posix() + "/"},
                {"id": "other", "workspace": str(tmp_path / "subdirectory")},
                {"id": "missing"},
            ]}

    monkeypatch.setattr(tools, "ContextWorkspaceElectronClient", FakeControl)
    result = asyncio.run(tools.context_workspace_list_live_terminals(str(tmp_path)))
    assert [terminal["id"] for terminal in result["terminals"]] == ["wanted"]


def test_partial_spawn_reports_running_ids_without_repeating_the_batch(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls = []

    async def post(self, url: str, **kwargs):
        calls.append(kwargs["json"]["kind"])
        request = mcp_client.httpx.Request("POST", url)
        if len(calls) == 1:
            return mcp_client.httpx.Response(200, request=request, json={"sessions": [{"id": "pane-1"}]})
        return mcp_client.httpx.Response(500, request=request, json={
            "sessions": [{"id": "pane-2", "initialTask": "private instructions"}],
            "error": "failed", "failed": {"id": "not-running"},
        })

    monkeypatch.setattr(mcp_client, "get_electron_control_url", lambda settings: "http://localhost:1234")
    monkeypatch.setattr(mcp_client, "get_electron_control_token", lambda settings: None)
    monkeypatch.setattr(mcp_client.httpx.AsyncClient, "post", post)
    result = server._call_tool_response(1, "context_workspace_spawn_terminals_batch", {
        "project_dir": str(tmp_path),
        "specs": [{"kind": "codex"}, {"kind": "claude", "count": 2}, {"kind": "gemini"}],
    })["result"]
    assert result["isError"] is True
    assert calls == ["codex", "claude"]
    text = result["content"][0]["text"]
    assert "pane-1" in text and "pane-2" in text
    assert "private instructions" not in text and "not-running" not in text


def test_spawn_terminals_batch_groups_compatible_specs(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[dict[str, object]] = []

    async def fake_spawn_terminal(**kwargs: object) -> dict[str, object]:
        calls.append(kwargs)
        return {"sessions": [{"id": f"terminal-{len(calls)}"}]}

    monkeypatch.setattr(tools, "context_workspace_spawn_terminal", fake_spawn_terminal)

    result = asyncio.run(
        tools.context_workspace_spawn_terminals_batch(
            str(tmp_path),
            [
                {"kind": "opencode", "count": 1, "task": "Investigate videos"},
                {"kind": "opencode", "count": 1, "task": "Investigate videos"},
                {"kind": "codex", "count": 1, "task": "Fix build"},
            ],
        )
    )

    assert result["mode"] == "visible_terminal_batch"
    assert result["spawn_calls"] == 2
    assert [session["id"] for session in result["sessions"]] == ["terminal-1", "terminal-2"]
    assert calls == [
        {
            "project_dir": str(tmp_path),
            "kind": "opencode",
            "count": 2,
            "title": None,
            "task": "Investigate videos",
            "resume_session_id": None,
            "session_label": "New",
            "context_mode": "task",
            "context": None,
            "model": None,
        },
        {
            "project_dir": str(tmp_path),
            "kind": "codex",
            "count": 1,
            "title": None,
            "task": "Fix build",
            "resume_session_id": None,
            "session_label": "New",
            "context_mode": "task",
            "context": None,
            "model": None,
        },
    ]


def test_spawn_terminals_batch_defaults_context_from_spec(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[dict[str, object]] = []

    async def fake_spawn_terminal(**kwargs: object) -> dict[str, object]:
        calls.append(kwargs)
        return {"sessions": [{"id": f"terminal-{len(calls)}"}]}

    monkeypatch.setattr(tools, "context_workspace_spawn_terminal", fake_spawn_terminal)

    asyncio.run(
        tools.context_workspace_spawn_terminals_batch(
            str(tmp_path),
            [
                {"kind": "opencode", "task": "Review auth"},
                {"kind": "opencode", "task": "Review auth", "context": "Use this prior decision."},
                {"kind": "opencode"},
            ],
        )
    )

    assert [call["context_mode"] for call in calls] == ["task", "curated", None]


@pytest.mark.parametrize("mode", ["immersive", "immersive_curated", "bogus"])
def test_spawn_terminals_batch_rejects_unsupported_context_mode(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    mode: str,
) -> None:
    async def fake_spawn_terminal(**kwargs: object) -> dict[str, object]:  # pragma: no cover
        raise AssertionError("spawn must not be attempted for an unsupported context mode")

    monkeypatch.setattr(tools, "context_workspace_spawn_terminal", fake_spawn_terminal)

    with pytest.raises(ValueError, match="Unsupported context_mode"):
        asyncio.run(
            tools.context_workspace_spawn_terminals_batch(
                str(tmp_path),
                [{"kind": "codex", "task": "Fix build", "context_mode": mode}],
            )
        )


@pytest.mark.parametrize("mode", ["immersive", "immersive_curated"])
def test_spawn_agent_rejects_immersive_context_mode(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    mode: str,
) -> None:
    class FakeElectronClient:
        async def post(self, path: str, json_body: dict[str, object]) -> dict[str, object]:  # pragma: no cover
            raise AssertionError("electron client must not be called for an unsupported context mode")

    monkeypatch.setattr(tools, "ContextWorkspaceElectronClient", FakeElectronClient)

    with pytest.raises(ValueError, match="Unsupported context_mode"):
        asyncio.run(tools.context_workspace_spawn_agent(str(tmp_path), "Fix build", context_mode=mode))


def test_spawn_terminal_normalizes_context_mode_case(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[tuple[str, dict[str, object]]] = []

    class FakeElectronClient:
        async def post(self, path: str, json_body: dict[str, object]) -> dict[str, object]:
            calls.append((path, json_body))
            return {"sessions": [{"id": "terminal-1"}]}

    monkeypatch.setattr(tools, "ContextWorkspaceElectronClient", FakeElectronClient)

    asyncio.run(tools.context_workspace_spawn_terminal(str(tmp_path), kind="codex", context_mode=" Curated "))

    assert calls[0][1]["context_mode"] == "curated"


def test_spawn_agent_forwards_explicit_model(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[dict[str, object]] = []

    async def fake_spawn_terminal(**kwargs: object) -> dict[str, object]:
        calls.append(kwargs)
        return {"sessions": [{"id": "terminal-1"}]}

    monkeypatch.setattr(tools, "context_workspace_spawn_terminal", fake_spawn_terminal)

    asyncio.run(
        tools.context_workspace_spawn_agent(
            str(tmp_path),
            "Investigate",
            agent_type="claude",
            model="opus",
        )
    )

    assert calls[0]["model"] == "opus"


def test_spawn_terminal_forwards_model_to_electron(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[tuple[str, dict[str, object]]] = []

    class FakeElectronClient:
        async def post(self, path: str, json_body: dict[str, object]) -> dict[str, object]:
            calls.append((path, json_body))
            return {"sessions": [{"id": "terminal-1"}]}

    monkeypatch.setattr(tools, "ContextWorkspaceElectronClient", FakeElectronClient)

    asyncio.run(tools.context_workspace_spawn_terminal(str(tmp_path), kind="opencode", model="anthropic/claude-opus-4-8"))

    assert calls[0][1]["model"] == "anthropic/claude-opus-4-8"


def test_spawn_terminal_rejects_model_with_whitespace(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    class FakeElectronClient:
        async def post(self, path: str, json_body: dict[str, object]) -> dict[str, object]:  # pragma: no cover
            raise AssertionError("electron client must not be called for an invalid model")

    monkeypatch.setattr(tools, "ContextWorkspaceElectronClient", FakeElectronClient)

    with pytest.raises(ValueError):
        asyncio.run(tools.context_workspace_spawn_terminal(str(tmp_path), kind="codex", model="bad model; rm -rf /"))


def test_spawn_terminals_batch_keeps_distinct_models_separate(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[dict[str, object]] = []

    async def fake_spawn_terminal(**kwargs: object) -> dict[str, object]:
        calls.append(kwargs)
        return {"sessions": [{"id": f"terminal-{len(calls)}"}]}

    monkeypatch.setattr(tools, "context_workspace_spawn_terminal", fake_spawn_terminal)

    asyncio.run(
        tools.context_workspace_spawn_terminals_batch(
            str(tmp_path),
            [
                {"kind": "opencode", "task": "Review", "model": "anthropic/claude-opus-4-8"},
                {"kind": "opencode", "task": "Review", "model": "anthropic/claude-sonnet-4-6"},
            ],
        )
    )

    # Specs with different models must not be merged into a single count-2 spawn.
    assert [call["count"] for call in calls] == [1, 1]
    assert [call["model"] for call in calls] == ["anthropic/claude-opus-4-8", "anthropic/claude-sonnet-4-6"]


def test_electron_control_discovery_reports_stale_health(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    state_path = tmp_path / "electron-control.json"
    state_path.write_text(
        '{"baseUrl":"http://127.0.0.1:65535","running":true}',
        encoding="utf-8",
    )
    settings = Settings(electron_control_url=None, electron_control_state_path=state_path)

    def failing_urlopen(*args: object, **kwargs: object) -> object:
        raise ConnectionRefusedError("connection refused")

    monkeypatch.setattr(mcp_client, "urlopen", failing_urlopen)

    status = mcp_client.get_electron_control_status(settings)

    assert status["running"] is False
    assert status["stale"] is True
    assert "connection refused" in status["detail"]
    with pytest.raises(RuntimeError, match="discovery is stale"):
        mcp_client.get_electron_control_url(settings)


def test_electron_control_discovery_reports_stale_running_false(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    state_path = tmp_path / "electron-control.json"
    state_path.write_text(
        '{"baseUrl":"http://127.0.0.1:65535","running":false}',
        encoding="utf-8",
    )
    settings = Settings(electron_control_url=None, electron_control_state_path=state_path)

    def failing_urlopen(*args: object, **kwargs: object) -> object:
        raise ConnectionRefusedError("connection refused")

    monkeypatch.setattr(mcp_client, "urlopen", failing_urlopen)

    status = mcp_client.get_electron_control_status(settings)

    assert status["running"] is False
    assert status["stale"] is True
    assert "running:false" in status["detail"]


def test_delete_memory_tool_schema_requires_text() -> None:
    schema = server._tool_schema(tools.context_workspace_delete_memory)["inputSchema"]

    assert schema["properties"]["text"] == {"type": "string"}
    assert schema["required"] == ["text"]
