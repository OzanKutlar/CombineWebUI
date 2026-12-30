"""In-memory broker connecting CombineWebUI to combineCopy --agent instances.

Agents dial out and long-poll CombineWebUI, so multiple repositories can run
concurrently without opening local listening ports.
"""
import asyncio
import hmac
import os
import secrets
import time

MAX_AGENTS = 32
MAX_TASKS = 100
MAX_QUEUE_PER_AGENT = 32
MAX_BRANCHES = 100
MAX_WORKTREES = 100
MAX_MULTI_WORK_TASKS = 100
AGENT_STALE_SECONDS = 45.0
POLL_TIMEOUT_DEFAULT = 20.0
POLL_TIMEOUT_MIN = 1.0
POLL_TIMEOUT_MAX = 25.0
VALID_TASK_TYPES = ("select", "apply", "bootstrap", "task_prompt", "branch_work")
VALID_RESULT_STATUSES = ("ok", "error", "cancelled")
VALID_MW_STATUSES = ("pending", "active", "done", "conflict", "merged")


def clamp_poll_timeout(raw):
    """Clamps a requested long-poll timeout in seconds to safe bounds."""
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return POLL_TIMEOUT_DEFAULT
    return min(max(value, POLL_TIMEOUT_MIN), POLL_TIMEOUT_MAX)


def _clean_str(value, max_len=300):
    if not isinstance(value, str):
        return ""
    return value.strip()[:max_len]


def _normalize_root(root_dir):
    raw = _clean_str(root_dir, 1000)
    if not raw:
        return ""
    return os.path.normcase(raw.rstrip("/\\").replace("\\", "/"))


def _clean_branches(raw, fallback=""):
    seen = set()
    branches = []
    if isinstance(raw, list):
        for item in raw[:MAX_BRANCHES]:
            name = _clean_str(item, 160)
            if name and name not in seen:
                seen.add(name)
                branches.append(name)
    clean_fallback = _clean_str(fallback, 160)
    if clean_fallback and clean_fallback not in seen:
        branches.insert(0, clean_fallback)
    return branches[:MAX_BRANCHES]


def _clean_worktrees(raw):
    if not isinstance(raw, list):
        return []
    cleaned = []
    seen = set()
    for entry in raw[:MAX_WORKTREES]:
        if not isinstance(entry, dict):
            continue
        path = _clean_str(entry.get("path"), 1000)
        key = _normalize_root(path)
        if not path or key in seen:
            continue
        seen.add(key)
        cleaned.append({
            "path": path,
            "branch": _clean_str(entry.get("branch"), 160),
            "commit": _clean_str(entry.get("commit"), 64),
        })
    return cleaned


def _clean_multi_work_tasks(raw):
    if not isinstance(raw, list):
        return []
    cleaned = []
    for entry in raw[:MAX_MULTI_WORK_TASKS]:
        if not isinstance(entry, dict):
            continue
        branch = _clean_str(entry.get("branch"), 160)
        if not branch:
            continue
        status = _clean_str(entry.get("status"), 24).lower()
        if status not in VALID_MW_STATUSES:
            status = "pending"
        cleaned.append({
            "task_name": _clean_str(entry.get("task_name"), 200) or branch,
            "branch": branch,
            "worktree_path": _clean_str(entry.get("worktree_path"), 1000),
            "status": status,
            "commit_hash": _clean_str(entry.get("commit_hash"), 64),
            "merge_commit": _clean_str(entry.get("merge_commit"), 64),
        })
    return cleaned


def _public_agent(agent):
    """Returns a browser-safe snapshot with the bearer token stripped."""
    return {
        "id": agent["id"],
        "repo_name": agent["repo_name"],
        "root_dir": agent["root_dir"],
        "repo_root": agent["repo_root"],
        "branch": agent["branch"],
        "commit": agent["commit"],
        "remote": agent["remote"],
        "multi_work": bool(agent["multi_work"]),
        "branches": list(agent["branches"]),
        "worktrees": [dict(wt) for wt in agent["worktrees"]],
        "base_branch": agent["base_branch"],
        "multi_work_tasks": [dict(item) for item in agent["multi_work_tasks"]],
        "apply_ui": agent["apply_ui"],
        "xml_mode": bool(agent["xml_mode"]),
        "hostname": agent["hostname"],
        "pid": agent["pid"],
        "status": agent["status"],
        "active_task_id": agent["active_task_id"],
        "connected_at": agent["connected_at"],
        "last_seen": agent["last_seen"],
    }


