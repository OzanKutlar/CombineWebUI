import asyncio
import unittest

from src.agent_hub import AgentRegistry


class AgentRegistryTests(unittest.TestCase):
    def test_register_replaces_same_repo_and_strips_token_in_public_list(self):
        reg = AgentRegistry()
        first, tok1 = reg.register({'repo_name': 'CombineWebUI', 'root_dir': '/tmp/CombineWebUI', 'apply_ui': 'tui'})
        second, tok2 = reg.register({'repo_name': 'combinewebui', 'root_dir': '/tmp/CombineWebUI/', 'apply_ui': 'cli'})
        self.assertNotEqual(first['id'], second['id'])
        self.assertFalse(reg.verify_token(first['id'], tok1))
        self.assertTrue(reg.verify_token(second['id'], tok2))
        self.assertFalse(reg.verify_token(second['id'], 'wrong-token'))

        listed = reg.list_agents()
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0]['apply_ui'], 'cli')
        self.assertNotIn('token', listed[0])

    def test_enqueue_poll_and_complete_task(self):
        reg = AgentRegistry()
        agent, _ = reg.register({'repo_name': 'AI-Tools', 'root_dir': '/tmp/AI-Tools'})
        task = reg.enqueue_task(agent['id'], 'select', {'files': ['a.py']}, raw='{}')
        self.assertEqual(task['status'], 'pending')

        dispatch, changed, running = asyncio.run(reg.poll_task(agent['id'], timeout=1.0))
        self.assertTrue(changed)
        self.assertEqual(dispatch['id'], task['id'])
        self.assertEqual(running['status'], 'running')
        self.assertEqual(reg.list_agents()[0]['status'], 'busy')

        done, idle_changed = reg.complete_task(agent['id'], task['id'], {
            'status': 'ok',
            'content': '--- FILE CONTEXT ---',
            'summary': {'files_count': 1}
        })
        self.assertTrue(idle_changed)
        self.assertEqual(done['status'], 'completed')
        self.assertEqual(done['summary'], {'files_count': 1})
        self.assertEqual(reg.list_agents()[0]['status'], 'idle')

    def test_clear_all_fails_pending_tasks(self):
        reg = AgentRegistry()
        agent, _ = reg.register({'repo_name': 'Repo', 'root_dir': '/tmp/Repo'})
        task = reg.enqueue_task(agent['id'], 'apply', {}, raw='{}')
        count, failed = reg.clear_all('disabled')
        self.assertEqual(count, 1)
        self.assertEqual(len(failed), 1)
        self.assertEqual(failed[0]['id'], task['id'])
        self.assertEqual(failed[0]['status'], 'error')
        self.assertEqual(reg.list_agents(), [])

    def test_bootstrap_task_lifecycle(self):
        reg = AgentRegistry()
        agent, _ = reg.register({'repo_name': 'CombineWebUI', 'root_dir': '/tmp/CombineWebUI'})
        task = reg.enqueue_task(agent['id'], 'bootstrap', {'xml': False, 'cli': False})
        self.assertEqual(task['type'], 'bootstrap')
        self.assertEqual(task['status'], 'pending')

        dispatch, _, _ = asyncio.run(reg.poll_task(agent['id'], timeout=1.0))
        self.assertEqual(dispatch['type'], 'bootstrap')

        done, _ = reg.complete_task(agent['id'], task['id'], {
            'status': 'ok',
            'content': '--- DIRECTORY AST MAP ---\nREPOSITORY: CombineWebUI',
            'summary': {'files_count': 42}
        })
        self.assertEqual(done['status'], 'completed')
        self.assertEqual(done['summary']['files_count'], 42)

    def test_task_prompt_lifecycle(self):
        reg = AgentRegistry()
        agent, _ = reg.register({'repo_name': 'CombineWebUI', 'root_dir': '/tmp/CombineWebUI'})
        payload = {
            'task_name': 'Wire CLI parser',
            'sub_prompt': 'Add CLI subcommands.',
            'files': ['main.py'],
            'functions': []
        }
        task = reg.enqueue_task(agent['id'], 'task_prompt', payload, options={'xml': False})
        self.assertEqual(task['type'], 'task_prompt')
        self.assertEqual(task['status'], 'pending')

        dispatch, _, _ = asyncio.run(reg.poll_task(agent['id'], timeout=1.0))
        self.assertEqual(dispatch['type'], 'task_prompt')
        self.assertEqual(dispatch['payload']['task_name'], 'Wire CLI parser')

        done, _ = reg.complete_task(agent['id'], task['id'], {
            'status': 'ok',
            'content': '--- USER REQUEST ---\nAdd CLI subcommands.',
            'summary': {'files_count': 1, 'partial_count': 0}
        })
        self.assertEqual(done['status'], 'completed')
        self.assertEqual(done['summary']['files_count'], 1)

    def test_stale_agents_are_expired(self):
        reg = AgentRegistry(stale_seconds=0.0)
        agent, _ = reg.register({'repo_name': 'Old', 'root_dir': '/tmp/Old'})
        self.assertEqual(reg.list_agents(), [])
        self.assertFalse(reg.has_agent(agent['id']))

    def test_multi_work_allows_concurrent_agents_on_same_repo(self):
        reg = AgentRegistry()
        a1, tok1 = reg.register({
            'repo_name': 'AI-Tools',
            'root_dir': '/tmp/AI-Tools',
            'branch': 'main',
            'multi_work': True,
            'hostname': 'dev-box',
            'pid': 1001,
            'branches': ['main', 'mw/a', 'mw/b'],
        })
        a2, tok2 = reg.register({
            'repo_name': 'AI-Tools',
            'root_dir': '/tmp/AI-Tools',
            'branch': 'mw/a',
            'multi_work': True,
            'hostname': 'dev-box',
            'pid': 1002,
            'branches': ['main', 'mw/a', 'mw/b'],
        })
        self.assertNotEqual(a1['id'], a2['id'])
        self.assertTrue(reg.verify_token(a1['id'], tok1))
        self.assertTrue(reg.verify_token(a2['id'], tok2))
        self.assertEqual(len(reg.list_agents()), 2)

        # Same process re-registering replaces only its own entry.
        a1_re, tok1_re = reg.register({
            'repo_name': 'AI-Tools',
            'root_dir': '/tmp/AI-Tools',
            'branch': 'main',
            'multi_work': True,
            'hostname': 'dev-box',
            'pid': 1001,
        })
        self.assertFalse(reg.verify_token(a1['id'], tok1))
        self.assertTrue(reg.verify_token(a1_re['id'], tok1_re))
        self.assertTrue(reg.verify_token(a2['id'], tok2))
        self.assertEqual(len(reg.list_agents()), 2)

    def test_heartbeat_updates_branches_worktrees_and_multi_work_tasks(self):
        reg = AgentRegistry()
        agent, _ = reg.register({
            'repo_name': 'AI-Tools',
            'root_dir': '/tmp/AI-Tools',
            'branch': 'main',
            'multi_work': True,
            'branches': ['main'],
        })
        updated, changed = reg.heartbeat(agent['id'], status='idle', repo_state={
            'branch': 'mw/feature',
            'branches': ['main', 'mw/feature', 'main'],
            'worktrees': [{'path': '/tmp/wt/feature', 'branch': 'mw/feature', 'commit': 'abc1234'}],
            'multi_work_tasks': [{'task_name': 'Feature', 'branch': 'mw/feature', 'status': 'done', 'commit_hash': 'abc1234'}],
        })
        self.assertTrue(changed)
        self.assertEqual(updated['branch'], 'mw/feature')
        self.assertEqual(updated['branches'], ['main', 'mw/feature'])
        self.assertEqual(len(updated['worktrees']), 1)
        self.assertEqual(updated['multi_work_tasks'][0]['status'], 'done')

    def test_branch_work_task_lifecycle(self):
        reg = AgentRegistry()
        agent, _ = reg.register({
            'repo_name': 'AI-Tools',
            'root_dir': '/tmp/AI-Tools',
            'branch': 'main',
            'multi_work': True,
        })
        task = reg.enqueue_task(agent['id'], 'branch_work', {'action': 'open', 'branch': 'mw/test', 'bootstrap': True})
        self.assertEqual(task['type'], 'branch_work')
        dispatch, _, _ = asyncio.run(reg.poll_task(agent['id'], timeout=1.0))
        self.assertEqual(dispatch['type'], 'branch_work')
        self.assertEqual(dispatch['payload']['branch'], 'mw/test')
        done, _ = reg.complete_task(agent['id'], task['id'], {
            'status': 'ok',
            'content': '--- DIRECTORY AST MAP ---',
            'summary': {'action': 'open', 'branch': 'mw/test', 'files_count': 10}
        })
        self.assertEqual(done['status'], 'completed')
        self.assertEqual(done['summary']['branch'], 'mw/test')


if __name__ == '__main__':
    unittest.main()