def _public_task(task):
    return {
        "id": task["id"],
        "agent_id": task["agent_id"],
        "repo_name": task["repo_name"],
        "type": task["type"],
        "status": task["status"],
        "created_at": task["created_at"],
        "updated_at": task["updated_at"],
        "content": task.get("content"),
        "summary": task.get("summary"),
        "message": task.get("message"),
        "error": task.get("error"),
    }


class AgentRegistry:
    """Tracks connected combineCopy agents and routes bounded task queues."""

    def __init__(self, stale_seconds=AGENT_STALE_SECONDS):
        self._agents = {}
        self._tasks = {}
        self._task_order = []
        self._stale_seconds = float(stale_seconds)

    def _wake_queue(self, queue):
        """Unblocks any waiter on an agent queue during disconnect or reset."""
        try:
            queue.put_nowait(None)
        except asyncio.QueueFull:
            try:
                queue.get_nowait()
                queue.put_nowait(None)
            except (asyncio.QueueEmpty, asyncio.QueueFull):
                pass

    def _fail_pending_tasks_for_agent(self, agent_id, reason):
        now = time.time()
        changed = []
        for task in self._tasks.values():
            if task["agent_id"] == agent_id and task["status"] in ("pending", "running"):
                task["status"] = "error"
                task["error"] = reason
                task["updated_at"] = now
                changed.append(_public_task(task))
        return changed

    def _prune_tasks(self):
        overflow = len(self._task_order) - MAX_TASKS
        if overflow <= 0:
            return
        for _ in range(overflow):
            old_id = self._task_order.pop(0)
            self._tasks.pop(old_id, None)

    def prune_stale(self):
        """Removes agents that stopped polling/heartbeating. Returns removed ids."""
        cutoff = time.time() - self._stale_seconds
        stale_ids = [aid for aid, ag in self._agents.items() if ag["last_seen"] < cutoff]
        for aid in stale_ids:
            agent = self._agents.pop(aid, None)
            if agent is not None:
                self._wake_queue(agent["queue"])
                self._fail_pending_tasks_for_agent(aid, "Agent disconnected (heartbeat timed out).")
        return stale_ids

    def _remove_matching_registration(self, repo_name, root_dir, multi_work=False, hostname="", pid=None):
        repo_key = repo_name.lower()
        root_key = _normalize_root(root_dir)
        host_key = (hostname or "").strip().lower()
        matches = []
        for aid, ag in self._agents.items():
            same_repo = ag["repo_name"].lower() == repo_key
            same_root = _normalize_root(ag["root_dir"]) == root_key
            if not (same_repo and same_root):
                continue
            if multi_work or ag.get("multi_work"):
                same_proc = (
                    pid is not None
                    and ag.get("pid") == pid
                    and (ag.get("hostname") or "").strip().lower() == host_key
                )
                if same_proc:
                    matches.append(aid)
            else:
                matches.append(aid)
        for aid in matches:
            self.unregister(aid, reason="Replaced by a newer registration from the same repository.")

    def register(self, payload):
        """Registers an agent and returns (public_snapshot, bearer_token)."""
        if not isinstance(payload, dict):
            raise ValueError("Registration payload must be a JSON object.")
        self.prune_stale()
        repo_name = _clean_str(payload.get("repo_name"), 120)
        root_dir = _clean_str(payload.get("root_dir"), 1000)
        if not repo_name:
            repo_name = _clean_str(os.path.basename(root_dir.rstrip("/\\")), 120) or "workspace"
        if not root_dir:
            raise ValueError("Missing 'root_dir' in agent registration.")

        multi_work = bool(payload.get("multi_work", False))
        hostname = _clean_str(payload.get("hostname"), 120)
        raw_pid = payload.get("pid")
        pid = int(raw_pid) if isinstance(raw_pid, int) and not isinstance(raw_pid, bool) else None

        self._remove_matching_registration(repo_name, root_dir, multi_work=multi_work, hostname=hostname, pid=pid)
        if len(self._agents) >= MAX_AGENTS:
            raise OverflowError(f"Maximum number of connected agents ({MAX_AGENTS}) reached.")

        now = time.time()
        agent_id = f"ag_{secrets.token_hex(6)}"
        token = secrets.token_urlsafe(24)
        apply_ui = _clean_str(payload.get("apply_ui"), 16).lower()
        if apply_ui not in ("tui", "cli"):
            apply_ui = "tui"

        branch = _clean_str(payload.get("branch"), 160)
        repo_root = _clean_str(payload.get("repo_root"), 1000) or root_dir
        base_branch = _clean_str(payload.get("base_branch"), 160) or branch

        agent = {
            "id": agent_id,
            "token": token,
            "repo_name": repo_name,
            "root_dir": root_dir,
            "repo_root": repo_root,
            "branch": branch,
            "commit": _clean_str(payload.get("commit"), 64),
            "remote": _clean_str(payload.get("remote"), 300),
            "multi_work": multi_work,
            "branches": _clean_branches(payload.get("branches"), fallback=branch),
            "worktrees": _clean_worktrees(payload.get("worktrees")),
            "base_branch": base_branch,
            "multi_work_tasks": _clean_multi_work_tasks(payload.get("multi_work_tasks")),
            "apply_ui": apply_ui,
            "xml_mode": bool(payload.get("xml_mode", False)),
            "hostname": hostname,
            "pid": pid,
            "status": "idle",
            "active_task_id": None,
            "connected_at": now,
            "last_seen": now,
            "queue": asyncio.Queue(maxsize=MAX_QUEUE_PER_AGENT),
        }
        self._agents[agent_id] = agent
        return _public_agent(agent), token

    def has_agent(self, agent_id):
        return agent_id in self._agents

    def verify_token(self, agent_id, token):
        agent = self._agents.get(agent_id)
        if agent is None or not isinstance(token, str) or not token:
            return False
        return hmac.compare_digest(agent["token"], token)

    def unregister(self, agent_id, reason="Agent disconnected."):
        agent = self._agents.pop(agent_id, None)
        if agent is None:
            return False, []
        self._wake_queue(agent["queue"])
        failed_tasks = self._fail_pending_tasks_for_agent(agent_id, reason)
        return True, failed_tasks

    def clear_all(self, reason="Agentic Mode was disabled."):
        """Disconnects every active agent and fails pending tasks."""
        agent_ids = list(self._agents.keys())
        failed_tasks = []
        for aid in agent_ids:
            _, failed = self.unregister(aid, reason=reason)
            failed_tasks.extend(failed)
        return len(agent_ids), failed_tasks

    def list_agents(self):
        self.prune_stale()
        agents = [_public_agent(ag) for ag in self._agents.values()]
        agents.sort(key=lambda a: (a["repo_name"].lower(), a["connected_at"]))
        return agents

    def heartbeat(self, agent_id, status=None, repo_state=None):
        agent = self._agents.get(agent_id)
        if agent is None:
            return None, False
        agent["last_seen"] = time.time()
        changed = False
        if status in ("idle", "busy") and agent["status"] != status:
            agent["status"] = status
            if status == "idle":
                agent["active_task_id"] = None
            changed = True
        if isinstance(repo_state, dict):
            for key, max_len in (("branch", 160), ("commit", 64), ("remote", 300), ("base_branch", 160), ("repo_root", 1000)):
                if key in repo_state:
                    val = _clean_str(repo_state.get(key), max_len)
                    if agent.get(key) != val:
                        agent[key] = val
                        changed = True
            if "multi_work" in repo_state:
                mw = bool(repo_state.get("multi_work"))
                if agent.get("multi_work") != mw:
                    agent["multi_work"] = mw
                    changed = True
            if "branches" in repo_state:
                branches = _clean_branches(repo_state.get("branches"), fallback=agent.get("branch", ""))
                if agent.get("branches") != branches:
                    agent["branches"] = branches
                    changed = True
            if "worktrees" in repo_state:
                worktrees = _clean_worktrees(repo_state.get("worktrees"))
                if agent.get("worktrees") != worktrees:
                    agent["worktrees"] = worktrees
                    changed = True
            if "multi_work_tasks" in repo_state:
                tasks = _clean_multi_work_tasks(repo_state.get("multi_work_tasks"))
                if agent.get("multi_work_tasks") != tasks:
                    agent["multi_work_tasks"] = tasks
                    changed = True
        return _public_agent(agent), changed

    def enqueue_task(self, agent_id, task_type, payload, raw="", options=None):
        self.prune_stale()
        agent = self._agents.get(agent_id)
        if agent is None:
            raise KeyError("Agent is not connected.")
        if task_type not in VALID_TASK_TYPES:
            raise ValueError(f"Unsupported task type '{task_type}'.")
        if agent["queue"].full():
            raise OverflowError("Agent task queue is full.")

        now = time.time()
        task_id = f"task_{secrets.token_hex(6)}"
        task = {
            "id": task_id,
            "agent_id": agent_id,
            "repo_name": agent["repo_name"],
            "type": task_type,
            "status": "pending",
            "created_at": now,
            "updated_at": now,
            "payload": payload if isinstance(payload, dict) else {},
            "raw": raw if isinstance(raw, str) else "",
            "options": options if isinstance(options, dict) else {},
            "content": None,
            "summary": None,
            "message": None,
            "error": None,
        }
        self._tasks[task_id] = task
        self._task_order.append(task_id)
        self._prune_tasks()
        agent["queue"].put_nowait(task_id)
        return _public_task(task)

    async def poll_task(self, agent_id, timeout=POLL_TIMEOUT_DEFAULT):
        """Waits up to `timeout` seconds for the next task for `agent_id`."""
        agent = self._agents.get(agent_id)
        if agent is None:
            return None, False, None

        agent["last_seen"] = time.time()
        state_changed = False
        if agent["status"] != "idle" or agent["active_task_id"] is not None:
            agent["status"] = "idle"
            agent["active_task_id"] = None
            state_changed = True

        queue = agent["queue"]
        clamped = clamp_poll_timeout(timeout)
        try:
            task_id = await asyncio.wait_for(queue.get(), timeout=clamped)
        except asyncio.TimeoutError:
            if agent_id in self._agents:
                self._agents[agent_id]["last_seen"] = time.time()
            return None, state_changed, None

        if task_id is None or agent_id not in self._agents:
            return None, state_changed, None

        task = self._tasks.get(task_id)
        if task is None or task["status"] != "pending":
            return None, state_changed, None

        now = time.time()
        agent = self._agents[agent_id]
        agent["last_seen"] = now
        agent["status"] = "busy"
        agent["active_task_id"] = task_id
        task["status"] = "running"
        task["updated_at"] = now

        dispatch = {
            "id": task["id"],
            "type": task["type"],
            "payload": task["payload"],
            "raw": task["raw"],
            "options": task["options"],
        }
        return dispatch, True, _public_task(task)

    def complete_task(self, agent_id, task_id, body):
        task = self._tasks.get(task_id)
        if task is None or task["agent_id"] != agent_id:
            return None, False
        if not isinstance(body, dict):
            raise ValueError("Result body must be a JSON object.")

        raw_status = _clean_str(body.get("status"), 32).lower()
        if raw_status not in VALID_RESULT_STATUSES:
            raw_status = "ok"
        mapped_status = "completed" if raw_status == "ok" else raw_status

        now = time.time()
        task["status"] = mapped_status
        task["updated_at"] = now
        task["content"] = body.get("content") if isinstance(body.get("content"), str) else None
        task["summary"] = body.get("summary") if isinstance(body.get("summary"), dict) else None
        task["message"] = _clean_str(body.get("message"), 500) if body.get("message") is not None else None
        task["error"] = _clean_str(body.get("error"), 1000) if body.get("error") is not None else None

        state_changed = False
        agent = self._agents.get(agent_id)
        if agent is not None:
            agent["last_seen"] = now
            if agent["active_task_id"] == task_id or agent["status"] == "busy":
                agent["active_task_id"] = None
                agent["status"] = "idle"
                state_changed = True
        return _public_task(task), state_changed

    def get_task(self, task_id):
        task = self._tasks.get(task_id)
        return _public_task(task) if task is not None else None


agent_registry = AgentRegistry()
